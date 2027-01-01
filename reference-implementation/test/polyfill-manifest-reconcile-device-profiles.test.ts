// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { __setRegisterConnectorPhaseHookForTest, getConnectorManifest, registerConnector, retainedSourceIdentityChange } from "../server/auth.ts";
import { createFileConnectorInstallStore } from "../server/connector-install/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { __setLocalCollectorProfilesDirectoryForTest, __setLocalCollectorReleaseForTest } from "../server/local-collector-profiles.ts";
import { reconcilePolyfillManifests } from "../server/polyfill-manifest-reconcile.ts";
import { closePostgresStorage, initPostgresStorage, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { getConnectorDeclarationRevision, ingestRecord } from "../server/records.ts";
import { snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest } from "../server/source-declaration-legacy-collection.ts";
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
const OLD_SOURCE = `https://registry.pdpp.dev/connectors/${KEY}`;
const PUBLISHED_SOURCE = `https://registry.pdpp.dev/sources/${KEY}`;
const sourceIdOf = (value: unknown) =>
  (value as { source_declaration?: { source?: { id?: string } } } | null)?.source_declaration?.source?.id;
const digest = `sha256:${"a".repeat(64)}`;

function manifest(key: string, semantics: "append_only" | "mutable_state", extraStreams: readonly string[] = []) {
  return withFixtureSourceDeclaration({
    connector_id: key,
    connector_key: key,
    display_name: key,
    manifest_uri: `https://registry.pdpp.dev/connectors/${key}`,
    protocol_version: "0.1.0",
    capabilities: { human_interaction: [] },
    streams: ["events", ...extraStreams].map((name) => ({
      name, primary_key: ["id"], semantics,
      schema: { type: "object", required: ["id"], properties: { id: { type: "string" }, amount: { type: "number" } } },
      selection: { fields: true, resources: true },
    })),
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
    getConnectorDeclarationRevision,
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

/**
 * Stores the connector as an early version of this server did, with a source id that the server made up, and pins the
 * later profile in the shape that ships: it names a published source id and carries no declaration of its own.
 */
async function storeAsEarlyServerDid(readable: boolean) {
  const first: Record<string, unknown> = { ...manifest(KEY, "append_only", ["retired"]) };
  delete first.source_declaration;
  const older = snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(first, {
    connectorImplementationId: OLD_SOURCE,
    publisherId: "https://pdpp.dev/reference-implementation",
    sourceId: OLD_SOURCE,
  });
  // An early profile could state its listing in words that today's validation refuses to read.
  const capabilities = readable ? first.capabilities : { ...(first.capabilities as object), public_listing: { listed: true, status: "proven" } };
  const row = [JSON.stringify({ ...first, capabilities, source_declaration: older }), KEY];
  if (isPostgresStorageBackend()) await postgresQuery("UPDATE connectors SET manifest = $1::jsonb WHERE connector_id = $2", row);
  else getDb().prepare("UPDATE connectors SET manifest = ? WHERE connector_id = ?").run(...row);
  if (readable) assert.equal(sourceIdOf(await getConnectorManifest(KEY)), OLD_SOURCE);
  else await assert.rejects(getConnectorManifest(KEY), { code: "connector_invalid" });
  const later: Record<string, unknown> = { ...manifest(KEY, "mutable_state"), source: { id: PUBLISHED_SOURCE, display: { name: KEY } } };
  delete later.source_declaration;
  return later;
}

async function exerciseRefresh(t: TestContext, readRecord: ReadRecord, early: false | "readable" | "unreadable") {
  const dir = scratch(t);
  const store = createFileConnectorInstallStore(join(dir, "installs"));
  await registerConnector(manifest(KEY, "append_only"));
  await registerConnector(manifest(INVALID, "append_only"));
  const original = payload(1, AT);
  const beforeContext = await attempt(original);
  assert.equal(beforeContext.streams?.events?.appendOnly, true);
  assert.equal(lineOutcomeOf(await ingestRecord(TARGET, original, { attemptContext: beforeContext })), "applied");
  assert.deepEqual(await recordData(readRecord), original.data);
  const sourceBefore = early ? OLD_SOURCE : sourceIdOf(await getConnectorManifest(KEY));
  const later = early ? await storeAsEarlyServerDid(early === "readable") : manifest(KEY, "mutable_state");

  pin(KEY, later);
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
  assert.equal((refreshed?.streams as { semantics: string }[])[0]?.semantics, "mutable_state", lines.join("\n"));
  assert.equal(sourceIdOf(refreshed), sourceBefore, "a refresh by the server never changes the source id that grants name");
  if (early) {
    const names = (refreshed?.streams as { name: string }[]).map((stream) => stream.name);
    assert.deepEqual(names, ["events", "retired"], "a kind of record that the later profile no longer lists stays declared");
    const declared = refreshed?.source_declaration as { declaration_version?: string; publisher?: { id?: string } };
    assert.equal(declared.publisher?.id, "https://pdpp.dev/reference-implementation");
    const olderVersion = snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(
      { ...manifest(KEY, "append_only", ["retired"]), source_declaration: undefined },
      { connectorImplementationId: OLD_SOURCE, publisherId: "https://pdpp.dev/reference-implementation", sourceId: OLD_SOURCE }
    ).declaration_version;
    assert.notEqual(declared.declaration_version, olderVersion, "other content under the same source id has its own version");
    const catalog = JSON.stringify(withFixtureSourceDeclaration({ ...later, source_declaration: undefined }));
    const move = retainedSourceIdentityChange(KEY, refreshed, catalog, { verifiedSourceDeclaration: true });
    assert.equal(move?.from, OLD_SOURCE, "a verified catalog install can still replace the made-up id afterwards");
  }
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

for (const early of [false, "readable", "unreadable"] as const) {
  const label = early ? `, stored by an early server (${early} today)` : "";
  test(`startup refreshes a stored local-only profile and preserves device records on SQLite${label}`, async (t) => {
    initDb(":memory:");
    t.after(() => closeDb());
    await exerciseRefresh(t, async () => (getDb().prepare(
      "SELECT record_json FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = ?"
    ).get(INSTANCE, "events", "e1") as { record_json: unknown } | undefined)?.record_json, early);
  });

  test(`startup refreshes a stored local-only profile and preserves device records on PostgreSQL${label}`, {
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
    )).rows[0]?.record_json, early);
  });
}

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

type StreamFacts = { name: string; semantics: string };
const streamFacts = (value: Record<string, unknown> | null) =>
  ((value?.streams ?? []) as StreamFacts[]).map(({ name, semantics }) => [name, semantics]);

/** Count manifest publications of the refresh. */
function countWrites(): string[] {
  const writes: string[] = [];
  __setRegisterConnectorPhaseHookForTest(async (point, context) => {
    if (point === "before-manifest-persisted") writes.push(String(context.connectorId));
  });
  return writes;
}

for (const declared of [true, false]) {
  test(`a kind of record the new local profile no longer lists stays declared (${declared ? "with" : "without"} its own source declaration)`, async (t) => {
    initDb(":memory:");
    t.after(() => closeDb());
    scratch(t);
    const profile = (...args: Parameters<typeof manifest>) => {
      const value = manifest(...args) as Record<string, unknown>;
      if (declared) return value;
      delete value.source_declaration;
      return { ...value, source: { id: `https://fixtures.pdpp.test/sources/${KEY}` } };
    };
    await registerConnector(profile(KEY, "append_only", ["retired"]));
    pin(KEY, profile(KEY, "mutable_state", ["added"]));
    const writes = countWrites();
    const first = await reconcilePolyfillManifests({ deviceProfilesOnly: true });
    assert.equal(first.updated, 1);
    const refreshed = await getConnectorManifest(KEY);
    assert.deepEqual(streamFacts(refreshed), [["events", "mutable_state"], ["added", "mutable_state"], ["retired", "append_only"]]);
    const declaration = refreshed?.source_declaration as { streams: { name: string }[] };
    assert.deepEqual(declaration.streams.map(({ name }) => name).sort(), ["added", "events", "retired"]);
    assert.deepEqual(writes, [KEY]);

    const second = await reconcilePolyfillManifests({ deviceProfilesOnly: true });
    assert.equal(second.unchanged, 1);
    assert.deepEqual(writes, [KEY], "the kept stream does not make every start write again");
  });
}

test("a stored manifest from a later release is kept", async (t) => {
  initDb(":memory:");
  t.after(() => closeDb());
  scratch(t);
  await registerConnector({ ...manifest(KEY, "mutable_state"), version: "1.0.10" });
  pin(KEY, { ...manifest(KEY, "append_only"), version: "1.0.9" });
  const writes = countWrites();
  const lines: string[] = [];
  const summary = await reconcilePolyfillManifests({ deviceProfilesOnly: true, log: (line) => lines.push(line) });
  assert.equal(summary.skipped, 1);
  assert.deepEqual(writes, []);
  assert.equal((await getConnectorManifest(KEY))?.version, "1.0.10");
  assert.ok(lines.some((line) => line.includes(`kept ${KEY} 1.0.10`)), lines.join("\n"));
});

for (const installedVersion of ["0.9.0", "2.0.0"]) {
  test(`startup uses the pinned Claude Code message profile even with catalog version ${installedVersion} installed`, async (t) => {
    initDb(":memory:");
    t.after(() => closeDb());
    const key = "claude-code";
    const instance = "cin_fixture_claude_code_installed";
    const target = { connector_id: key, connector_instance_id: instance };
    const dir = scratch(t);
    t.after(() => __setLocalCollectorReleaseForTest(key, null));
    const profile = (semantics: "append_only" | "mutable_state", version: string) => {
      const original = manifest(key, semantics);
      return withFixtureSourceDeclaration({
        ...original,
        version,
        streams: original.streams.map(stream => ({ ...stream, name: "messages" })),
      });
    };
    await registerConnector(profile("append_only", "1.0.0"));
    const { store } = await installCollectionProfiles(join(dir, "installed"), [profile("append_only", installedVersion)]);
    const pinned = profile("mutable_state", "1.0.1");
    pin(key, pinned);
    const record = (amount: number, emitted_at: string) => ({ stream: "messages", key: "m1", data: { id: "m1", amount }, emitted_at });
    const context = (value: ReturnType<typeof record>) => compileDeviceAttemptContext({
      getConnectorDeclarationRevision,
      getConnectorManifest,
      getSemanticCapabilityIdentity: () => "fixture-no-semantic-index",
      isDeviceSemanticAttemptSupported: () => false,
    } as Parameters<typeof compileDeviceAttemptContext>[0], key, [value]);
    const first = record(1, AT);
    const oldAttempt = await context(first);
    assert.equal(oldAttempt.streams?.messages?.appendOnly, true);
    assert.equal(lineOutcomeOf(await ingestRecord(target, first, { attemptContext: oldAttempt as unknown as IngestAttemptContext })), "applied");
    const writes = countWrites();
    const logs: string[] = [];
    const options = { installStore: store, log: (line: string) => logs.push(line) };
    await reconcilePolyfillManifests(options);
    const stored = await getConnectorManifest(key);
    assert.equal(stored?.version, pinned.version, logs.join("\n"));
    assert.deepEqual(streamFacts(stored), [["messages", "mutable_state"]]);
    assert.deepEqual(writes, [key]);
    const second = record(2, LATER);
    const newAttempt = await context(second);
    assert.equal(newAttempt.streams?.messages?.appendOnly, false);
    assert.equal(lineOutcomeOf(await ingestRecord(target, second, { attemptContext: newAttempt as unknown as IngestAttemptContext })), "applied");
    const read = () => (getDb().prepare(
      "SELECT record_json FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = ?"
    ).get(instance, "messages", "m1") as { record_json: unknown } | undefined)?.record_json;
    assert.deepEqual(await recordData(async () => read()), second.data);
    await reconcilePolyfillManifests(options);
    assert.deepEqual(writes, [key], "the second start does not register again");
    assert.deepEqual(await getConnectorManifest(key), stored);
    assert.deepEqual(await recordData(async () => read()), second.data);
  });
}
