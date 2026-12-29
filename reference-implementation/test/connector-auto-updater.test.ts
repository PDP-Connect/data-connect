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

import { type AutoUpdateRound, type AutoUpdaterDeps, createAutoUpdater, FIRST_SYNC_WINDOW_MS, previousSucceededPerSource, type SettledRun } from "../server/connector-install/auto-updater.ts";
import { AutoUpdateStateUnreadableError, type ConnectorAutoUpdateState, type HeldUpdate, type SkippedDigest, type SwapIntent } from "../server/connector-install/auto-update-state.ts";
import { ConnectorInstanceAdmissionError } from "../server/connector-instance-write-coordinator.ts";
import { ConfigStaleWriteError } from "../server/stores/connector-instance-config-store.ts";
import { UPDATE_RULE } from "../server/connector-install/update-classifier.ts";
import { resolveRunSettings } from "../server/connector-run-config.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { ownersOfSources, settledRunsOfConnector } from "../server/connector-auto-update-runtime.ts";
import { DirectoryLockBusyError } from "../server/connector-install/directory-lock.ts";
import { ConnectorDownloadRefused } from "../server/connector-install/registry-fetch.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  type ConnectorCatalogEntry,
  createConnectorInstallService,
  createFileConnectorInstallStore,
  ConnectorNotInstalledError,
  ConnectorSyncRunningError,
  ConnectorInstallTimeoutError,
  ConnectorUpdateReleaseChangedError,
  UnattendedSwapRefusedError,
} from "../server/connector-install/index.ts";

interface Manifest extends Record<string, unknown> {
  connector_id: string;
  connector_key: string;
  runtime_requirements: { bindings: Record<string, { required: boolean }> };
  setup: { modality: string };
  source: { id: string };
  streams: {
    display: { label: string };
    name: string;
    primary_key: string[];
    schema: { properties: Record<string, unknown> };
  }[];
  version: string;
}

type ProjectedSkipped = SkippedDigest & Required<Pick<SkippedDigest, "cause">>;

interface ProjectedConnector {
  held: HeldUpdate | null;
  install_failed: NonNullable<ConnectorAutoUpdateState["failedAttempt"]> | null;
  skipped: ProjectedSkipped | null;
  skipped_digests: ProjectedSkipped[];
}

interface AutoUpdateEnvelope {
  data: { connectors: Record<string, ProjectedConnector>; enabled: boolean };
  object: "connector_auto_update";
}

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
  fetchedDigests: string[];
  catalog: ConnectorCatalogEntry[];
  fresh: boolean;
  /** What the fake registry writes on install, when it differs from what the catalog classified. */
  installBytes: Map<string, Manifest>;
  manifests: Map<string, Manifest>;
  repaired: string[];
  running: boolean;
  readDbRuns?: boolean;
  failReadFor?: string;
  /** Every digest the install store activated, in order. */
  activations: string[];
  /** Runs while a package is being downloaded, after the swap was admitted and before it is activated. */
  duringInstall?: (() => Promise<void>) | undefined;
  /** Runs inside the fence, before the service asks whether a sync is running. */
  beforeRunCheck?: () => void;
  failRegister: boolean;
  /** Who owns each source id. */
  owners: Record<string, string>;
  syncs: SettledRun[];
  clock: number;
}

function world(): World {
  return {
    calls: { manifestFetches: 0, rollback: 0, update: 0 },
    fetchedDigests: [],
    catalog: [],
    clock: Date.now(),
    dataDir: mkdtempSync(join(tmpdir(), "pdpp-auto-update-")),
    fresh: true,
    installBytes: new Map(),
    activations: [],
    failRegister: false,
    manifests: new Map(),
    owners: {},
    repaired: [],
    running: false,
    syncs: [],
  };
}

function build(w: World, failRollback = false, allowUninstall = false) {
  const store = createFileConnectorInstallStore(w.dataDir);
  const service = createConnectorInstallService({
    catalogLoader: async () => w.catalog,
    dataDir: w.dataDir,
    // This isolated fixture uses a file activation store and has no external
    // registration to remove. The service still runs its real uninstall path.
    ...(allowUninstall ? {
      assertUninstallAllowed: () => Promise.resolve(),
      removeActivation: () => Promise.resolve(),
    } : {}),
    hasActiveRun: () => {
      w.beforeRunCheck?.();
      return Promise.resolve(w.running);
    },
    previousSyncs: () => Promise.resolve(previousSucceededPerSource([...w.syncs].sort((a, b) => a.startedAt.localeCompare(b.startedAt)))),
    installArtifact: async (root, target) => {
      await w.duringInstall?.();
      const manifest = w.installBytes.get(target.digest) ?? w.manifests.get(target.digest);
      assert.ok(manifest, "the fake registry holds the manifest");
      mkdirSync(join(root, "profile"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifest));
      writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
      writeFileSync(join(root, "provenance.json"), "{}\n");
    },
    registerManifest: () => (w.failRegister ? Promise.reject(new Error("registry briefly unavailable")) : Promise.resolve()),
    repairManifestDerivedState: (manifest) => {
      w.repaired.push(String(manifest.version));
      return Promise.resolve();
    },
    store: {
      ...store,
      activate: (record) => {
        w.activations.push(record.digest);
        return store.activate(record);
      },
      getActive: (id) => id === w.failReadFor ? Promise.reject(new Error("unreadable synthetic connector")) : store.getActive(id),
    },
  });
  const now = () => new Date(w.clock);
  const deps: AutoUpdaterDeps = {
    candidateManifest: (_connectorId, digest) => {
      w.calls.manifestFetches += 1;
      w.fetchedDigests.push(digest);
      return Promise.resolve(w.manifests.get(digest) ?? null);
    },
    catalog: () => Promise.resolve({ entries: w.catalog, fetchedAt: null, fresh: w.fresh }),
    installed: () => service.status(),
    now,
    ownersOfSources: (ids) => Promise.resolve(ids.flatMap((id) => (w.owners[id] ? [w.owners[id]] : []))),
    reconcile: () => service.reconcileAutoUpdate!(),
    rollback: (connectorId, fromDigest) => {
      w.calls.rollback += 1;
      if (failRollback) return Promise.reject(new Error("rollback failed"));
      return service.rollbackToPrevious!(connectorId, fromDigest);
    },
    settledRuns: (connectorId, sinceIso, selection) =>
      w.readDbRuns ? settledRunsOfConnector(connectorId, sinceIso, selection) : Promise.resolve(
        [...w.syncs]
          .filter((run) =>
            (sinceIso === null || Date.parse(run.startedAt) >= Date.parse(sinceIso)) &&
            (selection?.before === undefined || Date.parse(run.startedAt) < Date.parse(selection.before)) &&
            (!selection?.latestSuccess || run.status === "succeeded")
          )
          .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      ),
    state: service.autoUpdateState!,
    update: (connectorId, expectDigest, unattended) => {
      w.calls.update += 1;
      return service.update(connectorId, { expectDigest, unattended });
    },
  };
  return { service, state: service.autoUpdateState!, updater: createAutoUpdater(deps) };
}

/** v1 installed (manually), a succeeded sync before it, and v2 published with `v2Edit` relative to v1. */
async function installedV1ThenPublish(w: World, v2Edit: (m: Manifest) => void = () => undefined, failRollback = false) {
  w.manifests.set(digestOf(1), manifestV("1.0.0"));
  w.manifests.set(digestOf(2), manifestV("1.1.0", v2Edit));
  w.catalog = [entryFor(1, "1.0.0")];
  const parts = build(w, failRollback);
  await parts.service.install(ID, digestOf(1));
  w.syncs.push(run(w, w.clock - 3_600_000, "succeeded"));
  w.catalog = [entryFor(2, "1.1.0")];
  return parts;
}

const whys = (rounds: readonly AutoUpdateRound[]) => rounds.map((r) => ("why" in r ? r.why : r.outcome));

const run = (w: World, atMs: number, status: "failed" | "succeeded", sourceId = "main"): SettledRun => ({
  runId: `run_${String(w.syncs.length)}`,
  sourceId,
  startedAt: new Date(atMs).toISOString(),
  status,
});

/** A settled run at the real time now: the service stamps swaps with the real clock, so runs must be ordered by it too. */
const sync = (w: World, status: "failed" | "succeeded", sourceId = "main") => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);
  w.clock = Date.now();
  w.syncs.push(run(w, w.clock, status, sourceId));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);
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
    assert.equal((await service.status())[0]?.version, "1.1.0");
    assert.equal((await state.connector(ID)).held, undefined);
    assert.equal((await state.connector(ID)).phase?.name, "verifying-first-sync");
    assert.equal((await state.connector(ID)).updatedVersion, "1.1.0");
    assert.equal((await state.connector(ID)).previous?.digest, digestOf(1), "the replaced install is kept as the history row");
  }));

test("the switch is on until the owner turns it off; off installs nothing", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    assert.equal(await state.enabled(), true);
    await state.setEnabled(false);
    assert.deepEqual(await updater.runOnce(), []);
    assert.equal((await service.status())[0]?.version, "1.0.0");
    assert.equal(w.calls.update, 0);
    await state.setEnabled(true);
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
      { kinds: (await state.connector(ID)).held?.kinds, reason: (await state.connector(ID)).held?.reason, version: (await state.connector(ID)).held?.version },
      { kinds: ["Your repositories"], reason: "removed_streams", version: "1.1.0" }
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
    assert.equal((await state.connector(ID)).held?.reason, "sign_in");
    await assert.rejects(service.update(ID), ConnectorUpdateReleaseChangedError);
    await service.update(ID, { expectDigest: digestOf(2) });
    assert.equal((await state.connector(ID)).held, undefined);
  }));

test("guard: never during that source's running sync (re-checked under the lifecycle lock)", () =>
  withWorld(async (w) => {
    const { service, updater } = await installedV1ThenPublish(w);
    w.running = true;
    assert.deepEqual(await updater.runOnce(), [{ connectorId: ID, outcome: "skipped", why: "sync_running" }]);
    assert.equal((await service.autoUpdateState!.connector(ID)).intent, undefined, "a refused swap leaves no intent");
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
    assert.equal((await state.connector(ID)).failedAttempt, undefined, "a busy lock is not a failed release");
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
    w.catalog = [{ ...entryFor(2, "1.1.0"), config_digest: "sha256:not-a-digest" }];
    const first = await updater.runOnce();
    assert.equal(first[0]?.outcome, "skipped");
    assert.equal((await state.connector(ID)).failedAttempt?.digest, digestOf(2));
    const calls = w.calls.update;
    await updater.runOnce();
    assert.equal(w.calls.update, calls, "no retry loop");
  }));

test("rollback uses the first eligible sync even after more than 500 newer sibling-source runs", () =>
  withWorld(async (w) => {
    initDb(join(w.dataDir, "run-history.sqlite"));
    try {
      w.readDbRuns = true;
      const { service, state, updater } = await installedV1ThenPublish(w);
      const db = getDb();
      const putInstance = db.prepare(`INSERT INTO connector_instances
        (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
         source_binding_key, source_binding_json, created_at, updated_at)
        VALUES (?, 'owner_local', ?, ?, 'active', 'account', ?, '{}', ?, ?)`);
      const putRun = db.prepare(`INSERT INTO run_history
        (run_id, connector_instance_id, connector_id, source_json, status, started_at, completed_at, failure_reason)
        VALUES (?, ?, ?, '{}', ?, ?, ?, ?)`);
      const previous = new Date(w.clock - 1000).toISOString();
      db.prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
        .run(ID, JSON.stringify(manifestV("1.0.0")), previous);
      for (const source of ["main", "busy-sibling"]) putInstance.run(source, ID, source, source, previous, previous);
      putRun.run("known-working", "main", ID, "succeeded", previous, previous, null);
      assert.deepEqual((await updater.runOnce()).map((row) => row.outcome), ["installed"]);
      const phase = (await state.connector(ID)).phase;
      assert.ok(phase);
      const at = (offset: number) => new Date(Date.parse(phase.since) + offset).toISOString();
      db.transaction(() => {
        putRun.run("pre-launch", "main", ID, "failed", at(1), at(1), "run_cancelled_before_launch");
        putRun.run("decisive", "main", ID, "failed", at(2), at(2), "provider_failed");
        for (let i = 0; i < 501; i += 1) {
          putRun.run(`noise-${i}`, "busy-sibling", ID, "failed", at(i + 3), at(i + 3), "provider_failed");
        }
      })();
      assert.deepEqual((await updater.runOnce()).map((row) => row.outcome), ["rolled-back"]);
      assert.equal((await service.status())[0]?.digest, digestOf(1));
    } finally {
      closeDb();
    }
  }));

test("the owners of a connector's sources are read from the instance rows, one entry per person", () =>
  withWorld(async (w) => {
    initDb(join(w.dataDir, "owners.sqlite"));
    try {
      const at = new Date(w.clock).toISOString();
      getDb().prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(ID, JSON.stringify(manifestV("1.0.0")), at);
      const put = getDb().prepare(`INSERT INTO connector_instances
        (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
         source_binding_key, source_binding_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'active', 'account', ?, '{}', ?, ?)`);
      for (const [id, owner] of [["s1", "person-a"], ["s2", "person-b"], ["s3", "person-b"], ["s4", "person-c"]] as const) {
        put.run(id, owner, ID, id, id, at, at);
      }
      assert.deepEqual([...(await ownersOfSources(["s2", "s3", "s1", "missing"]))].sort(), ["person-a", "person-b"]);
      assert.deepEqual(await ownersOfSources([]), []);
    } finally {
      closeDb();
    }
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
    assert.deepEqual(w.repaired, ["1.0.0", "1.1.0", "1.0.0"], "the derived repair runs again for the restored manifest");
    assert.equal((await state.connector(ID)).phase?.name, "verifying-rollback-sync");
    // Another failed sync does not roll back a second time, and the update is not installed again meanwhile.
    sync(w, "failed");
    await updater.runOnce();
    assert.equal(w.calls.rollback, 1);
    assert.equal(w.calls.update, 1);
  }));

async function beginTwoWorkingSources(w: World) {
  const parts = await installedV1ThenPublish(w);
  w.syncs.push(run(w, w.clock - 1_800_000, "succeeded", "other"));
  assert.deepEqual(whys(await parts.updater.runOnce()), ["installed"]);
  return parts;
}

test("an early success does not hide a previously working sibling's later failure", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await beginTwoWorkingSources(w);
    sync(w, "succeeded", "main");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).phase?.name, "verifying-first-sync");
    sync(w, "failed", "other");
    assert.deepEqual(whys(await updater.runOnce()), ["rolled-back"]);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    assert.deepEqual((await state.connector(ID)).phase?.affectedSourceIds, ["other"]);
  }));

test("when failure comes first, the rollback remembers its source and ignores a later sibling success", () =>
  withWorld(async (w) => {
    const { state, updater } = await beginTwoWorkingSources(w);
    sync(w, "failed", "other");
    // The old code already rolled back here; it did not retain attribution.
    assert.deepEqual(whys(await updater.runOnce()), ["rolled-back"]);
    assert.deepEqual((await state.connector(ID)).phase?.affectedSourceIds, ["other"]);
    sync(w, "succeeded", "main");
    await updater.runOnce();
    const next = await state.connector(ID);
    assert.equal(next.phase?.name, "verifying-rollback-sync");
    assert.equal(next.skipped, undefined);
  }));

test("a previously working failure takes precedence over a sibling success in the same poll", () =>
  withWorld(async (w) => {
    const { state, updater } = await beginTwoWorkingSources(w);
    sync(w, "succeeded", "main");
    sync(w, "failed", "other");
    assert.deepEqual(whys(await updater.runOnce()), ["rolled-back"]);
    assert.deepEqual((await state.connector(ID)).phase?.affectedSourceIds, ["other"]);
  }));

test("only an affected source recovering on the restored release can mark the update bad", () =>
  withWorld(async (w) => {
    const { state, updater } = await beginTwoWorkingSources(w);
    sync(w, "failed", "other");
    assert.deepEqual(whys(await updater.runOnce()), ["rolled-back"]);
    sync(w, "succeeded", "main");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).skipped, undefined);
    sync(w, "succeeded", "other");
    await updater.runOnce();
    const proved = await state.connector(ID);
    assert.equal(proved.phase, undefined);
    assert.deepEqual(proved.skipped?.map(({ cause, digest }) => [digest, cause]), [[digestOf(2), "stopped_sync"]]);
  }));

test("reconciling a rollback after activation preserves the affected sources in its intent", () =>
  withWorld(async (w) => {
    const { state, updater } = await beginTwoWorkingSources(w);
    const firstPhase = (await state.connector(ID)).phase;
    assert.ok(firstPhase);
    sync(w, "failed", "other");
    assert.deepEqual(whys(await updater.runOnce()), ["rolled-back"]);
    const rollback = (await state.connector(ID)).phase;
    assert.ok(rollback?.name === "verifying-rollback-sync");
    const intent: SwapIntent = {
      kind: "rollback", fromDigest: digestOf(2), toDigest: digestOf(1), toVersion: "1.0.0",
      startedAt: rollback.since, previousSucceeded: firstPhase.previousSucceeded, affectedSourceIds: ["other"],
    };
    // Reconstruct the durable boundary of an interrupted rollback: v1 is
    // active, but the ledger still holds the first phase and rollback intent.
    await state.mutate(ID, (fresh) => ({ ...fresh, phase: firstPhase, intent }));
    const reopened = build(w);
    await reopened.service.reconcileAutoUpdate!();
    const recovered = await reopened.state.connector(ID);
    assert.equal(recovered.intent, undefined);
    assert.deepEqual(recovered.phase?.affectedSourceIds, ["other"]);
    assert.equal((await reopened.service.status())[0]?.digest, digestOf(1));
  }));

test("legacy rollback phases without affected-source evidence expire without marking the digest bad", () =>
  withWorld(async (w) => {
    const { state, updater } = await beginTwoWorkingSources(w);
    sync(w, "failed", "other");
    assert.deepEqual(whys(await updater.runOnce()), ["rolled-back"]);
    const phase = (await state.connector(ID)).phase;
    assert.ok(phase);
    await state.mutate(ID, (fresh) => ({ ...fresh, phase: { ...phase, affectedSourceIds: undefined } }));
    sync(w, "succeeded", "main");
    w.clock = Date.parse(phase.since) + FIRST_SYNC_WINDOW_MS;
    await updater.runOnce();
    const expired = await state.connector(ID);
    assert.equal(expired.phase, undefined);
    assert.equal(expired.skipped, undefined);
  }));

test("rollback, then the older version's sync works: the digest is skipped for good, by every path, and a newer one is still tried", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    const updatedAt = (await state.connector(ID)).phase?.updatedAt;
    sync(w, "failed");
    await updater.runOnce();
    sync(w, "succeeded");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).phase, undefined);
    assert.deepEqual((await state.connector(ID)).skipped, [{ at: updatedAt, cause: "stopped_sync", digest: digestOf(2), version: "1.1.0" }], "the older version synced fine: it stopped the sync");
    assert.equal((await projectionOf(service)).skipped?.cause, "stopped_sync");
    for (let i = 0; i < 3; i += 1) await updater.runOnce();
    assert.equal(w.calls.update, 1, "the skipped release is not installed again");
    assert.equal((await service.status())[0]?.version, "1.0.0");
    await assert.rejects(service.update(ID), /not installed again/, "not by a manual update either");
    await assert.rejects(service.install(ID, digestOf(2)), /not installed again/, "not by a pinned install");
    // The next newer release is tried as usual, and the skipped digest stays skipped.
    w.manifests.set(digestOf(3), manifestV("1.2.0"));
    w.catalog = [entryFor(3, "1.2.0")];
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    assert.equal((await service.status())[0]?.version, "1.2.0");
    assert.deepEqual((await state.connector(ID)).skipped?.map((entry) => entry.digest), [digestOf(2)]);
  }));

test("a set of skipped digests: every one is refused by the updater, a manual update, and a pinned install", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    w.manifests.set(digestOf(3), manifestV("1.2.0"));
    const at = new Date(w.clock).toISOString();
    await state.mutate(ID, (s) => ({
      ...s,
      skipped: [
        { at, digest: digestOf(2), version: "1.1.0" },
        { at, digest: digestOf(3), version: "1.2.0" },
      ],
    }));
    const projected = await projectionOf(service);
    assert.deepEqual(projected.skipped_digests.map((entry: { digest: string }) => entry.digest), [digestOf(2), digestOf(3)], "the owner's pages read the whole set");
    for (const n of [2, 3]) {
      w.catalog = [entryFor(n, `${String(n)}.0.0`)];
      assert.deepEqual(whys(await updater.runOnce()), ["skipped version"]);
      await assert.rejects(service.update(ID), /not installed again/);
      await assert.rejects(service.install(ID, digestOf(n)), /not installed again/);
    }
    assert.equal((await service.status())[0]?.version, "1.0.0");
    assert.equal(w.calls.update, 0);
  }));

test("rollback, then the older version's sync fails too: no blame, one more unattended try only after the old version syncs again, then it is skipped", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    const settled = await state.connector(ID);
    assert.equal(settled.skipped, undefined);
    assert.equal(settled.phase, undefined);
    assert.equal(settled.maybeCause, undefined);
    assert.equal(settled.attempts?.[digestOf(2)]?.awaitingOldSuccess, true);
    // No retry while the old version has not synced successfully again.
    for (let i = 0; i < 3; i += 1) assert.deepEqual(whys(await updater.runOnce()), ["attempt limit"]);
    assert.equal(w.calls.update, 1);
    // The old version syncs ok: one more try is allowed.
    sync(w, "succeeded");
    // The completed recovery is strictly before the next plan's pre-swap cutoff.
    w.clock += 1;
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    assert.equal(w.calls.update, 2);
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.count, 2);
    assert.equal((await state.connector(ID)).phase?.previousSucceeded.main, true);
    // It fails again where the old version worked: rolled back a second time, and the digest is skipped.
    sync(w, "failed");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
    assert.deepEqual((await state.connector(ID)).skipped?.map((entry) => [entry.digest, entry.cause]), [[digestOf(2), "two_tries"]], "the older version failed between the two tries");
    assert.equal((await projectionOf(service)).skipped?.cause, "two_tries");
    sync(w, "succeeded");
    for (let i = 0; i < 3; i += 1) await updater.runOnce();
    assert.equal(w.calls.update, 2, "never a third unattended install of one digest");
    assert.equal((await service.status())[0]?.version, "1.0.0");
  }));

test("an unattended retry waits for the failed source, not a healthy sibling", () =>
  withWorld(async (w) => {
    const { state, updater } = await beginTwoWorkingSources(w);
    sync(w, "failed", "other");
    assert.deepEqual(whys(await updater.runOnce()), ["rolled-back"]);
    sync(w, "failed", "other");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).phase, undefined);

    sync(w, "succeeded", "main");
    assert.deepEqual(whys(await updater.runOnce()), ["attempt limit"]);
    const gated = (await state.connector(ID)).attempts?.[digestOf(2)];
    assert.equal(gated?.awaitingOldSuccess, true);
    assert.deepEqual(gated?.affectedSourceIds, ["other"]);
    assert.equal(w.calls.update, 1);

    sync(w, "succeeded", "other");
    assert.deepEqual(whys(await updater.runOnce()), ["installed"]);
    assert.equal(w.calls.update, 2);
  }));

test("rollback that itself fails: the update may be the cause; nothing is retried", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w, undefined, true);
    await updater.runOnce();
    const updatedAt = (await state.connector(ID)).phase?.updatedAt;
    sync(w, "failed");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rollback-failed"]);
    assert.deepEqual((await state.connector(ID)).maybeCause, { at: updatedAt, digest: digestOf(2) });
    assert.equal((await state.connector(ID)).skipped, undefined);
    await updater.runOnce();
    assert.equal(w.calls.rollback, 1);
    assert.equal((await service.status())[0]?.version, "1.1.0");
  }));

test("no rollback when the sync before the update had failed too, or when the first sync works", () =>
  withWorld(async (w) => {
    const { state, updater } = await installedV1ThenPublish(w);
    w.syncs = [run(w, w.clock - 3_600_000, "failed")];
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    assert.equal(w.calls.rollback, 0);
    assert.equal((await state.connector(ID)).phase, undefined);
  }));

test("no rollback while a sync is running; it waits for the next round", () =>
  withWorld(async (w) => {
    const { updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    w.running = true;
    assert.deepEqual(await updater.runOnce(), [{ connectorId: ID, outcome: "skipped", why: "rollback waits: sync_running" }]);
    w.running = false;
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
  }));

test("a rollback that finds the install lock busy waits for the next round, and the update still goes back", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    const { acquireDirectoryLock } = await import("../server/connector-install/directory-lock.ts");
    const lock = acquireDirectoryLock(w.dataDir, ".connector-install.lock", "Another connector installation is in progress.");
    try {
      assert.deepEqual(await updater.runOnce(), [{ connectorId: ID, outcome: "skipped", why: "rollback waits: busy" }]);
    } finally {
      lock.release();
    }
    const waiting = await state.connector(ID);
    assert.equal(waiting.maybeCause, undefined, "a busy lock is not a failed rollback");
    assert.ok(waiting.phase, "the evidence is kept for the next round");
    assert.equal((await service.status())[0]?.version, "1.1.0");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
    assert.equal((await service.status())[0]?.version, "1.0.0");
  }));

for (const [name, busy] of [
  ["the catalog refresh lock is busy", () => new DirectoryLockBusyError(".connector-catalog.lock", "Another connector catalog refresh is in progress.")],
  ["a download check stopped it", () => new ConnectorDownloadRefused("the proxy needs a sign-in", "connector_download_proxy_sign_in")],
  ["the download took too long", () => new ConnectorInstallTimeoutError(ID, 1000)],
  ["the registry cannot be reached", () => Object.assign(new TypeError("fetch failed"), {})],
] as const) {
  test(`an install that fails because ${name} is tried again next round and says nothing meanwhile`, () =>
    withWorld(async (w) => {
      const { service, state, updater } = await installedV1ThenPublish(w);
      const original = service.update;
      let blip = true;
      service.update = async (connectorId, options) => {
        if (blip) throw busy();
        return original(connectorId, options);
      };
      assert.equal(whys(await updater.runOnce())[0], "busy or registry unreachable");
      assert.equal((await state.connector(ID)).failedAttempt, undefined, "a passing condition is not a failed release");
      assert.equal((await service.status())[0]?.version, "1.0.0");
      blip = false;
      assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    }));
}

test("a rollback records whose syncs stopped, so only those people are told", () =>
  withWorld(async (w) => {
    w.owners = { main: "person-b", other: "person-a" };
    const { state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    sync(w, "succeeded");
    await updater.runOnce();
    const settled = await state.connector(ID);
    assert.deepEqual(settled.skipped?.map((entry) => entry.ownerSubjectIds), [["person-b"]], "only the source that stopped, not every source of the connector");
  }));

test("a rollback that cannot go back records whose sync failed", () =>
  withWorld(async (w) => {
    w.owners = { main: "person-b" };
    const { state, updater } = await installedV1ThenPublish(w, undefined, true);
    await updater.runOnce();
    sync(w, "failed");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rollback-failed"]);
    assert.deepEqual((await state.connector(ID)).maybeCause?.ownerSubjectIds, ["person-b"]);
  }));

test("rollbackToPrevious reuses the kept install root: no download, same digest and root, and it spends the history row", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    const v1 = (await service.status())[0];
    await service.update(ID, { unattended: { approvedManifest: manifestV("1.1.0"), fromDigest: digestOf(1), previousSucceeded: { main: true } } });
    const before = w.manifests.get(digestOf(1));
    w.manifests.delete(digestOf(1));
    try {
      const restored = await service.rollbackToPrevious!(ID, digestOf(2));
      assert.equal(restored.digest, digestOf(1));
      assert.equal(restored.root, v1?.root);
    } finally {
      if (before) w.manifests.set(digestOf(1), before);
    }
    assert.equal((await state.connector(ID)).previous, undefined);
    await assert.rejects(service.rollbackToPrevious!(ID, digestOf(2)), /no earlier version/);
  }));

test("a changed offer is refused before a swap and does not poison its digest", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    const original = service.update;
    w.manifests.set(digestOf(3), manifestV("1.2.0"));
    service.update = async (connectorId, options) => {
      // The registry published another release between classification and the actual swap.
      w.catalog = [entryFor(3, "1.2.0")];
      return original(connectorId, options);
    };
    assert.deepEqual(whys(await updater.runOnce()), ["release changed"]);
    assert.equal((await state.connector(ID)).failedAttempt, undefined);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
  }));

test("one interrupted connector with a failing reconcile does not stop another rollback", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    const broken = "synthetic-broken";
    w.failReadFor = broken;
    await state.mutate(broken, () => ({
      phase: { digest: digestOf(2), evidence: {}, fromDigest: digestOf(1), name: "verifying-first-sync",
        previousSucceeded: {}, since: new Date(w.clock).toISOString(), updatedAt: new Date(w.clock).toISOString(), version: null },
    }));
    assert.deepEqual((await updater.runOnce()).map((row) => row.outcome), ["rolled-back"]);
    assert.ok((await state.connector(broken)).blocked);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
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
      callerIsAdmin: async () => true,
      requireAdmin: () => undefined,
      requireOwner: () => undefined,
      requirePerson: () => undefined,
      requireToken: () => undefined,
      service,
    });
    const replies: AutoUpdateEnvelope[] = [];
    const res: Res = { json: (body) => { replies.push(body as AutoUpdateEnvelope); }, status() { return res; } };
    await routes.get("GET /v1/owner/connector-install/auto-update")!({}, res);
    const [sent] = replies;
    assert.ok(sent);
    assert.equal(sent.object, "connector_auto_update");
    assert.equal(sent.data.enabled, true);
    assert.deepEqual(sent.data.connectors[ID]?.held, {
      at: (await state.connector(ID)).held?.at, digest: digestOf(2), kinds: ["Your repositories"], reason: "removed_streams", version: "1.1.0",
    });
    assert.equal(JSON.stringify(sent).includes(w.dataDir), false, "no install path leaves the server");
    await routes.get("POST /v1/owner/connector-install/auto-update/settings")!({ body: { enabled: false } }, res);
    assert.equal(replies[1]?.data.enabled, false);
    assert.equal(await state.enabled(), false);
    await routes.get("POST /v1/owner/connector-install/auto-update/settings")!({ body: { enabled: "no" } }, res);
    assert.deepEqual(failures, [{ code: "invalid_request", status: 400 }]);
    assert.equal(await state.enabled(), false);
    const update = routes.get("POST /v1/owner/connector-install/update")!;
    await update({ body: { connector_id: ID, digest: digestOf(1) } }, res);
    assert.equal(failures.at(-1)?.code, "connector_update_release_changed");
    assert.equal(failures.at(-1)?.status, 409);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    await update({ body: { connector_id: ID, digest: digestOf(2) } }, res);
    assert.equal((await service.status())[0]?.digest, digestOf(2));
  }));

async function projectionOf(service: ReturnType<typeof createConnectorInstallService>): Promise<ProjectedConnector> {
  const { mountOwnerConnectorInstall } = await import("../server/routes/owner-connector-install.ts");
  let read: ((req: object, res: { json: (body: unknown) => void }) => Promise<void>) | undefined;
  mountOwnerConnectorInstall({
    get(path: string, ...args: unknown[]) { if (path.endsWith("/auto-update")) read = args.at(-1) as typeof read; },
    post() {},
  } as never, {
    handleError: (_res, error) => { throw error; },
    pdppError: () => undefined,
    readinessResolver: { resolveMany: async () => [] } as never,
    callerIsAdmin: async () => true,
    requireAdmin: () => undefined,
    requireOwner: () => undefined,
    requirePerson: () => undefined,
    requireToken: () => undefined,
    service,
  });
  const replies: AutoUpdateEnvelope[] = [];
  await read!({}, { json: (body) => { replies.push(body as AutoUpdateEnvelope); } });
  const projected = replies[0]?.data.connectors[ID];
  assert.ok(projected);
  return projected;
}

test("a failed automatic install is reported with its date and release, and cleared when that version or a newer one installs", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    w.catalog = [{ ...entryFor(2, "1.1.0"), config_digest: "sha256:not-a-digest" }];
    await updater.runOnce();
    const failed = await projectionOf(service);
    assert.deepEqual(failed.install_failed, { at: new Date(w.clock).toISOString(), digest: digestOf(2), version: "1.1.0" });
    // The same release is not tried again, so the line stays.
    await updater.runOnce();
    assert.equal((await projectionOf(service)).install_failed?.digest, digestOf(2));
    // A newer release installs: the line is gone.
    w.manifests.set(digestOf(3), manifestV("1.2.0"));
    w.catalog = [entryFor(3, "1.2.0")];
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    assert.equal((await projectionOf(service)).install_failed, null);
    assert.equal((await state.connector(ID)).failedAttempt, undefined);
  }));

test("a failed automatic install is also cleared when the owner installs that version by hand", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    w.catalog = [{ ...entryFor(2, "1.1.0"), config_digest: "sha256:not-a-digest" }];
    await updater.runOnce();
    assert.ok((await state.connector(ID)).failedAttempt);
    w.catalog = [entryFor(2, "1.1.0")];
    await service.update(ID);
    assert.equal((await state.connector(ID)).failedAttempt, undefined);
  }));

// ---- Properties of the formal model (see the PR): fence, compare-and-swap, crash points, evidence, exact bytes ----

const PLAN_V1 = { approvedManifest: manifestV("1.1.0"), fromDigest: digestOf(1), previousSucceeded: { main: true } };

test("fence: a swap re-checks under the lifecycle lock; a stale plan, a running sync, a switch turned off or a pending swap refuse it and leave no intent", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    const refused = async (why: string, plan = PLAN_V1) => {
      await assert.rejects(
        service.update(ID, { unattended: plan }),
        (error: unknown) => error instanceof UnattendedSwapRefusedError && error.why === why
      );
      assert.equal((await state.connector(ID)).intent, undefined);
      assert.equal((await service.status())[0]?.digest, digestOf(1));
    };
    await refused("stale", { approvedManifest: manifestV("1.1.0"), fromDigest: digestOf(9), previousSucceeded: { main: true } });
    w.running = true;
    await refused("sync_running");
    w.running = false;
    await state.setEnabled(false);
    await refused("switch_off");
    await state.setEnabled(true);
    await state.mutate(ID, (s) => ({ ...s, phase: { digest: digestOf(1), evidence: {}, fromDigest: digestOf(1), name: "verifying-first-sync", previousSucceeded: {}, since: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", version: "1.0.0" } }));
    await refused("pending");
    await state.mutate(ID, (s) => ({ ...s, phase: undefined, blocked: { at: "2026-12-01T00:00:00.000Z", reason: "test" } }));
    await refused("blocked");
  }));

test("compare-and-swap: an owner install between planning and the swap makes the unattended swap stale; rollback refuses a digest that is not the verified one", () =>
  withWorld(async (w) => {
    const { service } = await installedV1ThenPublish(w);
    w.manifests.set(digestOf(3), manifestV("1.2.0"));
    w.catalog = [entryFor(3, "1.2.0")];
    await service.update(ID); // the owner installs v3 by hand after the plan was made on v1
    w.catalog = [entryFor(2, "1.1.0")];
    await assert.rejects(service.update(ID, { unattended: PLAN_V1 }), /Unattended update not started: stale/);
    assert.equal((await service.status())[0]?.digest, digestOf(3));
    await assert.rejects(service.rollbackToPrevious!(ID, digestOf(2)), /Unattended update not started: stale|no earlier version/);
    assert.equal((await service.status())[0]?.digest, digestOf(3));
  }));

test("crash point: the intent is written before activation; a stop before activation leaves the old install and a counted attempt", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    const intent: SwapIntent = {
      fromDigest: digestOf(1), kind: "auto", previousSucceeded: { main: true }, startedAt: new Date(w.clock).toISOString(),
      toDigest: digestOf(2), toVersion: "1.1.0",
    };
    await state.mutate(ID, (s) => ({ ...s, attempts: { [digestOf(2)]: { awaitingOldSuccess: false, count: 1 } }, intent }));
    // The old install is still active: reconciliation drops the intent and keeps the attempt counted.
    await service.reconcileAutoUpdate!();
    const after = await state.connector(ID);
    assert.equal(after.intent, undefined);
    assert.equal(after.attempts?.[digestOf(2)]?.count, 1);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    // The round then installs the update, which is the second and last try.
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.count, 2);
  }));

test("crash point: a stop after activation, before the phase was written: reconciliation finishes the swap and verification resumes", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    const replaced = (await service.status())[0]!;
    await service.update(ID); // activates v2 (a manual swap writes no phase)
    const startedAt = new Date(w.clock).toISOString();
    const intent: SwapIntent = {
      fromDigest: digestOf(1), kind: "auto", previousSucceeded: { main: true }, replaced, startedAt,
      toDigest: digestOf(2), toVersion: "1.1.0",
    };
    await state.mutate(ID, (s) => ({ ...s, attempts: { [digestOf(2)]: { awaitingOldSuccess: false, count: 1 } }, intent, phase: undefined, previous: undefined }));
    await service.reconcileAutoUpdate!();
    const after = await state.connector(ID);
    assert.equal(after.intent, undefined);
    assert.equal(after.phase?.name, "verifying-first-sync");
    assert.equal(after.phase?.digest, digestOf(2));
    assert.equal(after.phase?.since, startedAt);
    assert.equal(after.previous?.digest, digestOf(1), "the replaced install is the history row again");
    // A failed first sync after the restart rolls back, as if the process had never stopped.
    sync(w, "failed");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
  }));

test("crash point: state that matches no installed digest fails closed: the connector is blocked from unattended swaps until the owner installs by hand", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await state.mutate(ID, (s) => ({
      ...s,
      intent: { fromDigest: digestOf(7), kind: "auto", previousSucceeded: {}, startedAt: new Date(w.clock).toISOString(), toDigest: digestOf(8), toVersion: null },
    }));
    await service.reconcileAutoUpdate!();
    assert.ok((await state.connector(ID)).blocked);
    assert.equal((await state.connector(ID)).intent, undefined);
    assert.deepEqual(whys(await updater.runOnce()), ["blocked"]);
    assert.equal(w.calls.update, 0);
    await service.update(ID); // the owner decides
    assert.equal((await state.connector(ID)).blocked, undefined);
    // A phase for a digest that is not installed is stale the same way.
    await state.mutate(ID, (s) => ({ ...s, phase: { digest: digestOf(5), evidence: {}, fromDigest: digestOf(1), name: "verifying-first-sync", previousSucceeded: {}, since: new Date(w.clock).toISOString(), updatedAt: new Date(w.clock).toISOString(), version: null } }));
    await service.reconcileAutoUpdate!();
    assert.ok((await state.connector(ID)).blocked);
    assert.equal((await state.connector(ID)).phase, undefined);
  }));

test("fail closed: state that exists but cannot be read installs nothing, reads the switch as off, and does not throw", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await state.setEnabled(true);
    writeFileSync(join(w.dataDir, "connector-auto-update-state.json"), "{ not json");
    assert.equal(await state.enabled(), false);
    assert.deepEqual(await updater.runOnce(), []);
    assert.equal(w.calls.update, 0);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
  }));

test("first runs: per source, the first settled run after the swap decides; a failure blames the update only for a source that synced before", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    // Source "other" had failed before the update; "main" had succeeded.
    w.syncs.push(run(w, w.clock - 1_800_000, "failed", "other"));
    await updater.runOnce();
    // The source that failed before fails again: not the update's doing; waiting for "main".
    sync(w, "failed", "other");
    assert.deepEqual(whys(await updater.runOnce()), ["no sync since"]);
    assert.equal(w.calls.rollback, 0);
    const kept = (await state.connector(ID)).phase?.evidence;
    assert.equal(kept?.other?.status, "failed", "the first run of a source is kept in the phase");
    // "main" fails: that source synced before, so the update is blamed. Its later success changes nothing.
    sync(w, "failed", "main");
    sync(w, "succeeded", "main");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
  }));

test("first runs: a pre-swap failure and an unrelated success do not decide the update", () =>
  withWorld(async (w) => {
    const { state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    // A failed run that started before the swap began says nothing about the update.
    w.syncs.push(run(w, Date.parse((await state.connector(ID)).phase!.since) - 1000, "failed", "main"));
    assert.deepEqual(whys(await updater.runOnce()), ["no sync since"]);
    sync(w, "succeeded", "other");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).phase?.name, "verifying-first-sync");
    sync(w, "succeeded", "main");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).phase, undefined);
    assert.equal(w.calls.rollback, 0);
  }));

test("exact bytes: the manifest classified is the one of the digest installed, fetched by digest; installed bytes that differ are rolled back", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    // The registry would hand over a different manifest than the one classified (a removed stream).
    w.installBytes.set(digestOf(2), manifestV("1.1.0", (m) => { m.streams = []; }));
    const rounds = await updater.runOnce();
    assert.deepEqual(w.fetchedDigests, [digestOf(2)], "the classified manifest is the candidate digest's");
    assert.deepEqual(whys(rounds), ["installed bytes differ from the classified manifest"]);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    assert.equal((await state.connector(ID)).failedAttempt?.digest, digestOf(2));
    assert.ok(!w.activations.includes(digestOf(2)), "the unclassified bytes were never active, not even for a moment");
    assert.equal(w.calls.rollback, 0, "so there was nothing to go back from");
  }));

// ---- Facts read before the install fence are read again inside it, where the package changes ----

test("an acknowledged Off is not followed by a new activation: the switch is read again where the package changes", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    // The owner turns the switch off while the release is being downloaded, after the swap was admitted.
    w.duringInstall = () => state.setEnabled(false);
    await assert.rejects(
      service.update(ID, { unattended: PLAN_V1 }),
      (error: unknown) => error instanceof UnattendedSwapRefusedError && error.why === "switch_off"
    );
    assert.ok(!w.activations.includes(digestOf(2)), "the new release was not activated");
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    assert.equal((await state.connector(ID)).intent, undefined, "the refused swap leaves no intent");
  }));

test("turning the switch off waits for an activation already admitted, and admits none after it", () =>
  withWorld(async (w) => {
    const { state } = await installedV1ThenPublish(w);
    const order: string[] = [];
    const record = (name: string): Promise<void> => { order.push(name); return Promise.resolve(); };
    let finish: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { finish = resolve; });
    const admitted = state.admitWhileEnabled(async () => { await slow; await record("activated"); });
    const off = state.setEnabled(false).then(() => record("Off acknowledged"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, [], "Off is not acknowledged while an admitted activation is running");
    finish();
    await Promise.all([admitted, off]);
    assert.deepEqual(order, ["activated", "Off acknowledged"]);
    assert.deepEqual(await state.admitWhileEnabled(() => record("late activation")), { admitted: false });
    assert.deepEqual(order, ["activated", "Off acknowledged"], "no later activation ran");
  }));

test("a person who stopped being allowed during the download does not change the package", () =>
  withWorld(async (w) => {
    const { service } = await installedV1ThenPublish(w);
    let allowed = true;
    w.duringInstall = () => { allowed = false; return Promise.resolve(); };
    await assert.rejects(service.update(ID, { expectDigest: digestOf(2), mayChange: () => Promise.resolve(allowed) }), /may no longer make it/);
    assert.ok(!w.activations.includes(digestOf(2)), "asked again right before the swap, not only before the download");
    assert.equal((await service.status())[0]?.digest, digestOf(1));
  }));

test("Update all installs only what the classifier would install: a release that removes a stream is refused on the staged bytes and recorded as held", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w, (m) => { m.streams = []; });
    // No automatic round has looked at this release: the absence of a hold is not a review.
    assert.equal((await state.connector(ID)).held, undefined);
    await assert.rejects(service.update(ID, { bulk: true, expectDigest: digestOf(2) }), ConnectorUpdateReleaseChangedError);
    assert.ok(!w.activations.includes(digestOf(2)));
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    assert.equal((await state.connector(ID)).held?.digest, digestOf(2), "the owner's pages now show it as waiting for review");
    // The person who looks at that release and updates it by name is not stopped.
    assert.equal((await service.update(ID, { expectDigest: digestOf(2) })).digest, digestOf(2));
  }));

test("a hold on one release does not stop a newer release: Update all and the console rows read it the same way", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    await state.mutate(ID, (s) => ({ ...s, held: { at: new Date(w.clock).toISOString(), digest: digestOf(2), fromDigest: digestOf(1), kinds: [], reason: "unknown" as const, rule: UPDATE_RULE, version: "1.1.0" } }));
    w.manifests.set(digestOf(3), manifestV("1.2.0"));
    w.catalog = [entryFor(3, "1.2.0")];
    // The console's rule, applied to the very same recorded hold.
    const consoleLib = ["..", "..", "apps", "console", "src", "app", "(console)", "lib"].join("/");
    const contract: {
      updateWaitsForPerson: (view: unknown, auto: unknown, digest: string) => { held: unknown };
    } = await import(`${consoleLib}/connector-auto-update-contract.ts`);
    const auto = { blocked: null, held: (await state.connector(ID)).held };
    assert.ok(contract.updateWaitsForPerson({ enabled: false }, auto, digestOf(2)).held, "the held release still waits for the person");
    assert.equal(contract.updateWaitsForPerson({ enabled: false }, auto, digestOf(3)).held, null, "a newer release is not held by the older hold");
    assert.equal((await service.update(ID, { bulk: true, expectDigest: digestOf(3) })).digest, digestOf(3), "and Update all installs it");
  }));

// ---- The lifecycle table (update-lifecycle.md): cells that were missing ----

test("a stale manual Update for the digest an automatic update just installed leaves its verification and rollback armed", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce(); // installs v2: verifying its first sync, v1 kept for the way back
    const armed = await state.connector(ID);
    assert.equal(armed.phase?.name, "verifying-first-sync");
    // A Settings offer for v2 was open before it installed; its Update is pressed now.
    const activations = w.activations.length;
    assert.equal((await service.update(ID, { expectDigest: digestOf(2) })).digest, digestOf(2));
    assert.equal(w.activations.length, activations, "nothing was installed again");
    assert.deepEqual((await state.connector(ID)).phase, armed.phase, "the verification is untouched");
    assert.equal((await state.connector(ID)).previous?.digest, digestOf(1), "and so is the way back");
    sync(w, "failed");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"], "the first failed sync still rolls it back");
  }));

test("the same-version update by an admin still lifts a block, and only that", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    const armed = await state.connector(ID);
    await state.mutate(ID, (s) => ({ ...s, blocked: { at: new Date(w.clock).toISOString(), reason: "test" } }));
    await service.update(ID, { expectDigest: digestOf(2) });
    const after = await state.connector(ID);
    assert.equal(after.blocked, undefined);
    assert.deepEqual(after.phase, armed.phase);
  }));

test("Off cancels during staging do not spend the tries of a release that never installed", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    for (let cycle = 0; cycle < 3; cycle += 1) {
      // On, a swap is admitted, the owner turns Off while the release downloads: the swap is refused.
      // biome-ignore lint/performance/noAwaitInLoops: The cycles are sequential by definition.
      await state.setEnabled(true);
      w.duringInstall = () => state.setEnabled(false);
      // biome-ignore lint/performance/noAwaitInLoops: The cycles are sequential by definition.
      await assert.rejects(service.update(ID, { unattended: PLAN_V1 }), (error: unknown) => error instanceof UnattendedSwapRefusedError && error.why === "switch_off");
      assert.equal((await state.connector(ID)).attempts?.[digestOf(2)], undefined, `cycle ${String(cycle)}: no try was spent`);
    }
    w.duringInstall = undefined;
    await state.setEnabled(true);
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"], "On again: the release is still attempted");
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.count, 1);
  }));

test("a download that fails before activation still counts as a try", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    w.duringInstall = () => Promise.reject(new Error("download stopped"));
    await assert.rejects(service.update(ID, { unattended: PLAN_V1 }), /download stopped/);
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.count, 1, "when activation is not proven absent the try stays spent");
  }));

test("Update all does not reinstall a data source that was removed after the batch was queued", () =>
  withWorld(async (w) => {
    w.manifests.set(digestOf(1), manifestV("1.0.0"));
    w.manifests.set(digestOf(2), manifestV("1.1.0"));
    w.catalog = [entryFor(1, "1.0.0")];
    const { service } = build(w, false, true);
    await service.install(ID, digestOf(1));
    w.catalog = [entryFor(2, "1.1.0")];
    await service.uninstall(ID); // the owner removes it after the batch row was queued
    const activations = w.activations.length;
    await assert.rejects(service.update(ID, { bulk: true, expectDigest: digestOf(2) }), ConnectorNotInstalledError);
    assert.equal(w.activations.length, activations, "nothing was activated");
    assert.deepEqual(await service.status(), []);
    // One Update the person pressed on the release they were shown installs it again: it is their own act, not a queued row.
    assert.equal((await service.update(ID, { expectDigest: digestOf(2) })).digest, digestOf(2));
  }));

test("Update all installs nothing while a sync of the data source is admitted or running", () =>
  withWorld(async (w) => {
    const { service } = await installedV1ThenPublish(w);
    w.running = true;
    const activations = w.activations.length;
    await assert.rejects(service.update(ID, { bulk: true, expectDigest: digestOf(2) }), ConnectorSyncRunningError);
    assert.equal(w.activations.length, activations, "nothing was activated under a running sync");
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    // Once the run has ended the same queued row installs.
    w.running = false;
    assert.equal((await service.update(ID, { bulk: true, expectDigest: digestOf(2) })).digest, digestOf(2));
  }));

test("the person's own named Update is not held by a running sync (only automatic updates, Update all rows and rollback are)", () =>
  withWorld(async (w) => {
    const { service } = await installedV1ThenPublish(w);
    w.running = true;
    assert.equal((await service.update(ID, { expectDigest: digestOf(2) })).digest, digestOf(2));
  }));

test("an update that names no digest is classified too, and a named one is the person's own review", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w, (m) => { m.streams = []; });
    await assert.rejects(service.update(ID, { reviewFirst: true }), ConnectorUpdateReleaseChangedError);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    assert.equal((await state.connector(ID)).held?.digest, digestOf(2));
    assert.equal((await service.update(ID, { expectDigest: digestOf(2) })).digest, digestOf(2));
  }));

test("a retry that waits for the restored version is released only by a sync on that digest", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    sync(w, "failed");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.awaitingOldSuccess, true);
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.restoredDigest, digestOf(1));
    // The owner installs another version by hand; it syncs fine. That says nothing about the restored one.
    w.manifests.set(digestOf(3), manifestV("1.2.0"));
    w.catalog = [entryFor(3, "1.2.0")];
    await service.update(ID);
    assert.equal((await service.status())[0]?.digest, digestOf(3));
    sync(w, "succeeded");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.awaitingOldSuccess, true, "still waiting for the restored digest");
  }));

test("a restored version that goes a day without a sync is not offered the same release again until a restored sync succeeds", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    await updater.runOnce();
    sync(w, "failed");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
    const phase = (await state.connector(ID)).phase;
    assert.equal(phase?.name, "verifying-rollback-sync");
    // No sync of the restored version for a full day: the verification ends without evidence either way.
    w.clock = Date.parse(phase?.since ?? "") + FIRST_SYNC_WINDOW_MS;
    assert.deepEqual(whys(await updater.runOnce()), ["first sync window expired"]);
    assert.equal((await state.connector(ID)).phase, undefined);
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.awaitingOldSuccess, true, "the guard outlives the verification");
    assert.deepEqual(whys(await updater.runOnce()), ["attempt limit"]);
    assert.equal((await service.status())[0]?.digest, digestOf(1), "the bad release is not installed again");
    // One good sync of the restored version releases it.
    sync(w, "succeeded");
    await updater.runOnce();
    assert.equal((await state.connector(ID)).attempts?.[digestOf(2)]?.awaitingOldSuccess, false);
  }));

test("the evidence that the old version worked is read inside the fence: a run that failed after the updater looked is counted", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    // The updater planned on "main synced fine", then a sync of the old version started and failed before the fence.
    w.beforeRunCheck = () => { w.syncs.push(run(w, w.clock - 1000, "failed")); };
    await service.update(ID, { unattended: PLAN_V1 });
    assert.deepEqual((await state.connector(ID)).phase?.previousSucceeded, { main: false }, "the swap is judged on the newest run, not the plan's");
  }));

test("an interrupted swap whose manifest could not be registered is finished by a later reconcile, with nothing for the owner to do", () =>
  withWorld(async (w) => {
    const { service, state, updater } = await installedV1ThenPublish(w);
    const replaced = (await service.status())[0]!;
    await service.update(ID); // activates v2; the process then stops before the phase is written
    const intent: SwapIntent = {
      fromDigest: digestOf(1), kind: "auto", previousSucceeded: { main: true }, replaced, startedAt: new Date(w.clock).toISOString(),
      toDigest: digestOf(2), toVersion: "1.1.0",
    };
    await state.mutate(ID, (s) => ({ ...s, attempts: { [digestOf(2)]: { awaitingOldSuccess: false, count: 1 } }, intent, phase: undefined, previous: undefined }));
    w.failRegister = true;
    await service.reconcileAutoUpdate!();
    assert.ok((await state.connector(ID)).intent, "the unfinished swap is kept");
    w.failRegister = false;
    await service.reconcileAutoUpdate!();
    const after = await state.connector(ID);
    assert.equal(after.intent, undefined);
    assert.equal(after.blocked, undefined, "the block that only said it could not finish is gone");
    assert.equal(after.phase?.name, "verifying-first-sync");
    sync(w, "failed");
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
  }));

test("an interrupted swap whose active install cannot be verified is not turned into a phase, and launches wait for it", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    const replaced = (await service.status())[0]!;
    await service.update(ID); // activates v2; the process then stops before the phase is written
    const activated = (await service.status())[0]!;
    assert.equal(activated.digest, digestOf(2));
    const intent: SwapIntent = {
      fromDigest: digestOf(1), kind: "auto", previousSucceeded: { main: true }, replaced, startedAt: new Date(w.clock).toISOString(),
      toDigest: digestOf(2), toVersion: "1.1.0",
    };
    await state.mutate(ID, (s) => ({ ...s, attempts: { [digestOf(2)]: { awaitingOldSuccess: false, count: 1 } }, intent, phase: undefined, previous: undefined }));
    // After the restart, before any settlement: the queued sync asks whether it may start.
    assert.equal(await service.hasPendingSwap?.(ID), true, "a launch waits while the record is unsettled");
    // The saved bytes no longer verify.
    rmSync(join(activated.root, "profile", "collection-profile.json"));
    await service.reconcileAutoUpdate!();
    const held = await state.connector(ID);
    assert.ok(held.intent, "the record is kept until the install is verified");
    assert.equal(held.phase, undefined, "no verification phase is written for an install nobody verified");
    assert.equal(await service.hasPendingSwap?.(ID), true, "launches still wait");
    // Once the bytes verify again, the same record settles into the verification phase.
    writeFileSync(join(activated.root, "profile", "collection-profile.json"), JSON.stringify(w.manifests.get(digestOf(2))));
    await service.reconcileAutoUpdate!();
    const settled = await state.connector(ID);
    assert.equal(settled.intent, undefined);
    assert.equal(settled.phase?.name, "verifying-first-sync");
    assert.equal(await service.hasPendingSwap?.(ID), false, "launches go through once settled");
  }));

test("dormant sources stop holding first-sync settlement open at the durable deadline", () =>
  withWorld(async (w) => {
    const { state, updater } = await installedV1ThenPublish(w);
    w.syncs.push(run(w, w.clock - 3_600_000, "failed", "not-yet-ready"));
    await updater.runOnce();
    const phase = (await state.connector(ID)).phase;
    assert.ok(phase);
    // A different previously failing source is still failing, so the update is not blamed.
    w.syncs.push(run(w, Date.parse(phase.since) + 1, "failed", "not-yet-ready"));
    w.clock = Date.parse(phase.since) + FIRST_SYNC_WINDOW_MS - 1;
    assert.deepEqual(whys(await updater.runOnce()), ["no sync since"]);
    assert.ok((await state.connector(ID)).phase);
    w.clock++;
    assert.deepEqual(whys(await updater.runOnce()), ["first sync settled"]);
    assert.equal((await state.connector(ID)).phase, undefined);
    assert.equal(w.calls.rollback, 0);
  }));

test("manual first install and reinstall date the choice and clear stale verification and blame", () =>
  withWorld(async (w) => {
    w.manifests.set(digestOf(1), manifestV("1.0.0"));
    w.catalog = [entryFor(1, "1.0.0")];
    const { service, state } = build(w, false, true);
    await service.install(ID, digestOf(1));
    assert.ok((await state.connector(ID)).updatedAt, "the first manual install is dated");
    const at = "2026-01-01T00:00:00.000Z";
    await state.mutate(ID, (before) => ({ ...before, updatedAt: at,
      blocked: { at, reason: "old interrupted update" }, maybeCause: { at, digest: digestOf(2) },
      phase: { digest: digestOf(1), evidence: {}, fromDigest: digestOf(2), name: "verifying-first-sync",
        previousSucceeded: {}, since: at, updatedAt: at, version: "1.0.0" },
    }));
    await service.uninstall(ID);
    assert.deepEqual(await service.status(), [], "the real uninstall removed the active install");
    await service.install(ID, digestOf(1));
    const after = await state.connector(ID);
    assert.ok(after.updatedAt && Date.parse(after.updatedAt) > Date.parse(at));
    assert.equal(after.blocked, undefined);
    assert.equal(after.phase, undefined);
    assert.equal(after.maybeCause, undefined);
  }));

test("well-formed JSON with malformed nested update state refuses an unattended install", () =>
  withWorld(async (w) => {
    const { service, state } = await installedV1ThenPublish(w);
    await state.setEnabled(true);
    writeFileSync(join(w.dataDir, "connector-auto-update-state.json"), JSON.stringify({
      rows: {
        owner: { json: JSON.stringify({ autoInstall: true }), version: 1 },
        ["connector:" + ID]: { json: JSON.stringify({ attempts: { [digestOf(2)]: { awaitingOldSuccess: false, count: "bad" } } }), version: 1 },
      },
    }));
    await assert.rejects(state.connector(ID), AutoUpdateStateUnreadableError);
    await assert.rejects(service.update(ID, { expectDigest: digestOf(2), unattended: {
      approvedManifest: manifestV("1.1.0"), fromDigest: digestOf(1), previousSucceeded: { main: true },
    } }), AutoUpdateStateUnreadableError);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
  }));

test("a held or failed candidate is reclassified when the installed digest is different", async () => {
  for (const memo of ["held", "failedAttempt"] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: Each memo is exercised against an isolated install/state file.
    await withWorld(async (w) => {
      const { state, updater } = await installedV1ThenPublish(w);
      const at = new Date(w.clock).toISOString();
      const entry = { at, digest: digestOf(2), fromDigest: digestOf(9), version: "1.1.0" };
      await state.mutate(ID, (before) => ({
        ...before,
        ...(memo === "held" ? { held: { ...entry, kinds: [], reason: "unknown" as const } } : { failedAttempt: entry }),
      }));
      assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
      assert.deepEqual(w.fetchedDigests, [digestOf(2)]);
    });
  }
});

// A sync still running on the old package would save records under the old names after the change is dated.
const renames = (m: Manifest) => {
  m.capabilities = { record_identity: { generation: 1 } };
};

test("the person's own Update that renames records is refused while a sync runs", () =>
  withWorld(async (w) => {
    const { service } = await installedV1ThenPublish(w, renames);
    w.running = true;
    const activations = w.activations.length;
    await assert.rejects(service.update(ID, { expectDigest: digestOf(2) }), ConnectorSyncRunningError);
    assert.equal(w.activations.length, activations, "nothing was activated under a running sync");
    assert.equal((await service.status())[0]?.digest, digestOf(1));
    w.running = false;
    assert.equal((await service.update(ID, { expectDigest: digestOf(2) })).digest, digestOf(2));
  }));

// Every change of `capabilities` is held for the person, so no unattended path installs one of these.
test("an automatic update never installs one that renames records; the person installs it", () =>
  withWorld(async (w) => {
    const { service, updater } = await installedV1ThenPublish(w, renames);
    assert.deepEqual(whys(await updater.runOnce()), ["held"]);
    assert.equal((await service.status())[0]?.digest, digestOf(1));
  }));

test("what the previous release held or failed to install is judged again once by the new rule; skips stay", () =>
  withWorld(async (w) => {
    const { updater, state } = await installedV1ThenPublish(w);
    const left = { at: null, digest: digestOf(2), fromDigest: digestOf(1), version: "1.1.0" };
    // As the previous release wrote them: no rule number.
    await state.mutate(ID, (fresh) => ({
      ...fresh,
      failedAttempt: left,
      held: { ...left, kinds: [], reason: "unknown" },
      skipped: [{ at: null, digest: digestOf(3), version: "1.2.0" }],
    }));
    assert.deepEqual((await updater.runOnce()).map((round) => round.outcome), ["installed"]);
    const after = await state.connector(ID);
    assert.equal(after.held, undefined);
    assert.equal(after.failedAttempt, undefined);
    assert.equal(after.skipped?.length, 1);
  }));

test("a hold records its rule and stands until the rule changes; a new major version is readable by an older server", () =>
  withWorld(async (w) => {
    const { updater, state } = await installedV1ThenPublish(w, (m) => {
      m.version = "2.0.0";
    });
    assert.deepEqual((await updater.runOnce()).map((round) => round.outcome), ["held"]);
    const held = (await state.connector(ID)).held;
    // An older server knows `unknown` and ignores the two new keys.
    assert.equal(held?.reason, "unknown");
    assert.equal(held?.why, "new_major_version");
    assert.equal(held?.rule, UPDATE_RULE);
    await updater.runOnce();
    assert.equal(w.calls.manifestFetches, 1, "a hold of this rule is not judged again");
  }));

test("a stream that an update adds and marks off at first stays off for a source that exists", () =>
  withWorld(async (w) => {
    initDb(":memory:");
    try {
      const { updater } = await installedV1ThenPublish(w, (m) => {
        m.streams.push({ ...m.streams[0]!, name: "raw_output", selected_by_default: false } as Manifest["streams"][number]);
      });
      getDb().prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)").run(ID, "2026-12-28T00:00:00.000Z");
      await createSqliteConnectorInstanceStore().upsert({
        connectorId: ID,
        connectorInstanceId: "cin_existing",
        createdAt: "2026-12-28T00:00:00.000Z",
        displayName: "GitHub",
        ownerSubjectId: "owner",
        sourceBinding: { kind: "account" },
        sourceBindingKey: "one",
        sourceKind: "account",
        status: "active",
        updatedAt: "2026-12-28T00:00:00.000Z",
      });
      assert.deepEqual((await updater.runOnce()).map((round) => round.outcome), ["installed"]);
      assert.deepEqual([...(await resolveRunSettings({ connectorInstanceId: "cin_existing" })).leftOut], ["raw_output"]);
    } finally {
      closeDb();
    }
  }));

test("a source whose writer is busy, or a settings write that lost a race, is tried again and spends no try", () =>
  withWorld(async (w) => {
    const { updater, state } = await installedV1ThenPublish(w);
    for (const busy of [new ConnectorInstanceAdmissionError(), new ConfigStaleWriteError(2, 1), new ConnectorInstanceAdmissionError()]) {
      w.duringInstall = () => Promise.reject(busy);
      assert.deepEqual((await updater.runOnce()).map((round) => round.outcome), ["skipped"]);
      assert.equal((await state.connector(ID)).failedAttempt, undefined, busy.name);
    }
    w.duringInstall = undefined;
    assert.deepEqual((await updater.runOnce()).map((round) => round.outcome), ["installed"]);
  }));
