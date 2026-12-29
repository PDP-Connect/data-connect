// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What a sync that could not read everything may change. A real connector process, the runtime, the HTTP save and the
// store take part. The file runs on the dedicated PostgreSQL when one is configured, else on SQLite.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeDb, getDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { storedCopyStays } from "../server/record-erasure.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import {
  createPostgresConnectorDetailGapStore,
  createSqliteConnectorDetailGapStore,
} from "../server/stores/connector-detail-gap-store.ts";
import { systemScope } from "../server/person-scope.ts";
import { applyApprovedDeletions } from "../server/requested-deletions.ts";
import { admitOwnerRunConnection } from "../server/stores/connector-instance-store.ts";
import {
  closeServer,
  DEFAULT_TEST_OWNER_SUBJECT_ID,
  fetchJson,
  issueOwnerToken,
  MINIMAL_MANIFEST,
  runTestConnector,
  startTestServer,
  withTestSourceDeclaration,
} from "./collection-profile.fixture.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_SCOPE = systemScope("test");

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const TIME = "2026-06-01T00:00:00Z";
const ITEMS = MINIMAL_MANIFEST.streams[0] as unknown as Record<string, unknown> & {
  schema: { properties: object } };
const MANIFEST = {
  ...MINIMAL_MANIFEST,
  streams: [
    ITEMS,
    {
      ...ITEMS,
      consent_time_field: "at",
      name: "pages",
      schema: {
        ...ITEMS.schema,
        properties: {
          ...ITEMS.schema.properties,
          at: { format: "date-time", type: "string" },
          description: { type: ["string", "null"] },
          file: { type: ["string", "null"] },
          folder: { type: "string" },
          title: { type: ["string", "null"] },
        },
      },
      selection: { fields: true, resource_field: "folder", resources: true },
      semantics: "mutable_state",
    },
  ],
} as unknown as typeof MINIMAL_MANIFEST & { version: string };

type Message = Record<string, unknown> | string;
/** A message with one value that this process should not hold: the connector writes `value` in its own code. */
const withValue = (message: Record<string, unknown>, value: string) =>
  `'${JSON.stringify(message).replace('"VALUE"', `' + ${value} + '`)}'`;
const page = (id: string, value: unknown = "x", extra: object = {}) => ({
  data: { at: TIME, id, value },
  emitted_at: TIME,
  key: id,
  stream: "pages",
  type: "RECORD",
  ...extra,
});
const incomplete = (id: string) => page(id, "part", { only_if_absent: true });
const gone = (id: string, replaced_by?: unknown) => ({
  data: { id },
  emitted_at: TIME,
  key: id,
  op: "delete",
  ...(replaced_by === undefined ? {} : { replaced_by }),
  stream: "pages",
  type: "RECORD",
});
const INEXACT_NUMBER = withValue(page("new", "VALUE"), "'1234567890123456789'");

let dir = "";
let instanceId = "";
let ownerToken = "";
let server: Awaited<ReturnType<typeof startTestServer>>;

async function rows<Row>(sql: string): Promise<Row[]> {
  return POSTGRES_URL ? ((await postgresQuery(sql)).rows as Row[]) : (getDb().prepare(sql).all() as Row[]);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pdpp-partial-read-"));
  if (POSTGRES_URL) {
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  }
  server = await startTestServer({
    asPort: 0,
    ...(POSTGRES_URL ? { databaseUrl: POSTGRES_URL } : {}),
    dbPath: ":memory:",
    quiet: true,
    rsPort: 0,
    storageBackend: POSTGRES_URL ? "postgres" : "sqlite",
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const registered = await fetchJson(`${asUrl}/connectors`, {
    body: JSON.stringify(withTestSourceDeclaration(MANIFEST)),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.ok([200, 201].includes(registered.status), JSON.stringify(registered.body));
  const connection = await admitOwnerRunConnection({
    connectorId: MANIFEST.connector_id,
    connectorInstanceStore: createRequestConnectorInstanceStore(),
    ownerSubjectId: DEFAULT_TEST_OWNER_SUBJECT_ID,
  });
  instanceId = connection.connectorInstanceId;
  ownerToken = await issueOwnerToken(asUrl, DEFAULT_TEST_OWNER_SUBJECT_ID);
});

after(async () => {
  await closeServer(server);
  if (POSTGRES_URL) {
    await closePostgresStorage();
  } else {
    closeDb();
  }
  rmSync(dir, { force: true, recursive: true });
});

/** Runs a connector that sends `messages`, and returns the START it was given. */
async function sync(messages: readonly Message[], options: { scope?: object; version?: string } = {}) {
  const connectorPath = join(dir, "connector.mjs");
  const startPath = join(dir, "start.json");
  const lines = messages.map((message) => (typeof message === "string" ? message : JSON.stringify(JSON.stringify(message))));
  const records = messages.filter((message) => typeof message === "string" || message.type === "RECORD").length;
  writeFileSync(
    connectorPath,
    `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).once("line", async (start) => {
  writeFileSync(${JSON.stringify(startPath)}, start);
  const gap = JSON.parse(start).detail_gaps?.[0] ?? {};
  const send = (line) => new Promise((done) => process.stdout.write(line.replace("GAP_ID", gap.gap_id).replace("LEASE_ID", gap.lease_id) + "\\n", done));
  for (const line of [${lines.join(",")}]) await send(line);
  await send(${JSON.stringify(JSON.stringify({ records_emitted: records, status: "succeeded", type: "DONE" }))});
  process.exit(0);
});`
  );
  const result = await runTestConnector({
    connectorId: MANIFEST.connector_id,
    connectorInstanceId: instanceId,
    connectorPath,
    manifest: { ...MANIFEST, ...(options.version ? { version: options.version } : {}) },
    ownerToken,
    persistState: true,
    state: await savedState(),
    rsUrl: `http://localhost:${server.rsPort}`,
    ...(options.scope ? { scope: { streams: [{ name: "pages", ...options.scope }] } } : {}),
  } as never);
  assert.equal(result.status, "succeeded");
  // What the source asked to delete goes after the sync, once its end has decided about it.
  await applyApprovedDeletions(TEST_SCOPE);
  return JSON.parse(readFileSync(startPath, "utf8"));
}

/** The saved position, which a controller reads before it starts a sync. */
async function savedState(): Promise<Record<string, unknown>> {
  const saved = await rows<{ state_json: unknown; stream: string }>("SELECT stream, state_json FROM connector_state");
  return Object.fromEntries(
    saved.map(({ state_json, stream }) => [stream, typeof state_json === "string" ? JSON.parse(state_json) : state_json])
  );
}

async function stored(): Promise<Record<string, unknown>> {
  const live = await rows<{ record_json: unknown; record_key: string }>(
    `SELECT record_key, record_json FROM records WHERE stream = 'pages' AND deleted = ${POSTGRES_URL ? "FALSE" : "0"} ORDER BY 1`
  );
  return Object.fromEntries(
    live.map(({ record_json, record_key }) => [
      record_key,
      (typeof record_json === "string" ? JSON.parse(record_json) : (record_json as { value: unknown })).value,
    ])
  );
}

/** Each case starts with one whole record, `old`. */
const cases: readonly { name: string; send: Message[]; since?: string; want: Record<string, unknown> }[] = [
  { name: "an old copy goes when its replacement is stored", send: [page("new"), gone("old", ["new"])], want: { new: "x" } },
  { name: "it stays when the new one holds an inexact number", send: [INEXACT_NUMBER, gone("old", ["new"])], want: { old: "x" } },
  {
    name: "it stays when the new one is refused for its key",
    send: [page("new", "x", { data: { at: TIME, id: "other", value: "x" } }), gone("old", ["new"])],
    want: { old: "x" },
  },
  {
    name: "it stays when the new one is from before the start date",
    send: [page("new", "x", { data: { at: "2020-01-01T00:00:00Z", id: "new", value: "x" } }), gone("old", ["new"])],
    since: "2025-01-01T00:00:00Z",
    want: { old: "x" },
  },
  { name: "it stays when one of two replacements is missing", send: [page("new"), gone("old", ["new", "n2"])], want: { new: "x", old: "x" } },
  { name: "an empty list proves nothing", send: [gone("old", [])], want: { old: "x" } },
  { name: "a list that names the record itself proves nothing", send: [page("new"), gone("old", ["new", "old"])], want: { new: "x", old: "x" } },
  { name: "a delete without the field works as before", send: [INEXACT_NUMBER, gone("old")], want: {} },
  { name: "an incomplete copy leaves the whole one", send: [incomplete("old")], want: { old: "x" } },
  { name: "without the field it replaces it, as before", send: [page("old", "part")], want: { old: "part" } },
  { name: "an incomplete copy is stored where nothing is, and a whole one replaces it", send: [incomplete("n2"), page("n2", "whole")], want: { n2: "whole", old: "x" } },
  { name: "a record that is deleted and sent again in one sync stays, and an incomplete copy leaves the whole one", send: [gone("old"), incomplete("old")], want: { old: "x" } },
  {
    name: "a chain never ends with nothing",
    send: [INEXACT_NUMBER, gone("old", ["new"]), page("n2"), gone("new", ["n2"])],
    want: { n2: "x", old: "x" },
  },
  { name: "of two deletes that name each other one stays", send: [page("new"), gone("old", ["new"]), gone("new", ["old"])], want: { new: "x" } },
  { name: "two records can swap their keys", send: [page("new", "b"), page("old", "b"), page("new", "a")], want: { new: "a", old: "b" } },
];

for (const { name, send, since, want } of cases) {
  test(name, async () => {
    await sync([gone("new"), gone("n2"), gone("other"), page("old")]);
    assert.deepEqual(await stored(), { old: "x" });
    await sync(send, since ? { scope: { time_range: { since } } } : {});
    assert.deepEqual(await stored(), want);
  });
}

/** A photo that an export brought with or without its details (`title`, `description`) and its `file`. */
const photo = (value: string, has: object, extra: object = {}) =>
  page("photo", value, { data: { at: TIME, description: null, file: null, id: "photo", title: null, value, ...has }, ...extra });
const DETAILS = ["title", "description"];
const lacking = (...missing_fields: unknown[]) => ({ missing_fields, only_if_absent: true });
const FILE = { file: "f" };

const twoKinds: readonly { name: string; next: Message; storedHas: object; want: "new" | "stored" }[] = [
  { name: "a description stays when the next export has none", next: photo("new", FILE, lacking(...DETAILS)), storedHas: { ...FILE, description: "d" }, want: "stored" },
  { name: "details without a description stay too, also when only the new copy has the file", next: photo("new", FILE, lacking(...DETAILS)), storedHas: { title: "t" }, want: "stored" },
  { name: "a new copy brings the file that was missing", next: photo("new", FILE, lacking(...DETAILS)), storedHas: {}, want: "new" },
  { name: "a new copy brings the details that were missing", next: photo("new", { title: "t" }, lacking("file")), storedHas: {}, want: "new" },
  { name: "a file stays when the next export has neither", next: photo("new", {}, lacking(...DETAILS, "file")), storedHas: FILE, want: "stored" },
  { name: "with no details in either, the new copy is taken", next: photo("new", FILE, lacking(...DETAILS)), storedHas: FILE, want: "new" },
  { name: "an empty text is a value", next: photo("new", FILE, lacking(...DETAILS)), storedHas: { title: "" }, want: "stored" },
  { name: "an empty list opens no way", next: photo("new", FILE, lacking()), storedHas: {}, want: "stored" },
  { name: "a list with an unknown field opens no way", next: photo("new", FILE, lacking("title", "heading")), storedHas: {}, want: "stored" },
  { name: "a list with something else than a name opens no way", next: photo("new", FILE, lacking("title", 1)), storedHas: {}, want: "stored" },
  { name: "a text instead of a list opens no way", next: photo("new", FILE, { missing_fields: "title", only_if_absent: true }), storedHas: {}, want: "stored" },
  { name: "a list that names a field the new copy has opens no way", next: photo("new", FILE, lacking("title", "file")), storedHas: {}, want: "stored" },
  { name: "a copy that is not marked incomplete replaces, as before", next: photo("new", {}, { missing_fields: DETAILS }), storedHas: { title: "t" }, want: "new" },
];

for (const { name, next, storedHas, want } of twoKinds) {
  test(`two exports with the same photo: ${name}`, async () => {
    await sync([gone("new"), gone("n2"), gone("other"), gone("old"), photo("stored", storedHas)]);
    assert.deepEqual(await stored(), { photo: "stored" });
    await sync([next]);
    assert.deepEqual(await stored(), { photo: want });
  });
}

test("only a field that is absent or null counts as lacking, at the top level", () => {
  const stays = (stored: unknown, missing_fields: unknown = ["title"], data: object = {}) =>
    storedCopyStays({ data, missing_fields }, stored, { file: {}, title: {} });
  for (const value of ["", 0, false, [], {}]) {
    assert.equal(stays({ title: value }), true, JSON.stringify(value));
  }
  assert.equal(stays({ title: null }), false);
  assert.equal(stays({ more: { title: "t" } }), false);
  assert.equal(stays({ file: "f" }, ["title", "file"]), true);
  assert.equal(stays({}, ["title"], { title: "t" }), true);
  assert.equal(stays({}, ["toString"]), true);
  for (const unreadable of [null, "text", ["title"]]) {
    assert.equal(stays(unreadable), true, JSON.stringify(unreadable));
  }
});

test("a photo that the source deleted can come back incomplete", async () => {
  await sync([gone("new"), gone("n2"), gone("other"), gone("old"), photo("stored", { title: "t" }), gone("photo")]);
  await sync([photo("new", FILE, lacking(...DETAILS)), gone("other")]);
  assert.deepEqual(await stored(), { photo: "new" });
  await sync([gone("photo")]);
});

test("the older copy of something the person deleted goes too, and the new one stays away", async () => {
  await sync([gone("n2"), page("old"), page("new")]);
  await rows(
    `UPDATE records SET deleted = ${POSTGRES_URL ? "TRUE" : "1"}, erased_kept_fields = '[]' WHERE stream = 'pages' AND record_key = 'new' RETURNING 1`
  );
  await sync([incomplete("new"), page("new", "x", lacking("title")), page("new"), gone("old", ["new"])]);
  assert.deepEqual(await stored(), {});
});

test("a record that is kept writes no version and no change", async () => {
  const target = { connector_id: MANIFEST.connector_id, connector_instance_id: instanceId };
  await ingestRecord(target, page("kept") as never);
  const count = async () => Number((await rows<{ n: unknown }>("SELECT COUNT(*) AS n FROM record_changes"))[0]?.n);
  const before = await count();
  assert.deepEqual(await ingestRecord(target, incomplete("kept") as never), { accepted: true, changed: false });
  assert.deepEqual(await ingestRecord(target, gone("kept", ["missing"]) as never), { accepted: true, changed: false });
  assert.equal(await count(), before);
});

test("a sync of one folder accepts a delete that does not say its folder", async () => {
  const chosen = { scope: { resources: ["inbox"] } };
  const inFolder = (id: string, folder: string) => page(id, "x", { data: { at: TIME, folder, id, value: "x" } });
  await sync([gone("kept"), gone("old"), inFolder("mine", "inbox"), inFolder("other", "archive")]);
  await sync([gone("mine"), gone("never_stored")], chosen);
  assert.deepEqual(await stored(), { other: "x" });
  await assert.rejects(sync([inFolder("other", "archive")], chosen), /outside declared resources/);
  const elsewhere = { ...gone("other"), data: { folder: "archive", id: "other" } };
  await assert.rejects(sync([elsewhere], chosen), /outside declared resources/);
  assert.deepEqual(await stored(), { other: "x" });
});

const unreadable = (extra: object = {}) => ({
  detail_locator: { kind: "page" },
  reason: "connector_transform_failed",
  record_key: "hard",
  retryable: true,
  status: "pending",
  stream: "pages",
  type: "DETAIL_GAP",
  ...extra,
});
const coverage = { considered: 1, covered: 0, gap_keys: ["hard"], hydrated_keys: [], reference_only: true, required_keys: ["hard"], state_stream: "pages", stream: "pages", type: "DETAIL_COVERAGE" };
const position = (cursor: unknown) => ({ cursor, stream: "pages", type: "STATE" });
const again = () => unreadable({ gap_id: "GAP_ID", lease_id: "LEASE_ID" });

test("an entry this connector cannot read waits alone, and each new version tries it once", async () => {
  const setAside = async () =>
    (await rows<{ reason: string; status: string }>("SELECT status, reason FROM connector_detail_gaps WHERE record_key = 'hard'"))[0];
  const start = await sync([unreadable(), coverage, position({ after: 1 })], { version: "1.0.0" });
  assert.ok(start.protocol_capabilities.includes("CONDITIONAL_RECORDS"));
  assert.ok(start.detail_gap_reasons.includes("connector_transform_failed"));
  assert.ok(start.detail_gap_reasons.includes("source_unrepresentable"));

  for (let tries = 0; tries < 8; tries += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: one sync after the other.
    assert.equal((await setAside())?.status, "pending", `before try ${tries + 1}`);
    // biome-ignore lint/performance/noAwaitInLoops: one sync after the other.
    const next = await sync([again(), coverage, position({ after: 2 + tries })], { version: "1.0.0" });
    assert.deepEqual(next.state.pages, { after: 1 + tries }, "the position moves past the entry");
  }
  assert.deepEqual({ ...(await setAside()) }, { reason: "quarantined", status: "terminal" });

  // A source that lists everything meets the entry again. It stays set aside, and the position still moves.
  await sync([unreadable(), coverage, position({ after: "met again" })], { version: "1.0.0" });
  assert.deepEqual({ ...(await setAside()) }, { reason: "quarantined", status: "terminal" });
  const same = await sync([], { version: "1.0.0" });
  assert.deepEqual([same.detail_gaps, same.state.pages], [[], { after: "met again" }]);

  const updated = await sync([again(), coverage, position({ after: "updated" })], { version: "1.1.0" });
  assert.equal(updated.detail_gaps.length, 1);
  assert.deepEqual({ ...(await setAside()) }, { reason: "quarantined", status: "terminal" });
  assert.deepEqual((await sync([], { version: "1.1.0" })).detail_gaps, []);

  const readable = await sync(
    [page("hard"), { gap_id: "GAP_ID", lease_id: "LEASE_ID", reference_only: true, stream: "pages", type: "DETAIL_GAP_RECOVERED" }],
    { version: "1.2.0" }
  );
  assert.equal(readable.detail_gaps.length, 1);
  assert.equal((await setAside())?.status, "recovered");
  assert.equal((await stored()).hard, "x");
});

test("a new version opens at most 100 set-aside entries a sync, and none that it set aside itself", async () => {
  const store = POSTGRES_URL ? createPostgresConnectorDetailGapStore() : createSqliteConnectorDetailGapStore();
  const [connectorId, connectorInstanceId] = ["many-set-aside", "cin_many_set_aside"];
  for (let index = 0; index < 102; index += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: the rows get different times.
    const gap = await store.upsertPendingGap({
      connectorId,
      connectorInstanceId,
      detailLocator: { kind: "page" },
      reason: "connector_transform_failed",
      recordKey: `hard-${index}`,
      stream: "pages",
    });
    assert.ok(gap);
    // biome-ignore lint/performance/noAwaitInLoops: the rows get different times.
    await store.markGapStatus(gap.gap_id, "terminal", {
      // The first one was set aside before versions were written down, the second one by the new version.
      lastError: { reason: "connector_transform_failed", ...(index > 0 && { connector_version: index === 1 ? "2.0.0" : "1.0.0" }) },
      reason: "quarantined",
    });
  }
  const reopen = () => store.reopenSetAsideGapsForConnectorVersion(connectorId, connectorInstanceId, "2.0.0");
  assert.deepEqual(await reopen(), { matched: 100, requeued: 100 });
  assert.deepEqual(await reopen(), { matched: 1, requeued: 1 });
  assert.deepEqual(await reopen(), { matched: 0, requeued: 0 });
  const opened = await rows<{ attempt_count: number; n: number; reason: string }>(
    "SELECT attempt_count, reason, CAST(count(*) AS INTEGER) AS n FROM connector_detail_gaps WHERE connector_id = 'many-set-aside' AND status = 'pending' GROUP BY attempt_count, reason"
  );
  assert.deepEqual(opened.map((row) => ({ ...row })), [{ attempt_count: 7, n: 101, reason: "connector_transform_failed" }]);
});

test("an incomplete copy does not close the notice that the whole one cannot be stored", async () => {
  await sync([gone("new"), INEXACT_NUMBER]);
  const status = async () =>
    (await rows<{ status: string }>("SELECT status FROM connector_detail_gaps WHERE record_key = 'new' ORDER BY created_at DESC"))[0]?.status;
  assert.equal(await status(), "pending");
  await sync([incomplete("new")]);
  assert.equal(await status(), "pending");
  await sync([page("new")]);
  assert.equal(await status(), "recovered");
});

test("an old page cannot approve a deletion by time, and a changed question needs a new answer", async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `held-${i}`);
  await sync(ids.map((id) => page(id)));
  await sync(ids.map((id) => gone(id)));
  const url = `http://localhost:${server.asPort}/_ref`;
  const notice = async () => {
    const response = await fetchJson<{ data: { requested_deletions?: { decided_at: string; decision_id: string } }[] }>(
      `${url}/connectors?limit=20`
    );
    assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 300));
    const question = response.body.data.find((row) => row.requested_deletions)?.requested_deletions;
    assert.ok(question?.decided_at);
    return question;
  };
  const answer = (body: object) => fetchJson(`${url}/connections/${instanceId}/requested-deletions`, {
    body: JSON.stringify({ answer: "remove", ...body }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const first = await notice();
  const old = await answer({ shown_until: first.decided_at });
  assert.equal(old.status, 409, JSON.stringify(old.body));
  await sync([page("held-0")]);
  const stale = await answer({ decision_id: first.decision_id });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.match(JSON.stringify(stale.body), /Reload/i);
  assert.equal((await stored())["held-1"], "x");
  const fresh = await answer({ decision_id: (await notice()).decision_id });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.equal(fresh.body.record_count, 19);
  await applyApprovedDeletions(TEST_SCOPE);
  assert.equal((await stored())["held-0"], "x");
  assert.equal((await stored())["held-1"], undefined);
});
