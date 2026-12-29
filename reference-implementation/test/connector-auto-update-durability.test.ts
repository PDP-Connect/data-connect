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
import { UPDATE_RULE } from "../server/connector-install/update-classifier.ts";
import { AutoUpdateStateUnreadableError, createDbAutoUpdateStateStore } from "../server/connector-install/auto-update-state.ts";
import {
  type ConnectorCatalogEntry,
  type RegisterInstalledManifest,
  createConnectorInstallService,
  createFileConnectorInstallStore,
} from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import { writeSqliteRunHistoryForSpineEvent } from "../server/stores/run-history-writer.ts";
import { assertStoredAutoUpdateTimes, assertUnreadableDecisionKeepsSkip, readAutoUpdateRoute } from "./helpers/auto-update-route.ts";
import { launchFailureEvents, succeededRunEvents } from "./helpers/refused-launch-runs.ts";

type Manifest = Parameters<RegisterInstalledManifest>[0];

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
    assert.equal(await store.compareAndWrite("github", 0, { skipped: [{ at: "2026-12-01T00:00:00.000Z", digest: `sha256:${"a".repeat(64)}`, version: "1" }] }), true);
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
    assert.equal((await reopened.connector("github")).skipped?.[0]?.digest, `sha256:${"a".repeat(64)}`);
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

test("SQLite: holds and blocks with unreadable dates stay visible and can be cleared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-strict-time-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createDbAutoUpdateStateStore();
    const good = "2026-12-05T09:00:00.000Z";
    const bad = "2026-02-30T09:00:00Z";
    const held = { at: good, digest: `sha256:${"a".repeat(64)}`, kinds: [], reason: "sign_in" as const, rule: UPDATE_RULE, version: "1.3.0" };
    const blocked = { at: good, reason: "interrupted update" };
    const validId = "strict_times";
    const heldId = `${validId}_held`;
    const blockedId = `${validId}_blocked`;
    const wallId = `${validId}_wall`;
    assert.equal(await store.compareAndWrite(validId, 0, { held, blocked }), true);
    assert.equal(await store.compareAndWrite(heldId, 0, { held: { ...held, at: bad } }), true);
    assert.equal(await store.compareAndWrite(blockedId, 0, { blocked: { ...blocked, at: bad } }), true);
    assert.equal(await store.compareAndWrite(wallId, 0, { held: { ...held, at: "2026-12-05T09:00:00" } }), true);
    const reopened = createDbAutoUpdateStateStore();
    assert.deepEqual(await reopened.connector(validId), { held, blocked });
    const states = await reopened.all();
    assert.deepEqual(states[validId], { held, blocked });
    assert.deepEqual(states[heldId], { held: { ...held, at: null } });
    assert.deepEqual(states[blockedId], { blocked: { ...blocked, at: null } });
    assert.deepEqual(states[wallId], { held: { ...held, at: null } });
    const projection = await readAutoUpdateRoute(reopened);
    assert.equal(projection[validId]?.held?.at, good);
    assert.equal(projection[heldId]?.held?.at, null);
    assert.equal(projection[heldId]?.held?.digest, held.digest);
    assert.equal(projection[wallId]?.held?.at, null);
    assert.equal(projection[blockedId]?.blocked?.at, null);
    await reopened.mutate(heldId, () => undefined);
    await reopened.mutate(blockedId, () => undefined);
    assert.equal((await reopened.all())[heldId], undefined);
    assert.equal((await reopened.all())[blockedId], undefined);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("SQLite: automatic-update display and decision times read as strict instants", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-decision-times-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    await assertStoredAutoUpdateTimes(createDbAutoUpdateStateStore(), "decision_times_sqlite");
    await assertUnreadableDecisionKeepsSkip(createDbAutoUpdateStateStore(), "sqlite_unreadable_skip");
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
    const pending = await service.autoUpdateState!.read(id);
    const first = pending.state.phase;
    assert.ok(first);
    assert.equal(await service.autoUpdateState!.compareAndWrite(id, pending.version, {
      ...pending.state, phase: { ...first, updatedAt: "2026-02-30T09:00:00Z" },
    }), true);
    syncs.push({ runId: "r1", sourceId: "src", startedAt: first.since, status: "failed" });
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["rolled-back"]);
    assert.equal(await registeredVersion(), v1.version, "the older manifest is registered again");
    assert.equal((await service.status())[0]?.digest, e1.digest);
    assert.equal((await service.autoUpdateState!.connector(id)).phase?.updatedAt, null, "rollback does not invent the update date");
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
    const latest = await settledRunsOfConnector(CID, null);
    assert.deepEqual(latest.map((r) => `${r.runId}:${r.sourceId}:${r.status}`), ["r3:cin_a:failed", "r6:cin_b:succeeded"]);
    // The upper bound is exclusive and the invalid launch cannot become the latest earlier run.
    const before = await settledRunsOfConnector(CID, null, { before: "2026-12-01T02:00:00.000Z" });
    assert.deepEqual(before.map((r) => r.runId), ["r1"]);
    const since = await settledRunsOfConnector(CID, "2026-12-01T00:00:00.000Z");
    assert.deepEqual(since.map((r) => r.runId), ["r1", "r6"]);
    const atBoundary = await settledRunsOfConnector(CID, "2026-12-01T02:00:00.000Z");
    assert.deepEqual(atBoundary.map((r) => r.runId), ["r3", "r6"]);
    const successes = await settledRunsOfConnector(CID, "2026-12-01T02:00:00.000Z", { latestSuccess: true });
    assert.deepEqual(successes.map((r) => r.runId), ["r6"]);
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

test("post-swap installed-digest refusals count as failed first runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-install-refusal-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const { settledRunsOfConnector } = await import("../server/connector-auto-update-runtime.ts");
    const manifest = released("amazon-0.2.18");
    await registerConnector(manifest);
    const id = String(manifest.connector_key);
    const now = "2026-12-01T00:00:00.000Z";
    const db = getDb();
    for (const [inst, reason] of [["cin_invalid", "connector_install_invalid"], ["cin_absent", "connector_not_installed"]] as const) {
      db.prepare(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
        source_kind, source_binding_key, created_at, updated_at) VALUES(?, 'owner', ?, 'Amazon', 'account', ?, ?, ?)`)
        .run(inst, id, inst, now, now);
      db.prepare(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status,
        started_at, terminal_reason) VALUES(?, ?, ?, '{}', 'failed', ?, ?)`).run(inst, inst, id, now, reason);
    }
    assert.deepEqual(await settledRunsOfConnector(id, null), []);
    const post = await settledRunsOfConnector(id, now);
    assert.deepEqual(post.map(({ sourceId, status }) => [sourceId, status]), [
      ["cin_invalid", "failed"], ["cin_absent", "failed"],
    ]);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("SQLite: a run the controller refused before launch is stored as that and is not first-run evidence; a launch that failed is", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-refused-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const { settledRunsOfConnector } = await import("../server/connector-auto-update-runtime.ts");
    const manifest = released("amazon-0.2.18");
    await registerConnector(manifest);
    const id = String(manifest.connector_key);
    const now = "2026-12-08T00:00:00.000Z";
    const db = getDb();
    for (const inst of ["cin_refused", "cin_failed", "cin_changed"]) {
      db.prepare(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
        source_kind, source_binding_key, created_at, updated_at) VALUES(?, 'owner', ?, 'Amazon', 'account', ?, ?, ?)`)
        .run(inst, id, inst, now, now);
    }
    const events = [
      ...succeededRunEvents({ at: "2026-12-07T23:00:00.000Z", connectorId: id, instanceId: "cin_changed", runId: "run_before_change" }),
      ...launchFailureEvents({ at: "2026-12-08T01:15:00.000Z", connectorId: id, instanceId: "cin_changed", refused: "implementation-changed", runId: "run_changed" }),
      ...succeededRunEvents({ at: "2026-12-08T04:00:00.000Z", connectorId: id, instanceId: "cin_changed", runId: "run_after_change" }),
      ...launchFailureEvents({ at: "2026-12-08T01:00:00.000Z", connectorId: id, instanceId: "cin_refused", refused: true, runId: "run_refused" }),
      ...launchFailureEvents({ at: "2026-12-08T01:30:00.000Z", connectorId: id, instanceId: "cin_failed", refused: false, runId: "run_launch_failed" }),
      ...succeededRunEvents({ at: "2026-12-08T03:00:00.000Z", connectorId: id, instanceId: "cin_refused", runId: "run_good_after_refusal" }),
      ...succeededRunEvents({ at: "2026-12-08T03:00:00.000Z", connectorId: id, instanceId: "cin_failed", runId: "run_good_after_failure" }),
    ];
    for (const event of events) writeSqliteRunHistoryForSpineEvent(systemScope("test run-history write"), event);
    const stored = db.prepare("SELECT run_id, status, terminal_reason FROM run_history WHERE run_id IN ('run_refused', 'run_launch_failed', 'run_changed') ORDER BY run_id").all() as { run_id: string; status: string; terminal_reason: string | null }[];
    assert.deepEqual(stored.map((r) => [r.run_id, r.status, r.terminal_reason]), [["run_changed", "failed", "implementation_changed_before_launch"], ["run_launch_failed", "failed", "launch_failed"], ["run_refused", "failed", "refused_before_launch"]]);
    const beforeSwap = await settledRunsOfConnector(id, null, { before: "2026-12-08T01:20:00.000Z" });
    assert.equal(beforeSwap.find(({ sourceId }) => sourceId === "cin_changed")?.runId, "run_before_change");
    const assertFirstRuns = async () => {
      const first = await settledRunsOfConnector(id, now);
      assert.deepEqual(
        first.map(({ runId, sourceId, status }) => [sourceId, runId, status]).sort(),
        [["cin_changed", "run_after_change", "succeeded"], ["cin_failed", "run_launch_failed", "failed"], ["cin_refused", "run_good_after_refusal", "succeeded"]],
        "only the exact refusal is skipped; the failed launch is still the first run"
      );
    };
    await assertFirstRuns();
    db.prepare("UPDATE run_history SET error = ? WHERE run_id = ?")
      .run("Cleanup failed after refused_before_launch was checked", "run_launch_failed");
    await assertFirstRuns();
    db.prepare("UPDATE run_history SET error = NULL, failure_reason = ? WHERE run_id = ?")
      .run("cleanup_after_refused_before_launch_failed", "run_launch_failed");
    await assertFirstRuns();
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
