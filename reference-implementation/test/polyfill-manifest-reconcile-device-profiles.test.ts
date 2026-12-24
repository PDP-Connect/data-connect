// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { __setRegisterConnectorPhaseHookForTest, getConnectorManifest, registerConnector } from "../server/auth.ts";
import { createFileConnectorInstallStore } from "../server/connector-install/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { __setLocalCollectorProfilesDirectoryForTest, __setLocalCollectorReleaseForTest } from "../server/local-collector-profiles.ts";
import { reconcilePolyfillManifests } from "../server/polyfill-manifest-reconcile.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { compileDeviceAttemptContext } from "../server/routes/ref-device-exporters.ts";
import { lineOutcomeOf } from "../operations/rs-records-ingest/index.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { installCollectionProfiles, readCollectionProfileFixture } from "./helpers/installed-collection-profiles.ts";

const KEY = "fixture-device-refresh";
const MISSING = "fixture-device-not-enrolled";
const INVALID = "aaa-fixture-invalid";
const INSTANCE = "cin_fixture_device_refresh";
const AT = "2026-08-13T00:00:00.000Z";
const LATER = "2026-08-14T00:00:00.000Z";
const TARGET = { connector_id: KEY, connector_instance_id: INSTANCE };
const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const digest = `sha256:${"a".repeat(64)}`;

function manifest(key: string, semantics: "append_only" | "mutable_state") {
  return withFixtureSourceDeclaration({
    connector_id: key,
    connector_key: key,
    display_name: key,
    manifest_uri: `https://registry.pdpp.dev/connectors/${key}`,
    protocol_version: "0.1.0",
    capabilities: { human_interaction: [] },
    streams: [{
      name: "events", primary_key: ["id"], semantics,
      schema: { type: "object", required: ["id"], properties: { id: { type: "string" }, amount: { type: "number" } } },
      selection: { fields: true, resources: true },
    }],
    version: semantics === "append_only" ? "1.0.0" : "1.0.1",
  });
}

function pin(key: string, value: Record<string, unknown>) {
  __setLocalCollectorReleaseForTest(key, { artifactDigest: digest, manifest: value });
}

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "device-profile-reconcile-"));
  __setLocalCollectorProfilesDirectoryForTest(dir);
  t.after(() => {
    for (const key of [KEY, MISSING, INVALID, "gmail"]) __setLocalCollectorReleaseForTest(key, null);
    __setRegisterConnectorPhaseHookForTest(null);
    __setLocalCollectorProfilesDirectoryForTest(null);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function payload(amount: number, at: string) {
  return { stream: "events", key: "e1", data: { id: "e1", amount }, emitted_at: at };
}

type IngestAttemptContext = NonNullable<NonNullable<Parameters<typeof ingestRecord>[2]>["attemptContext"]>;

async function attempt(record: ReturnType<typeof payload>) {
  const context = await compileDeviceAttemptContext({
    getConnectorManifest,
    getSemanticCapabilityIdentity: () => "fixture-no-semantic-index",
    isDeviceSemanticAttemptSupported: () => false,
  } as Parameters<typeof compileDeviceAttemptContext>[0], KEY, [record]);
  return context as unknown as IngestAttemptContext;
}

type ReadRecord = () => Promise<unknown>;
async function recordData(readRecord: ReadRecord) {
  const value = await readRecord();
  return typeof value === "string" ? JSON.parse(value) : value;
}

async function exerciseRefresh(t: TestContext, readRecord: ReadRecord) {
  const dir = scratch(t);
  const store = createFileConnectorInstallStore(join(dir, "installs"));
  await registerConnector(manifest(KEY, "append_only"));
  await registerConnector(manifest(INVALID, "append_only"));
  const original = payload(1, AT);
  const beforeContext = await attempt(original);
  assert.equal(beforeContext.streams?.events?.appendOnly, true);
  assert.equal(lineOutcomeOf(await ingestRecord(TARGET, original, { attemptContext: beforeContext })), "applied");
  assert.deepEqual(await recordData(readRecord), original.data);

  pin(KEY, manifest(KEY, "mutable_state"));
  pin(MISSING, manifest(MISSING, "mutable_state"));
  writeFileSync(join(dir, `${INVALID}.pin.json`), "invalid");
  const lines: string[] = [];
  const writes: string[] = [];
  __setRegisterConnectorPhaseHookForTest(async (point, context) => {
    if (point === "before-manifest-persisted") writes.push(String(context.connectorId));
  });
  const options = { installStore: store, log: (message: string) => lines.push(message) };
  await reconcilePolyfillManifests(options);
  const refreshed = await getConnectorManifest(KEY);
  assert.equal((refreshed?.streams as { semantics: string }[])[0]?.semantics, "mutable_state");
  assert.deepEqual(await recordData(readRecord), original.data, "the previous record survived the refresh");
  assert.equal(await getConnectorManifest(MISSING), null, "an unenrolled pin is never registered");
  assert.equal((await getConnectorManifest(INVALID))?.version, "1.0.0");
  assert.ok(lines.some((line) => line.includes(`skipping invalid local profile ${INVALID}`)));
  assert.deepEqual(writes, [KEY], "the invalid earlier pin and missing pin did not write");
  writes.length = 0;

  const changed = payload(2, LATER);
  const refreshedContext = await attempt(changed);
  assert.equal(refreshedContext.streams?.events?.appendOnly, false);
  assert.equal(lineOutcomeOf(await ingestRecord(TARGET, changed, { attemptContext: refreshedContext })), "applied");
  assert.deepEqual(await recordData(readRecord), changed.data);

  await reconcilePolyfillManifests(options);
  assert.deepEqual(writes, [], "equal stored manifests do not register again");
  assert.deepEqual(await getConnectorManifest(KEY), refreshed);
  assert.deepEqual(await recordData(readRecord), changed.data);
}

test("startup refreshes a stored local-only profile and preserves device records on SQLite", async (t) => {
  initDb(":memory:");
  t.after(() => closeDb());
  await exerciseRefresh(t, async () => (getDb().prepare(
    "SELECT record_json FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = ?"
  ).get(INSTANCE, "events", "e1") as { record_json: unknown } | undefined)?.record_json);
});

test("startup refreshes a stored local-only profile and preserves device records on PostgreSQL", {
  skip: POSTGRES_URL ? false : "a dedicated PostgreSQL test database is not configured",
}, async (t) => {
  initDb(":memory:");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  const clear = async () => {
    for (const table of ["record_changes", "records", "version_counter"]) {
      await postgresQuery(`DELETE FROM ${table} WHERE connector_instance_id = $1`, [INSTANCE]);
    }
    for (const key of [KEY, INVALID, MISSING]) await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [key]);
  };
  t.after(async () => {
    await clear();
    await closePostgresStorage();
    closeDb();
  });
  await clear();
  await exerciseRefresh(t, async () => (await postgresQuery(
    "SELECT record_json FROM records WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3",
    [INSTANCE, "events", "e1"]
  )).rows[0]?.record_json);
});

test("an installed connector with a local pin uses the verified local manifest in the installed pass", async (t) => {
  initDb(":memory:");
  t.after(() => closeDb());
  const dir = scratch(t);
  const installed = readCollectionProfileFixture("gmail");
  await registerConnector({ ...installed, display_name: "Before local profile" });
  const { store } = await installCollectionProfiles(join(dir, "installed"), [installed]);
  const local = { ...installed, display_name: "Local profile wins" };
  pin("gmail", local);
  const written: string[] = [];
  __setRegisterConnectorPhaseHookForTest(async (point, context) => {
    if (point === "before-manifest-persisted") written.push(String(context.connectorId));
  });
  await reconcilePolyfillManifests({ installStore: store });
  assert.equal((await getConnectorManifest("gmail"))?.display_name, local.display_name);
  assert.deepEqual(written, ["gmail"]);
});

test("a device-only refresh does not recreate a definition removed before manifest publication", async (t) => {
  initDb(":memory:");
  t.after(() => closeDb());
  const dir = scratch(t);
  const store = createFileConnectorInstallStore(join(dir, "installs"));
  await registerConnector(manifest(KEY, "append_only"));
  pin(KEY, manifest(KEY, "mutable_state"));
  __setRegisterConnectorPhaseHookForTest(async (point, context) => {
    if (point === "before-manifest-persisted" && context.connectorId === KEY) {
      getDb().prepare("DELETE FROM connectors WHERE connector_id = ?").run(KEY);
    }
  });
  const log: string[] = [];
  await reconcilePolyfillManifests({ installStore: store, log: (message) => log.push(message) });
  assert.equal(await getConnectorManifest(KEY), null);
  assert.ok(log.some((line) => line.includes("Connector manifest no longer exists")));
});
