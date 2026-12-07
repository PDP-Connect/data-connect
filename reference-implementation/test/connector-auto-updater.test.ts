// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The automatic updater's state machine and guards, over the real install service and the real state file.
 * Only the catalog, the signed manifest fetch, the install artifact and the run tables are faked.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { type AutoUpdaterDeps, createAutoUpdater, type SettledSync } from "../server/connector-install/auto-updater.ts";
import {
  type ConnectorCatalogEntry,
  createConnectorInstallService,
  createFileConnectorInstallStore,
} from "../server/connector-install/index.ts";

type Manifest = Record<string, any>;

const ID = "github";
const digestOf = (n: number) => `sha256:${String(n).repeat(64)}`;
const CONFIG = `sha256:${"c".repeat(64)}`;

function manifestV(version: string, extra: (m: Manifest) => void = () => undefined): Manifest {
  const manifest: Manifest = {
    connector_id: ID,
    connector_key: ID,
    runtime_requirements: { bindings: { network: { required: true } } },
    setup: { modality: "static_secret" },
    source: { id: "https://registry.pdpp.dev/sources/github" },
    streams: [{ display: { label: "Your repositories" }, name: "repositories", primary_key: ["id"], schema: { properties: { id: {} } } }],
    version,
  };
  extra(manifest);
  return manifest;
}

function entryFor(n: number, version: string): ConnectorCatalogEntry {
  return { config_digest: CONFIG, connector_id: ID, connector_key: ID, digest: digestOf(n), latest: true, tier: "supported", version };
}

interface World {
  readonly dataDir: string;
  calls: { rollback: number; update: number; manifestFetches: number };
  catalog: ConnectorCatalogEntry[];
  fresh: boolean;
  manifests: Map<string, Manifest>;
  repaired: string[];
  running: boolean;
  syncs: SettledSync[];
  clock: number;
}

function world(): World {
  return {
    calls: { manifestFetches: 0, rollback: 0, update: 0 },
    catalog: [],
    clock: Date.parse("2026-12-01T00:00:00Z"),
    dataDir: mkdtempSync(join(tmpdir(), "pdpp-auto-update-")),
    fresh: true,
    manifests: new Map(),
    repaired: [],
    running: false,
    syncs: [],
  };
}

function build(w: World, failRollback = false) {
  const service = createConnectorInstallService({
    catalogLoader: async () => w.catalog,
    dataDir: w.dataDir,
    installArtifact: (root, target) => {
      const manifest = w.manifests.get(target.digest);
      assert.ok(manifest, "the fake registry holds the manifest");
      mkdirSync(join(root, "profile"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifest));
      writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
      writeFileSync(join(root, "provenance.json"), "{}\n");
    },
    registerManifest: () => Promise.resolve(),
    repairManifestDerivedState: (manifest) => {
      w.repaired.push(String(manifest.version));
      return Promise.resolve();
    },
    store: createFileConnectorInstallStore(w.dataDir),
  });
  const now = () => new Date(w.clock);
  const deps: AutoUpdaterDeps = {
    candidateManifest: (connectorId) => {
      w.calls.manifestFetches += 1;
      const latest = w.catalog.find((e) => e.connector_id === connectorId && e.latest);
      return Promise.resolve(latest ? (w.manifests.get(latest.digest) ?? null) : null);
    },
    catalog: () => Promise.resolve({ entries: w.catalog, fetchedAt: null, fresh: w.fresh }),
    installed: () => service.status(),
    isSyncRunning: () => Promise.resolve(w.running),
    now,
    rollback: (connectorId) => {
      w.calls.rollback += 1;
      if (failRollback) return Promise.reject(new Error("rollback failed"));
      return service.rollbackToPrevious!(connectorId);
    },
    settledSyncs: () => Promise.resolve([...w.syncs].sort((a, b) => b.startedAtMs - a.startedAtMs)),
    state: service.autoUpdateState!,
    update: (connectorId, expectDigest) => {
      w.calls.update += 1;
      return service.update(connectorId, { expectDigest });
    },
  };
  return { service, state: service.autoUpdateState!, updater: createAutoUpdater(deps) };
}

/** v1 installed (manually), a succeeded sync before it, and v2 published with `v2Edit` relative to v1. */
async function installedV1ThenPublish(w: World, v2Edit: (m: Manifest) => void = () => undefined, failRollback = false) {
  w.manifests.set(digestOf(1), manifestV("1.0.0"));
  w.manifests.set(digestOf(2), manifestV("2.0.0", v2Edit));
  w.catalog = [entryFor(1, "1.0.0")];
  const parts = build(w, failRollback);
  await parts.service.install(ID, digestOf(1));
  w.syncs.push({ startedAtMs: w.clock - 3_600_000, status: "succeeded" });
  w.catalog = [entryFor(2, "2.0.0")];
  return parts;
}

const sync = (w: World, status: "failed" | "succeeded", afterMs = 60_000) => {
  w.clock += afterMs;
  w.syncs.push({ startedAtMs: w.clock, status });
  w.clock += 1000;
};

async function withWorld(body: (w: World) => Promise<void>) {
  const w = world();
  try {
    await body(w);
  } finally {
    rmSync(w.dataDir, { force: true, recursive: true });
  }
}

test("an update that changes no sign-in, permission or stream installs on its own, with no other signal", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    const rounds = await updater.runOnce();
    assert.deepEqual(rounds.map((r) => r.outcome), ["installed"]);
    assert.equal((await service.status())[0]?.version, "2.0.0");
    assert.equal(state.connector(ID).held, undefined);
    assert.equal(state.connector(ID).phase?.name, "verifying-first-sync");
    assert.equal(state.connector(ID).updatedVersion, "2.0.0");
    assert.equal(state.connector(ID).previous?.digest, digestOf(1), "the replaced install is kept as the history row");
  }));

test("the switch is on until the owner turns it off; off installs nothing", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    assert.equal(state.enabled(), true);
    state.setEnabled(false);
    assert.deepEqual(await updater.runOnce(), []);
    assert.equal((await service.status())[0]?.version, "1.0.0");
    assert.equal(w.calls.update, 0);
    state.setEnabled(true);
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
  }));

test("an update that removes a stream is held with its kind and is not installed", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w, (m) => {
      m.streams = [];
    });
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["held"]);
    assert.equal((await service.status())[0]?.version, "1.0.0");
    assert.deepEqual(
      { kinds: state.connector(ID).held?.kinds, reason: state.connector(ID).held?.reason, version: state.connector(ID).held?.version },
      { kinds: ["Your repositories"], reason: "removed_streams", version: "2.0.0" }
    );
    await updater.runOnce();
    assert.equal(w.calls.manifestFetches, 1, "a held release is not fetched again every round");
  }));

test("a manual install of a held update clears the hold", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w, (m) => {
      m.setup = { modality: "provider_authorization" };
    });
    await updater.runOnce();
    assert.equal(state.connector(ID).held?.reason, "sign_in");
    await service.update(ID);
    assert.equal(state.connector(ID).held, undefined);
  }));

test("guard: never during that source's running sync", () =>
  withWorld(async (w) => {
    const { service, updater } = await installedV1ThenPublish(w);
    w.running = true;
    assert.deepEqual(await updater.runOnce(), [{ connectorId: ID, outcome: "skipped", why: "sync running" }]);
    assert.equal(w.calls.update, 0);
    assert.equal((await service.status())[0]?.version, "1.0.0");
    w.running = false;
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
  }));

test("guard: behind the install lock; a held lock postpones the round and is retried next round", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    const { acquireDirectoryLock } = await import("../server/connector-install/directory-lock.ts");
    const lock = acquireDirectoryLock(w.dataDir, ".connector-install.lock", "Another connector installation is in progress.");
    try {
      assert.deepEqual(await updater.runOnce(), [{ connectorId: ID, outcome: "skipped", why: "install lock held" }]);
    } finally {
      lock.release();
    }
    assert.equal((await service.status())[0]?.version, "1.0.0");
    assert.equal(state.connector(ID).failedAttempt, undefined, "a busy lock is not a failed release");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
  }));

test("guard: skipped when offline (no fresh catalog)", () =>
  withWorld(async (w) => {
    const { service, updater } = await installedV1ThenPublish(w);
    w.fresh = false;
    assert.deepEqual(await updater.runOnce(), []);
    assert.equal(w.calls.update, 0);
    assert.equal(w.calls.manifestFetches, 0);
    assert.equal((await service.status())[0]?.version, "1.0.0");
  }));

test("a release that fails to install is not tried again by a later round", () =>
  withWorld(async (w) => {
    const { updater, state } = await installedV1ThenPublish(w);
    // The catalog entry carries a config digest the installer refuses: the install throws after classification.
    w.catalog = [{ ...entryFor(2, "2.0.0"), config_digest: "sha256:not-a-digest" }];
    const first = await updater.runOnce();
    assert.equal(first[0]?.outcome, "skipped");
    assert.equal(state.connector(ID).failedAttempt?.digest, digestOf(2));
    const calls = w.calls.update;
    await updater.runOnce();
    assert.equal(w.calls.update, calls, "no retry loop");
  }));

test("rollback: the first sync after an update fails where the one before worked: go back once and hold the update", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    const rounds = await updater.runOnce();
    assert.deepEqual(rounds.map((r) => r.outcome), ["rolled-back"]);
    assert.equal(w.calls.rollback, 1);
    const active = (await service.status())[0];
    assert.equal(active?.version, "1.0.0");
    assert.equal(active?.digest, digestOf(1));
    assert.deepEqual(w.repaired, ["1.0.0", "2.0.0", "1.0.0"], "the derived repair runs again for the restored manifest");
    assert.equal(state.connector(ID).phase?.name, "verifying-rollback-sync");
    // Another failed sync does not roll back a second time, and the update is not installed again meanwhile.
    sync(w, "failed");
    await updater.runOnce();
    assert.equal(w.calls.rollback, 1);
    assert.equal(w.calls.update, 1);
  }));

test("rollback, then the older version's sync works: the update's version is skipped for good and never installed again", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    const updatedAt = state.connector(ID).phase?.updatedAt;
    sync(w, "failed");
    await updater.runOnce();
    sync(w, "succeeded");
    await updater.runOnce();
    assert.equal(state.connector(ID).phase, undefined);
    assert.deepEqual(state.connector(ID).skipped, { at: updatedAt, digest: digestOf(2), version: "2.0.0" });
    for (let i = 0; i < 3; i += 1) await updater.runOnce();
    assert.equal(w.calls.update, 1, "the skipped release is not installed again");
    assert.equal((await service.status())[0]?.version, "1.0.0");
    await assert.rejects(service.update(ID), /not installed again/, "not by a manual update either");
    // The next newer release is tried as usual.
    w.manifests.set(digestOf(3), manifestV("3.0.0"));
    w.catalog = [entryFor(3, "3.0.0")];
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    assert.equal((await service.status())[0]?.version, "3.0.0");
    assert.equal(state.connector(ID).skipped, undefined, "the marker goes once a newer version installs");
  }));

test("rollback, then the older version's sync fails too: it was not the update, so nothing is skipped or blamed", () =>
  withWorld(async (w) => {
    const { state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    assert.equal(state.connector(ID).skipped, undefined);
    assert.equal(state.connector(ID).phase, undefined);
    assert.equal(state.connector(ID).maybeCause, undefined);
    assert.equal(w.calls.update, 1, "the update is not retried in the same round");
    // Later rounds may try the update again (it is not blamed), and a failure then rolls back nothing: the sync before it failed.
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    assert.equal(w.calls.rollback, 1);
  }));

test("rollback that itself fails: the update may be the cause; nothing is retried", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w, undefined, true);
    await updater.runOnce();
    const updatedAt = state.connector(ID).phase?.updatedAt;
    sync(w, "failed");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rollback-failed"]);
    assert.deepEqual(state.connector(ID).maybeCause, { at: updatedAt, digest: digestOf(2) });
    assert.equal(state.connector(ID).skipped, undefined);
    await updater.runOnce();
    assert.equal(w.calls.rollback, 1);
    assert.equal((await service.status())[0]?.version, "2.0.0");
  }));

test("no rollback when the sync before the update had failed too, or when the first sync works", () =>
  withWorld(async (w) => {
    const { state, updater } = await installedV1ThenPublish(w);
    w.syncs = [{ startedAtMs: w.clock - 3_600_000, status: "failed" }];
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    assert.equal(w.calls.rollback, 0);
    assert.equal(state.connector(ID).phase, undefined);
  }));

test("no rollback while a sync is running; it waits for the next round", () =>
  withWorld(async (w) => {
    const { updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    w.running = true;
    assert.deepEqual(await updater.runOnce(), [{ connectorId: ID, outcome: "skipped", why: "sync running" }]);
    assert.equal(w.calls.rollback, 0);
    w.running = false;
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
  }));

test("rollbackToPrevious reuses the kept install root: no download, same digest and root, and it spends the history row", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    const v1 = (await service.status())[0];
    await service.update(ID);
    const before = w.manifests.get(digestOf(1));
    w.manifests.delete(digestOf(1));
    try {
      const restored = await service.rollbackToPrevious!(ID);
      assert.equal(restored.digest, digestOf(1));
      assert.equal(restored.root, v1?.root);
    } finally {
      if (before) w.manifests.set(digestOf(1), before);
    }
    assert.equal(state.connector(ID).previous, undefined);
    await assert.rejects(service.rollbackToPrevious!(ID), /no earlier version/);
  }));

test("owner routes: the switch is read and set, and the history row never leaves the server", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w, (m) => {
      m.streams = [];
    });
    await updater.runOnce();
    const { mountOwnerConnectorInstall } = await import("../server/routes/owner-connector-install.ts");
    type Res = { json: (body: unknown) => void; status: (code: number) => Res };
    type Route = (req: { body?: object }, res: Res) => Promise<void>;
    const routes = new Map<string, Route>();
    const failures: Array<{ code: string; status: number }> = [];
    mountOwnerConnectorInstall({
      get(path: string, ...args: unknown[]) { routes.set(`GET ${path}`, args.at(-1) as Route); },
      post(path: string, ...args: unknown[]) { routes.set(`POST ${path}`, args.at(-1) as Route); },
    } as never, {
      handleError: (_res, error) => { throw error; },
      pdppError: (_res, status, code) => { failures.push({ code, status }); },
      readinessResolver: { resolveMany: async () => [] } as never,
      requireOwner: () => undefined,
      requireToken: () => undefined,
      service,
    });
    let sent: any;
    const res: Res = { json: (body) => { sent = body; }, status() { return res; } };
    await routes.get("GET /v1/owner/connector-install/auto-update")!({}, res);
    assert.equal(sent.object, "connector_auto_update");
    assert.equal(sent.data.enabled, true);
    assert.deepEqual(sent.data.connectors[ID].held, {
      at: state.connector(ID).held?.at, digest: digestOf(2), kinds: ["Your repositories"], reason: "removed_streams", version: "2.0.0",
    });
    assert.equal(JSON.stringify(sent).includes(w.dataDir), false, "no install path leaves the server");
    await routes.get("POST /v1/owner/connector-install/auto-update/settings")!({ body: { enabled: false } }, res);
    assert.equal(sent.data.enabled, false);
    assert.equal(state.enabled(), false);
    await routes.get("POST /v1/owner/connector-install/auto-update/settings")!({ body: { enabled: "no" } }, res);
    assert.deepEqual(failures, [{ code: "invalid_request", status: 400 }]);
    assert.equal(state.enabled(), false);
  }));

async function projectionOf(service: ReturnType<typeof createConnectorInstallService>): Promise<any> {
  const { mountOwnerConnectorInstall } = await import("../server/routes/owner-connector-install.ts");
  let read: ((req: object, res: { json: (body: unknown) => void }) => Promise<void>) | undefined;
  mountOwnerConnectorInstall({
    get(path: string, ...args: unknown[]) { if (path.endsWith("/auto-update")) read = args.at(-1) as typeof read; },
    post() {},
  } as never, {
    handleError: (_res, error) => { throw error; },
    pdppError: () => undefined,
    readinessResolver: { resolveMany: async () => [] } as never,
    requireOwner: () => undefined,
    requireToken: () => undefined,
    service,
  });
  let sent: any;
  await read!({}, { json: (body) => { sent = body; } });
  return sent.data.connectors[ID];
}

test("a failed automatic install is reported with its date and release, and cleared when that version or a newer one installs", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    w.catalog = [{ ...entryFor(2, "2.0.0"), config_digest: "sha256:not-a-digest" }];
    await updater.runOnce();
    const failed = await projectionOf(service);
    assert.deepEqual(failed.install_failed, { at: "2026-12-01T00:00:00.000Z", digest: digestOf(2), version: "2.0.0" });
    // The same release is not tried again, so the line stays.
    await updater.runOnce();
    assert.equal((await projectionOf(service)).install_failed?.digest, digestOf(2));
    // A newer release installs: the line is gone.
    w.manifests.set(digestOf(3), manifestV("3.0.0"));
    w.catalog = [entryFor(3, "3.0.0")];
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    assert.equal((await projectionOf(service)).install_failed, null);
    assert.equal(state.connector(ID).failedAttempt, undefined);
  }));

test("a failed automatic install is also cleared when the owner installs that version by hand", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    w.catalog = [{ ...entryFor(2, "2.0.0"), config_digest: "sha256:not-a-digest" }];
    await updater.runOnce();
    assert.ok(state.connector(ID).failedAttempt);
    w.catalog = [entryFor(2, "2.0.0")];
    await service.update(ID);
    assert.equal(state.connector(ID).failedAttempt, undefined);
  }));
