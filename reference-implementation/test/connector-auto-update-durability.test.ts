// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The automatic-update state in the database, and a released manifest pair through the production registration.
 *
 * The state is versioned (compare-and-swap), survives a restart, and an unreadable row reads as "do nothing".
 * The pair is real: amazon 0.2.17 and 0.2.18 from the data-connectors history, installed through the install
 * service with the server's own manifest registration; the registered manifest follows the install, and the
 * rollback registers the older one again.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { createAutoUpdater, type SettledRun } from "../server/connector-install/auto-updater.ts";
import { AutoUpdateStateUnreadableError, createDbAutoUpdateStateStore } from "../server/connector-install/auto-update-state.ts";
import {
  type ConnectorCatalogEntry,
  createConnectorInstallService,
  createFileConnectorInstallStore,
} from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";

type Manifest = Record<string, any>;

const released = (file: string): Manifest =>
  JSON.parse(readFileSync(new URL(`./fixtures/auto-update-manifest-pairs/${file}.json`, import.meta.url), "utf8"));

test("SQLite state: versioned writes, survives a restart, and an unreadable row reads as off and as an error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-db-"));
  const dbPath = join(dir, "pdpp.sqlite");
  initDb(dbPath);
  try {
    const store = createDbAutoUpdateStateStore();
    assert.equal(await store.enabled(), true, "no row: the default is on");
    assert.deepEqual(await store.read("github"), { state: {}, version: 0 });
    // Two writers read the same version: only the first write applies.
    assert.equal(await store.compareAndWrite("github", 0, { skipped: [{ at: "t", digest: "sha256:a", version: "1" }] }), true);
    assert.equal(await store.compareAndWrite("github", 0, { skipped: [] }), false);
    const { version } = await store.read("github");
    assert.equal(version, 1);
    // Mutate retries on conflict and sees the freshest row.
    const next = await store.mutate("github", (state) => ({ ...state, updatedVersion: "2" }));
    assert.equal(next.skipped?.length, 1);
    await store.setEnabled(false);
    // A restart: the same file, a new connection.
    closeDb();
    initDb(dbPath);
    const reopened = createDbAutoUpdateStateStore();
    assert.equal(await reopened.enabled(), false);
    assert.equal((await reopened.connector("github")).skipped?.[0]?.digest, "sha256:a");
    assert.equal((await reopened.read("github")).version, 2);
    assert.deepEqual(Object.keys(await reopened.all()), ["github"]);
    // An unreadable row: the switch reads as off, the connector's state is an error, and the list leaves it out.
    getDb().prepare("UPDATE connector_auto_update_state SET state_json = '{ nope' WHERE state_key = 'owner' OR state_key = 'connector:github'").run();
    assert.equal(await reopened.enabled(), false);
    await assert.rejects(reopened.connector("github"), AutoUpdateStateUnreadableError);
    assert.deepEqual(await reopened.all(), {});
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("released pair: amazon 0.2.17 to 0.2.18 installs on its own through the production registration, and a failed first sync goes back and registers 0.2.17 again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-pair-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const v1 = released("amazon-0.2.17");
    const v2 = released("amazon-0.2.18");
    const id = String(v1.connector_key);
    const entry = (n: string, version: string): ConnectorCatalogEntry => ({
      config_digest: `sha256:${"c".repeat(64)}`,
      connector_id: id,
      connector_key: id,
      digest: `sha256:${n.repeat(64)}`,
      latest: true,
      tier: "supported",
      version,
    });
    const e1 = entry("1", String(v1.version));
    const e2 = entry("2", String(v2.version));
    const manifests = new Map<string, Manifest>([[e1.digest, v1], [e2.digest, v2]]);
    let catalog = [e1];
    const syncs: SettledRun[] = [];
    const service = createConnectorInstallService({
      ...installedConnectorManifestRegistration,
      catalogLoader: async () => catalog,
      dataDir: dir,
      hasActiveRun: async () => false,
      installArtifact: (root, target) => {
        mkdirSync(join(root, "profile"), { recursive: true });
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifests.get(target.digest)));
        writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
        writeFileSync(join(root, "provenance.json"), "{}\n");
      },
      store: createFileConnectorInstallStore(dir),
    });
    const registeredVersion = async () => (await getConnectorManifest(id))?.version;
    await service.install(id, e1.digest);
    assert.equal(await registeredVersion(), v1.version);
    syncs.push({ runId: "r0", sourceId: "src", startedAt: new Date(Date.now() - 3_600_000).toISOString(), status: "succeeded" });
    const updater = createAutoUpdater({
      candidateManifest: async (_id, digest) => manifests.get(digest) ?? null,
      catalog: async () => ({ entries: catalog, fetchedAt: null, fresh: true }),
      installed: () => service.status(),
      reconcile: () => service.reconcileAutoUpdate!(),
      rollback: (connectorId, from) => service.rollbackToPrevious!(connectorId, from),
      settledRuns: async (_id, since) => syncs.filter((run) => since === null || Date.parse(run.startedAt) >= Date.parse(since)),
      state: service.autoUpdateState!,
      update: (connectorId, expectDigest, unattended) => service.update(connectorId, { expectDigest, unattended }),
    });
    catalog = [e2];
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    assert.equal(await registeredVersion(), v2.version, "the registered manifest follows the install");
    await new Promise((resolve) => setTimeout(resolve, 5));
    syncs.push({ runId: "r1", sourceId: "src", startedAt: new Date().toISOString(), status: "failed" });
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
    assert.equal(await registeredVersion(), v1.version, "the older manifest is registered again");
    assert.equal((await service.status())[0]?.digest, e1.digest);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("run tables: settled runs per source from a time, minus refusals before launch; an active-run row is a running sync", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-runs-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const { connectorHasActiveRun, settledRunsOfConnector } = await import("../server/connector-auto-update-runtime.ts");
    const manifest = released("amazon-0.2.18");
    await registerConnector(manifest);
    const CID = String(manifest.connector_key);
    const now = new Date().toISOString();
    const db = getDb();
    for (const instance of ["cin_a", "cin_b"]) {
      db.prepare(
        `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
           source_kind, source_binding_key, created_at, updated_at) VALUES(?, 'owner', '${CID}', 'GitHub', 'account', ?, ?, ?)`
      ).run(instance, instance, now, now);
    }
    const run = (id: string, instance: string, status: string, at: string, reason: string | null = null) =>
      db.prepare(
        `INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, started_at, failure_reason)
         VALUES(?, ?, '${CID}', '{}', ?, ?, ?)`
      ).run(id, instance, status, at, reason);
    run("r1", "cin_a", "succeeded", "2026-12-01T00:00:00.000Z");
    run("r2", "cin_a", "failed", "2026-12-01T01:00:00.000Z", "connector_install_invalid");
    run("r3", "cin_a", "failed", "2026-12-01T02:00:00.000Z", "connector_reported_failed");
    run("r4", "cin_b", "cancelled", "2026-12-01T03:00:00.000Z");
    run("r5", "cin_b", "abandoned", "2026-12-01T03:30:00.000Z");
    run("r6", "cin_b", "succeeded", "2026-12-01T04:00:00.000Z");
    const all = await settledRunsOfConnector(CID, null);
    assert.deepEqual(all.map((r) => `${r.runId}:${r.sourceId}:${r.status}`), ["r1:cin_a:succeeded", "r3:cin_a:failed", "r6:cin_b:succeeded"]);
    const since = await settledRunsOfConnector(CID, "2026-12-01T02:00:00.000Z");
    assert.deepEqual(since.map((r) => r.runId), ["r3", "r6"]);
    assert.equal(await connectorHasActiveRun(CID), false);
    db.prepare(
      `INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at) VALUES('cin_a', '${CID}', 'run_live', 't', 's', ?)`
    ).run(now);
    assert.equal(await connectorHasActiveRun(CID), true);
    assert.equal(await connectorHasActiveRun("other"), false);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("released pair: restore skips the bad latest Amazon digest and restores the signed fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-restore-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const older = released("amazon-0.2.17");
    const latest = released("amazon-0.2.18");
    const id = String(older.connector_key);
    const target = (digit: string, version: string, isLatest: boolean): ConnectorCatalogEntry => ({
      connector_id: id, connector_key: id, digest: `sha256:${digit.repeat(64)}`,
      latest: isLatest, version,
    });
    const safe = target("1", String(older.version), false);
    const skipped = target("2", String(latest.version), true);
    const manifests = new Map([[safe.digest, older], [skipped.digest, latest]]);
    const attempted: string[] = [];
    const service = createConnectorInstallService({
      ...installedConnectorManifestRegistration,
      catalogLoader: async () => [skipped, safe],
      dataDir: dir,
      installArtifact: (root, selected) => {
        attempted.push(selected.digest);
        mkdirSync(join(root, "profile"), { recursive: true });
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifests.get(selected.digest)));
        writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
        writeFileSync(join(root, "provenance.json"), "{}\n");
      },
      store: createFileConnectorInstallStore(dir),
    });
    await createDbAutoUpdateStateStore().mutate(id, (state) => ({
      ...state, skipped: [{ at: "2026-12-07T00:00:00.000Z", cause: "stopped_sync", digest: skipped.digest, version: skipped.version ?? null }],
    }));
    const reported: string[] = [];
    await service.reconcileMissingInstalls!([id], (result) => {
      if (result.status === "installed") reported.push(result.digest);
    });
    assert.deepEqual(attempted, [safe.digest], "never stage the rolled-back digest");
    assert.deepEqual(reported, [safe.digest], "report the actual fallback digest");
    assert.equal((await getConnectorManifest(id))?.version, older.version);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
