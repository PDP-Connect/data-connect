// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Cross-operation membership parity oracle: `rs.explore.timeline` vs
 * `rs.records.list`.
 *
 * `rs.explore.timeline` (`GET /_ref/explore/records`, owner-session gated,
 * cross-stream) and `rs.records.list` (`GET /v1/streams/:stream/records`,
 * grant/owner-token gated, single-stream) differ in scope and auth model by
 * design (see the RI-extension boundary documented in
 * `openspec/changes/document-explore-ri-extension-boundary`). A literal
 * byte-for-byte parity test is therefore not the right oracle. What both
 * operations MUST share is spec-core's per-record visibility rule: for a
 * fixed owner/backend fixture, the SET of records returned by exhaustively
 * paging the Explore timeline scoped to one `(connection, stream)` MUST equal
 * the set returned by exhaustively paging `rs.records.list` for that same
 * stream under an owner self-export token on the same connection.
 *
 * This is a MEMBERSHIP oracle only:
 *   - Ordering parity is explicitly NOT asserted (the two operations answer
 *     different chronology questions by design — semantic-time merge vs.
 *     single-stream cursor-field order).
 *   - Tombstone parity is explicitly NOT asserted (Explore's timeline is a
 *     forward point-in-time feed, not a `changes_since`-shaped incremental
 *     sync surface).
 *
 * Both routes are driven over real HTTP against a single running reference
 * server (mirrors `trusted-owner-agent-rest-boundary.test.ts`'s owner-bearer
 * harness and `owner-auth.test.ts`'s owner-session cookie login) so the
 * comparison exercises the real auth boundaries rather than bypassing them.
 * The owner-token fixture here establishes a legitimate comparison without
 * changing production auth: it registers a real connector manifest, ingests
 * records through the real owner-bearer ingest route, and reads through both
 * real routes under their real (different) auth gates.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

import { initiateOwnerDeviceAuthorization } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { relationKeyIndexName } from "../server/relation-key-index-declarations.ts";
import { createSqliteRelationKeyIndexSql } from "../server/sqlite-relation-key-indexes.ts";
import { RECORD_LIST_DEADLINE } from "../server/record-query-helpers.ts";
import { queryRecords, queryRecordsAcrossBindings } from "../server/records.ts";
import { startServer } from "../server/index.ts";
import { forgetPostgresReadIndexValidity, isPostgresReadIndexValid, PLACEMENT_TIME_INDEX_NAME, postgresQuery, runPostgresRunHistoryIndexMaintenance } from "../server/postgres-storage.ts";
import { CONSOLE_OWNER_CLIENT_ID } from "../server/reference-local-defaults.ts";
import { __setFirstCopyClockForTest } from "../server/storage-utils.ts";
import type { RecordPlacement } from "../vendor/display/src/record/record-placement.ts";
import type { ExploreTimelineRecord } from "../vendor/operator-ui/src/lib/ref-client.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_PASSWORD = "explore-vs-records-list-parity-owner-password";
const TEST_DCR_INITIAL_ACCESS_TOKEN = "pdpp-reference-test-initial-access-token";
const RECORD_COUNT = 9;
const PAGE_LIMIT = 3;

interface CloseableHttpServer {
  close: (callback: () => void) => unknown;
  closeAllConnections?: () => void;
}

interface TestServer {
  abortStartupBackfill?: (reason: string) => void;
  asPort: number;
  asServer: CloseableHttpServer;
  rsPort: number;
  rsServer: CloseableHttpServer;
  schedulerManager?: { stop?: () => void };
  startupBackfillDone?: Promise<unknown>;
  stopPostgresDerivedIndexMaintenance?: () => Promise<void>;
  postgresRunHistoryIndexMaintenanceDone?: Promise<void>;
}

async function closeServer(server: TestServer): Promise<void> {
  server.schedulerManager?.stop?.();
  server.abortStartupBackfill?.("explore-vs-records-list parity test shutdown");
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  await Promise.allSettled([
    new Promise((resolve) => server.asServer.close(() => resolve(undefined))),
    new Promise((resolve) => server.rsServer.close(() => resolve(undefined))),
    server.startupBackfillDone ?? Promise.resolve(),
  ]);
}

interface FetchJsonResult<T> {
  body: T;
  status: number;
}

async function fetchJson<T = Record<string, unknown>>(
  url: string,
  opts: RequestInit = {}
): Promise<FetchJsonResult<T>> {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { body: body as T, status: resp.status };
}

// ─── Owner session cookie (shared login the owner-bearer device flow and the
// owner-session /_ref/explore/records read both authenticate against) ───────

function getRawSetCookieList(resp: Response): string[] {
  if (typeof resp.headers.getSetCookie === "function") {
    return resp.headers.getSetCookie();
  }
  const single = resp.headers.get("set-cookie");
  return single ? [single] : [];
}

function findSetCookiePair(setCookies: readonly string[], name: string): string | null {
  for (const header of setCookies) {
    const [firstPair] = header.split(";");
    if (firstPair?.startsWith(`${name}=`)) {
      return firstPair;
    }
  }
  return null;
}

const CSRF_HIDDEN_FIELD_PATTERN = /<input type="hidden" name="_csrf" value="([^"]+)"\s*\/>/;

function extractCsrfFieldValue(html: string): string | null {
  const match = html.match(CSRF_HIDDEN_FIELD_PATTERN);
  return match?.[1] ?? null;
}

async function loginOwnerSession(asUrl: string, password: string): Promise<string> {
  const csrfResp = await fetch(`${asUrl}/owner/login`, {
    headers: { Accept: "text/html" },
    redirect: "manual",
  });
  const csrfCookie = findSetCookiePair(getRawSetCookieList(csrfResp), "pdpp_owner_csrf");
  const html = await csrfResp.text();
  const csrfField = extractCsrfFieldValue(html);

  const body = new URLSearchParams({ _csrf: csrfField || "", password, return_to: "/consent" });
  const loginResp = await fetch(`${asUrl}/owner/login`, {
    body: body.toString(),
    headers: {
      Accept: "text/html",
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: csrfCookie || "",
    },
    method: "POST",
    redirect: "manual",
  });
  const sessionCookie = findSetCookiePair(getRawSetCookieList(loginResp), "pdpp_owner_session");
  assert.ok(sessionCookie, "owner login must issue a session cookie");
  return sessionCookie as string;
}

// ─── Owner bearer token (self-export path for rs.records.list) ──────────────
//
// With owner-auth enabled (a password configured), /device/approve requires
// an authenticated owner session plus a matching CSRF token — the same
// authenticated-approval flow proven end-to-end in owner-auth.test.ts. This
// mirrors that flow rather than the unauthenticated shortcut, so the fixture
// establishes the comparison through the real production auth gate instead
// of a path that only works when owner auth is disabled.

interface TokenBody {
  access_token: string;
}

async function issueOwnerToken(asUrl: string, sessionCookie: string): Promise<string> {
  const device = await initiateOwnerDeviceAuthorization("longview", { baseUrl: asUrl });
  const userCode = device.user_code as string;
  assert.ok(userCode, "device authorization returns a user code");

  const devicePageResp = await fetch(`${asUrl}/device?user_code=${encodeURIComponent(userCode)}`, {
    headers: { Accept: "text/html", Cookie: sessionCookie },
    redirect: "manual",
  });
  const csrfCookie = findSetCookiePair(getRawSetCookieList(devicePageResp), "pdpp_owner_csrf");
  const html = await devicePageResp.text();
  const csrfField = extractCsrfFieldValue(html);
  assert.ok(csrfField, "/device GET embeds a CSRF token");

  const approveResp = await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ _csrf: csrfField || "", user_code: userCode }).toString(),
    headers: {
      Accept: "text/html",
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `${sessionCookie}; ${csrfCookie}`,
    },
    method: "POST",
    redirect: "manual",
  });
  assert.equal(approveResp.status, 200, "authenticated device approval must succeed");

  const { body: tokenBody, status: tokenStatus } = await fetchJson<TokenBody>(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: "longview",
      device_code: device.device_code as string,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(tokenStatus, 200);
  assert.ok(tokenBody.access_token, "device exchange should issue an owner token");
  return tokenBody.access_token;
}

// ─── Fixture: one connection, one stream, N records via the real ingest path ─

interface ConnectorManifest {
  connector_id: string;
  streams: {
    name: string;
    cursor_field?: string;
    consent_time_field?: string;
    schema: { properties: Record<string, { x_pdpp_role?: string }> };
  }[];
  [extension: string]: unknown;
}

function loadGmailManifest(): ConnectorManifest {
  const entry = readShippedManifests().find((candidate) => candidate.file === "gmail.json");
  if (!entry) {
    throw new Error("no polyfill manifest found for gmail.json");
  }
  return entry.manifest as ConnectorManifest;
}

async function registerConnector(asUrl: string, manifest: ConnectorManifest): Promise<void> {
  const resp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201);
}

function iso(day: number): string {
  return `2026-04-${String(day).padStart(2, "0")}T00:00:00.000Z`;
}

async function ingestFixtureRecords(
  rsUrl: string,
  authHeaders: Record<string, string>,
  connectorId: string
): Promise<void> {
  const ndjson = `${Array.from({ length: RECORD_COUNT }, (_, i) => {
    const key = `parity_msg_${i + 1}`;
    return JSON.stringify({
      data: {
        from_name: "Parity Fixture",
        id: key,
        received_at: iso(i + 1),
        subject: `parity message ${i + 1}`,
        thread_id: `thread_${key}`,
      },
      emitted_at: iso(i + 1),
      key,
    });
  }).join("\n")}\n`;

  const ingest = await fetchJson<{ errors?: string[]; records_accepted: number }>(
    `${rsUrl}/v1/ingest/messages?connector_id=${encodeURIComponent(connectorId)}`,
    {
      body: ndjson,
      headers: { ...authHeaders, "Content-Type": "application/x-ndjson" },
      method: "POST",
    }
  );
  assert.equal(ingest.status, 200, `fixture ingest must succeed: ${JSON.stringify(ingest.body)}`);
  assert.equal(
    ingest.body.records_accepted,
    RECORD_COUNT,
    `fixture ingest must accept every seeded record: ${JSON.stringify(ingest.body.errors)}`
  );
}

// ─── Exhaustive paging helpers ───────────────────────────────────────────────

interface RecordsListPageBody {
  data: { id: string; [extra: string]: unknown }[];
  has_more?: boolean;
  next_cursor?: string | null;
}

async function pageRecordsListToEnd(
  rsUrl: string,
  authHeaders: Record<string, string>,
  connectorId: string
): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | null = null;
  let pageCount = 0;
  for (;;) {
    const url = new URL(`${rsUrl}/v1/streams/messages/records`);
    url.searchParams.set("connector_id", connectorId);
    url.searchParams.set("limit", String(PAGE_LIMIT));
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    // biome-ignore lint/performance/noAwaitInLoops: Sequential exhaustive paging is the point of this helper.
    const page = await fetchJson<RecordsListPageBody>(url.toString(), { headers: authHeaders });
    assert.equal(page.status, 200, "rs.records.list page must succeed");
    for (const record of page.body.data) {
      ids.add(record.id);
    }
    pageCount += 1;
    if (!(page.body.has_more && page.body.next_cursor)) {
      break;
    }
    cursor = page.body.next_cursor;
    if (pageCount > 50) {
      throw new Error("pageRecordsListToEnd: too many pages — possible infinite loop");
    }
  }
  return ids;
}

interface ExploreTimelinePageBody {
  data: { record_key: string; [extra: string]: unknown }[];
  has_more?: boolean;
  next_cursor?: string | null;
}

async function pageExploreTimelineToEnd(
  asUrl: string,
  sessionCookie: string,
  connectionId: string
): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | null = null;
  let pageCount = 0;
  for (;;) {
    const url = new URL(`${asUrl}/_ref/explore/records`);
    url.searchParams.set("connection_id", connectionId);
    url.searchParams.set("stream", "messages");
    url.searchParams.set("limit", String(PAGE_LIMIT));
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    // biome-ignore lint/performance/noAwaitInLoops: Sequential exhaustive paging is the point of this helper.
    const page = await fetchJson<ExploreTimelinePageBody>(url.toString(), {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(page.status, 200, "rs.explore.timeline page must succeed");
    for (const record of page.body.data) {
      ids.add(record.record_key);
    }
    pageCount += 1;
    if (!(page.body.has_more && page.body.next_cursor)) {
      break;
    }
    cursor = page.body.next_cursor;
    if (pageCount > 50) {
      throw new Error("pageExploreTimelineToEnd: too many pages — possible infinite loop");
    }
  }
  return ids;
}

interface StreamSummaryBody {
  connection_id?: string;
  name: string;
  [extension: string]: unknown;
}
interface StreamListBody {
  data: StreamSummaryBody[];
}

async function resolveConnectionId(
  rsUrl: string,
  authHeaders: Record<string, string>,
  connectorId: string,
  stream = "messages"
): Promise<string> {
  const streams = await fetchJson<StreamListBody>(
    `${rsUrl}/v1/streams?connector_id=${encodeURIComponent(connectorId)}`,
    { headers: authHeaders }
  );
  assert.equal(streams.status, 200);
  const streamInfo = streams.body.data.find((s) => s.name === stream);
  assert.ok(streamInfo?.connection_id, "stream must expose a connection_id");
  return streamInfo.connection_id;
}

test("rs.explore.timeline membership matches rs.records.list membership for the same connection+stream (SQLite)", async () => {
  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    dynamicClientRegistrationInitialAccessTokens: [TEST_DCR_INITIAL_ACCESS_TOKEN],
    ownerAuthPassword: TEST_PASSWORD,
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  })) as unknown as TestServer;
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const manifest = loadGmailManifest();
    await registerConnector(asUrl, manifest);

    const sessionCookie = await loginOwnerSession(asUrl, TEST_PASSWORD);
    const ownerToken = await issueOwnerToken(asUrl, sessionCookie);
    const authHeaders = { Authorization: `Bearer ${ownerToken}` };
    await ingestFixtureRecords(rsUrl, authHeaders, manifest.connector_id);

    const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id);

    const recordsListIds = await pageRecordsListToEnd(rsUrl, authHeaders, manifest.connector_id);
    const exploreTimelineIds = await pageExploreTimelineToEnd(asUrl, sessionCookie, connectionId);

    assert.equal(recordsListIds.size, RECORD_COUNT, "rs.records.list must exhaustively reach every seeded record");
    assert.deepEqual(
      [...exploreTimelineIds].sort(),
      [...recordsListIds].sort(),
      "rs.explore.timeline's membership for this connection+stream must equal rs.records.list's membership " +
        "(set equality only — ordering and tombstone parity are explicit non-goals per " +
        "openspec/changes/document-explore-ri-extension-boundary)"
    );
  } finally {
    await closeServer(server);
  }
});

test("newest-first browse pages follow the published event-time role across a tie", async (t) => {
  const server = (await startServer({
    asPort: 0,
    ...(configuredPostgresTestUrl && { databaseUrl: configuredPostgresTestUrl, storageBackend: "postgres" }),
    dbPath: ":memory:",
    dynamicClientRegistrationInitialAccessTokens: [TEST_DCR_INITIAL_ACCESS_TOKEN],
    ownerAuthPassword: TEST_PASSWORD,
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  })) as unknown as TestServer;
  t.after(() => closeServer(server));
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  const manifest = loadGmailManifest();
  await registerConnector(asUrl, manifest);
  const sessionCookie = await loginOwnerSession(asUrl, TEST_PASSWORD);
  const ownerToken = await issueOwnerToken(asUrl, sessionCookie);
  const authHeaders = { Authorization: `Bearer ${ownerToken}` };
  const consoleToken = await fetchJson<TokenBody>(`${asUrl}/oauth/owner_bearer`, {
    body: JSON.stringify({ client_id: CONSOLE_OWNER_CLIENT_ID }),
    headers: { Cookie: sessionCookie, "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(consoleToken.status, 200);
  assert.ok(consoleToken.body.access_token);
  const samples = [
    { key: "a", event: iso(22), other: iso(1) },
    { key: "b", event: iso(21), other: iso(3) },
    { key: "c", event: iso(21), other: iso(2) },
    { key: "d", event: iso(20), other: iso(4) },
  ];
  const expectedPages = [
    [["a", iso(22)], ["c", iso(21)]],
    [["b", iso(21)], ["d", iso(20)]],
  ];

  async function ingest(
    stream: string,
    dataFor: (sample: (typeof samples)[number]) => Record<string, unknown>,
    records: typeof samples = samples
  ) {
    const response = await fetchJson<{ records_accepted: number }>(
      `${rsUrl}/v1/ingest/${stream}?connector_id=${encodeURIComponent(manifest.connector_id)}`,
      {
        body: records.map((sample) =>
          JSON.stringify({ key: sample.key, emitted_at: sample.other, data: dataFor(sample) })
        ).join("\n") + "\n",
        headers: { ...authHeaders, "Content-Type": "application/x-ndjson" },
        method: "POST",
      }
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.records_accepted, records.length, JSON.stringify(response.body));
  }

  async function assertPages<Row>(
    url: URL,
    headers: Record<string, string>,
    project: (row: Row) => [string, unknown],
    afterFirst?: () => Promise<void>
  ) {
    url.searchParams.set("limit", "2");
    const first = await fetchJson<{ data: Row[]; has_more: boolean; next_cursor: string; upcoming?: ExploreTimelineRecord[] }>(
      url.toString(), { headers }
    );
    assert.equal(first.status, 200);
    assert.equal(first.body.has_more, true);
    assert.ok(first.body.next_cursor);
    await afterFirst?.();
    url.searchParams.set("cursor", first.body.next_cursor);
    const next = await fetchJson<{ data: Row[]; has_more: boolean; new_since_snapshot?: number }>(url.toString(), { headers });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    assert.equal(next.body.has_more, false);
    assert.deepEqual([first.body.data.map(project), next.body.data.map(project)], expectedPages);
    return { first: first.body, next: next.body };
  }

  const timelineHeaders = { Cookie: sessionCookie, "x-dc-browse-text": "1" };
  const sourceHeaders = {
    Authorization: `Bearer ${consoleToken.body.access_token}`,
    "x-dc-browse-text": "1",
    "x-dc-browse-placement": "1",
  };

  function timelineUrl(stream: string, connectionId: string) {
    const url = new URL("/_ref/explore/records", asUrl);
    url.searchParams.set("stream", stream);
    url.searchParams.set("connection_id", connectionId);
    return url;
  }

  function sourceUrl(stream: string, connectionId: string) {
    const url = new URL(`/v1/streams/${stream}/records`, rsUrl);
    url.searchParams.set("connector_id", manifest.connector_id);
    url.searchParams.set("connection_id", connectionId);
    url.searchParams.set("order", "desc");
    return url;
  }

  if (configuredPostgresTestUrl) {
    // Until a new server knows that its placement index is ready, records are placed by another date, and a cursor from
    // before that moment is refused. Reach that moment here, so that it cannot come between two pages.
    await server.stopPostgresDerivedIndexMaintenance?.();
    await server.postgresRunHistoryIndexMaintenanceDone;
    await runPostgresRunHistoryIndexMaintenance();
    forgetPostgresReadIndexValidity();
    assert.equal(await isPostgresReadIndexValid(PLACEMENT_TIME_INDEX_NAME), true);
  }

  await t.test("Explore orders by the declared event instead of the consent date", async () => {
    const stream = manifest.streams.find(({ name }) => name === "threads");
    assert.ok(stream);
    assert.equal(stream.consent_time_field, "first_message_date");
    assert.equal(stream.schema.properties.last_message_date?.x_pdpp_role, "event-time");
    const thread = ({ event, key, other }: (typeof samples)[number]) => ({
      id: key,
      first_message_date: other,
      last_message_date: event,
      message_count: 1,
      subject: key,
    });
    const futureAt = "2100-04-22T00:00:00.000Z";
    await ingest(stream.name, thread, [...samples, { key: "future", event: futureAt, other: iso(6) }]);
    const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id, stream.name);
    const page = await assertPages(timelineUrl(stream.name, connectionId), timelineHeaders,
      (row: ExploreTimelineRecord) => [row.record_key, row.placement?.at],
      () => ingest(stream.name, thread, [{ key: "newly-copied", event: iso(10), other: iso(5) }])
    );
    assert.equal(page.next.new_since_snapshot, 1, "an old event copied after page one is new to this snapshot");
    assert.deepEqual(page.first.upcoming?.map(({ record_key, placement }) => [record_key, placement]),
      [["future", { at: futureAt, kind: "event" }]]);
    assert.deepEqual(page.first.data.map(({ record_key, placement }) => [record_key, placement]), [
      ["a", { at: iso(22), kind: "event" }],
      ["c", { at: iso(21), kind: "event" }],
    ]);
    const buckets = new URL("/_ref/explore/records/buckets", asUrl);
    buckets.searchParams.set("connection_id", connectionId);
    buckets.searchParams.set("stream", stream.name);
    buckets.searchParams.set("granularity", "day");
    const bucketPage = await fetchJson<{ extent: { start: string; end: string; count: number } }>(
      buckets.toString(), { headers: timelineHeaders }
    );
    assert.equal(bucketPage.status, 200);
    assert.equal(bucketPage.body.extent.start, iso(10));
    assert.equal(bucketPage.body.extent.end, iso(22));
    assert.equal(bucketPage.body.extent.count, 5);
  });

  await t.test("the console reads only the requested keys on one connection", async () => {
    const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id, "threads");
    const url = sourceUrl("threads", connectionId);
    url.searchParams.set("fields", "subject");
    const recordKeys = encodeURIComponent(JSON.stringify(["a", "missing", "c", "a"]));
    const keyed = { "x-dc-record-list-keys": recordKeys };
    const result = await fetchJson<{ data: { id: string; data: { subject?: string } }[]; has_more: boolean }>(url.toString(), {
      headers: { Authorization: sourceHeaders.Authorization, ...keyed },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.data.map(({ id, data }) => [id, data.subject]).sort(), [["a", "a"], ["c", "c"]]);
    assert.equal(result.body.has_more, false);

    const ordinary = await fetchJson<{ data: { id: string }[] }>(url.toString(), { headers: { ...authHeaders, ...keyed } });
    assert.equal(ordinary.status, 200);
    assert.ok(ordinary.body.data.some(({ id }) => id === "b"), "an ordinary owner token uses the public list");
    url.searchParams.delete("connection_id");
    assert.equal((await fetchJson(url.toString(), { headers: { Authorization: sourceHeaders.Authorization, ...keyed } })).status, 400);
  });

  await t.test("source records order by the declared event when the stream has no cursor", async () => {
    const stream = manifest.streams.find(({ name }) => name === "message_bodies");
    assert.ok(stream);
    assert.equal(stream.cursor_field, undefined);
    assert.equal(stream.schema.properties.message_received_at?.x_pdpp_role, "event-time");
    await ingest(stream.name, ({ event, key }) => ({
      id: key,
      message_id: key,
      message_received_at: event,
      body_source: "text_plain",
      body_text: key,
    }));
    const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id, stream.name);
    const source = await assertPages(sourceUrl(stream.name, connectionId), sourceHeaders,
      (row: { id: string; placement: RecordPlacement | null }) => [row.id, row.placement?.at]);
    const explore = await assertPages(timelineUrl(stream.name, connectionId), timelineHeaders,
      (row: ExploreTimelineRecord) => [row.record_key, row.placement?.at]);
    assert.deepEqual(
      [...source.first.data, ...source.next.data].map(({ id, placement }) => [id, placement]),
      [...explore.first.data, ...explore.next.data].map(({ record_key, placement }) => [record_key, placement])
    );
  });

  await t.test("SQLite optional reads require a live deadline and an indexed key", { skip: configuredPostgresTestUrl ? "the PostgreSQL profile runs the PostgreSQL case" : false }, async () => {
    const stream = "message_bodies";
    const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id, stream);
    const url = sourceUrl(stream, connectionId);
    url.searchParams.set("filter[message_id]", "a");
    url.searchParams.set("limit", "1");
    url.searchParams.set("count", "none");
    const headers = { Authorization: sourceHeaders.Authorization };
    const budgeted = { ...headers, "x-dc-record-list-budget-ms": "1000" };
    const read = (selected: typeof headers) => fetchJson<{ data: { id: string }[] }>(url.toString(), { headers: selected });
    const index = { field: "message_id", name: relationKeyIndexName("message_id") };
    getDb().exec(`DROP INDEX IF EXISTS ${index.name}`);
    try {
      assert.deepEqual((await read(headers)).body.data.map(({ id }) => id), ["a"]);
      const skipped = await read(budgeted);
      assert.equal(skipped.status, 503, JSON.stringify(skipped.body));
      assert.match(JSON.stringify(skipped.body), /record_list_timeout/);
      await assert.rejects(queryRecordsAcrossBindings(
        [connectionId, "other-binding"].map(connectorInstanceId => ({ connectorId: manifest.connector_id, connectorInstanceId })),
        stream, { streams: [{ name: stream }] }, { [RECORD_LIST_DEADLINE]: performance.now() + 1_000 }, manifest,
      ), { code: "record_list_timeout" });
      getDb().exec(createSqliteRelationKeyIndexSql(index));
      assert.deepEqual((await read(budgeted)).body.data.map(({ id }) => id), ["a"]);
      const insert = getDb().prepare(`INSERT INTO records
        (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at)
        VALUES (?, ?, ?, ?, ?, ?)`);
      for (let i = 0; i < 96; i++) {
        const id = `same-parent-${i}`;
        insert.run(manifest.connector_id, connectionId, stream, id, JSON.stringify({
          id, message_id: "a", message_received_at: iso(10), body_source: "text_plain", body_text: id,
        }), iso(10));
      }
      const overBudget = await read(budgeted);
      assert.equal(overBudget.status, 503, JSON.stringify(overBudget.body));
      assert.match(JSON.stringify(overBudget.body), /record_list_timeout/);
      assert.equal((await read(headers)).status, 200);
      await assert.rejects(queryRecords(
        { connectorId: manifest.connector_id, connectorInstanceId: connectionId },
        stream, { streams: [{ name: stream }] }, { [RECORD_LIST_DEADLINE]: performance.now() - 1 }, manifest,
      ), { code: "record_list_timeout" });
    } finally {
      getDb().exec(`DROP INDEX IF EXISTS ${index.name}`);
    }
  });

  await t.test("PostgreSQL ends an optional lookup while an exclusive lock is held", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
    const stream = "message_bodies";
    const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id, stream);
    const url = sourceUrl(stream, connectionId);
    url.searchParams.set("filter[message_id]", "a");
    url.searchParams.set("limit", "1");
    url.searchParams.set("count", "none");
    url.searchParams.set("order", "asc");
    const headers = { Authorization: sourceHeaders.Authorization, "x-dc-record-list-budget-ms": "40" };
    const beforeLock = await fetchJson<{ data: { id: string }[] }>(url.toString(), { headers: sourceHeaders });
    assert.equal(beforeLock.status, 200, JSON.stringify(beforeLock.body));
    assert.deepEqual(beforeLock.body.data.map(({ id }) => id), ["a"]);

    const lock = new Client({ connectionString: configuredPostgresTestUrl! });
    await lock.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE records IN ACCESS EXCLUSIVE MODE");
      const timed = await fetchJson(url.toString(), { headers });
      assert.equal(timed.status, 503, JSON.stringify(timed.body));
      assert.match(JSON.stringify(timed.body), /record_list_timeout/);
      await lock.query("COMMIT");
      assert.equal((await fetchJson(url.toString(), { headers: sourceHeaders })).status, 200);
    } finally {
      await lock.end();
    }
  });

  await t.test("publishing a manifest re-derives a stale stored date from the declared event, and keeps newly written ones", async () => {
    const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id, "threads");
    // This fixture is the stale value old ingest stored from the consent field; the declared event date is iso(21).
    if (configuredPostgresTestUrl) {
      await postgresQuery("UPDATE records SET semantic_time = $1 WHERE connector_instance_id = $2 AND stream = 'threads' AND record_key = 'b'",
        [iso(3), connectionId]);
    } else {
      getDb().prepare("UPDATE records SET semantic_time = ? WHERE connector_instance_id = ? AND stream = 'threads' AND record_key = 'b'")
        .run(iso(3), connectionId);
    }
    await registerConnector(asUrl, { ...manifest, version: "0.2.39" });
    const source = await fetchJson<{ data: { id: string; placement: RecordPlacement | null }[] }>(
      sourceUrl("threads", connectionId).toString(), { headers: sourceHeaders },
    );
    assert.equal(source.status, 200);
    const placements = new Map(source.body.data.map((row) => [row.id, row.placement]));
    assert.deepEqual(placements.get("a"), { at: iso(22), kind: "event" });
    assert.deepEqual(placements.get("b"), { at: iso(21), kind: "event" });
  });

  await t.test("both browse routes switch from saved to added when first-copy placement becomes ready", async () => {
    if (configuredPostgresTestUrl) {
      await server.stopPostgresDerivedIndexMaintenance?.();
      await postgresQuery("DROP INDEX IF EXISTS idx_pg_records_placement_time", []);
      forgetPostgresReadIndexValidity();
    }
    const copiedAt = iso(17);
    __setFirstCopyClockForTest(() => copiedAt);
    try {
      await ingest("labels", ({ key }) => ({ name: key }), [{ key: "without-role", event: iso(27), other: iso(13) }]);
      await ingest("message_bodies", ({ key }) => ({
        id: key, message_id: key, message_received_at: null, body_source: "text_plain", body_text: key,
      }), [{ key: "without-date", event: iso(27), other: iso(14) }]);
    } finally {
      __setFirstCopyClockForTest(null);
    }

    const cases = [
      { stream: "labels", key: "without-role", savedAt: iso(13) },
      { stream: "message_bodies", key: "without-date", savedAt: iso(14) },
    ];
    async function readBoth(stream: string, key: string) {
      const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id, stream);
      const [source, timeline] = await Promise.all([
        fetchJson<{ data: { id: string; placement: RecordPlacement | null }[] }>(
          sourceUrl(stream, connectionId).toString(), { headers: sourceHeaders }
        ),
        fetchJson<{ data: ExploreTimelineRecord[] }>(
          timelineUrl(stream, connectionId).toString(), { headers: timelineHeaders }
        ),
      ]);
      assert.equal(source.status, 200);
      assert.equal(timeline.status, 200);
      return [
        source.body.data.find(({ id }) => id === key)?.placement,
        timeline.body.data.find(({ record_key }) => record_key === key)?.placement,
      ];
    }

    if (configuredPostgresTestUrl) {
      for (const { stream, key, savedAt } of cases) {
        const rows = await readBoth(stream, key);
        assert.deepEqual(rows, [{ at: savedAt, kind: "saved" }, { at: savedAt, kind: "saved" }]);
      }
      const connectionId = await resolveConnectionId(rsUrl, authHeaders, manifest.connector_id, "message_bodies");
      const source = sourceUrl("message_bodies", connectionId);
      const timeline = timelineUrl("message_bodies", connectionId);
      const reads = [
        { url: source, headers: sourceHeaders },
        { url: timeline, headers: timelineHeaders },
      ];
      for (const { url, headers } of reads) {
        url.searchParams.set("limit", "2");
        const first = await fetchJson<{ next_cursor: string }>(url.toString(), { headers });
        assert.equal(first.status, 200);
        assert.ok(first.body.next_cursor);
        url.searchParams.set("cursor", first.body.next_cursor);
      }
      await runPostgresRunHistoryIndexMaintenance();
      forgetPostgresReadIndexValidity();
      for (const { url, headers } of reads) {
        const refused = await fetchJson<{ error: { code: string } }>(url.toString(), { headers });
        assert.equal(refused.status, 400);
        assert.equal(refused.body.error.code, "invalid_cursor");
      }
    }
    for (const { stream, key } of cases) {
      const rows = await readBoth(stream, key);
      assert.deepEqual(rows, [{ at: copiedAt, kind: "added" }, { at: copiedAt, kind: "added" }]);
    }
  });
});
