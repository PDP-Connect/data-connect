const TOP_LEVEL_REGEX_1 = /Bearer\s/i;
const TOP_LEVEL_REGEX_2 = /owner-agent/i;

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration suite for the bearer-authed owner-agent connection-DELETE control
 * routes (mounted from `server/routes/owner-connection-delete.ts`):
 *
 *   DELETE /v1/owner/connections/:connectionId
 *   DELETE /v1/owner/connectors/:connectorId
 *
 * This is the implementation lane for `add-owner-connection-delete-contract`. It
 * proves the destructive cascade against each invariant the contract specifies:
 *
 *   - cascade completeness: a connection's records, record_changes, version
 *     counters, blobs, blob bindings, lexical search index, attention records,
 *     and schedule are all erased, the connector_instances row is gone, and a
 *     device source-instance back-ref is cleared (set null) while the device row
 *     itself survives (the controller_active_runs lease is never erased — an
 *     in-flight run is refused, not deleted);
 *   - no-sibling-overreach (I1): a sibling connection of the same connector type
 *     and a sibling connection on the same device keep their row + records +
 *     collectability;
 *   - records unreadable after delete (revoke != delete contrast): the deleted
 *     connection's records are physically gone, not merely status-flipped;
 *   - audit preserved (I3): prior spine events survive and a non-secret
 *     owner_agent.connection.delete event is appended with the deletion summary;
 *   - idempotency (I4): first delete 200, second 404 connector_instance_not_found;
 *   - foreign / unknown (I5): foreign-owner and unknown ids → 404, no
 *     cross-owner deletion, no existence leak;
 *   - default-account delete (I6): a default-account connection is deletable;
 *     the cascade erases its cursor and browser profile and writes a tombstone
 *     so implicit materialization cannot silently re-create it, while an
 *     explicit owner re-connect clears the tombstone and starts from an empty
 *     cursor;
 *   - active-run refusal (I7): delete under an active-run lease → 409
 *     connection_run_active, no rows erased;
 *   - grants untouched (I10): a disclosure grant for the connector type is
 *     unchanged after delete;
 *   - auth: missing bearer 401, client grant 403 (audited), revoked owner-agent
 *     credential 401, owner bearer on /mcp 403 (re-pin);
 *   - connector-only ambiguity / auto-select;
 *   - the control surface advertises delete_connection as supported with the
 *     DELETE URL.
 *
 * Spec: openspec/changes/add-owner-connection-delete-contract
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

import { exec, referenceQueries } from "../lib/db.ts";
import { listSpineEventsPage, type SpineEventRecord } from "../lib/spine.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { deleteConnectionRecordRowsSqlite, ingestRecord } from "../server/records.ts";
import {
  createSqliteConnectorInstanceStore,
  makeDefaultAccountConnectorInstanceId,
} from "../server/stores/connector-instance-store.ts";
import { createSqliteSchedulerStore } from "../server/stores/scheduler-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");
const OWNER_SUBJECT_ID = "owner_local";
const OTHER_SUBJECT_ID = "owner_other";
const OWNER_SCOPE = personScopeFromCheckedSubject(OWNER_SUBJECT_ID, "owner_session");
const OWNER_CLIENT_ID = "cli_longview";
const NOW = "2026-05-31T00:00:00.000Z";
const POST_PURGE_FAILURE = /injected post-purge failure after 1 records/;

function mustRow<T extends Record<string, unknown>>(value: T | undefined, description: string): T {
  assert.ok(value, description);
  return value;
}

interface CloseableServer {
  close: (callback?: (err?: Error) => void) => unknown;
  closeAllConnections: () => void;
}

type StartedServer = Awaited<ReturnType<typeof startServer>> & {
  asServer: CloseableServer;
  rsServer: CloseableServer;
  schedulerManager?: { stop?: () => void };
};

async function closeServer(server: StartedServer): Promise<void> {
  server.schedulerManager?.stop?.();
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  await Promise.allSettled([
    new Promise((resolve) => server.asServer.close(resolve)),
    new Promise((resolve) => server.rsServer.close(resolve)),
  ]);
}

interface JsonResult {
  body: unknown;
  resp: Response;
  status: number;
}

async function fetchJson(url: string | URL, opts: RequestInit = {}): Promise<JsonResult> {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { body, resp, status: resp.status };
}

async function withServer(
  fn: (ctx: { asUrl: string; rsUrl: string; server: StartedServer }) => Promise<void>
): Promise<void> {
  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  })) as StartedServer;
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    await fn({ asUrl, rsUrl, server });
  } finally {
    await closeServer(server);
  }
}

async function issueOwnerToken(asUrl: string, subjectId = OWNER_SUBJECT_ID): Promise<string> {
  const device = (
    await fetchJson(`${asUrl}/oauth/device_authorization`, {
      body: new URLSearchParams({ client_id: OWNER_CLIENT_ID }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    })
  ).body as { user_code: string; device_code: string };
  await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ subject_id: subjectId, user_code: device.user_code }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const tok = (
    await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: OWNER_CLIENT_ID,
        device_code: device.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    })
  ).body as { access_token?: string };
  assert.ok(tok.access_token, "device exchange should issue an owner token");
  return tok.access_token;
}

async function approveClientGrant(
  asUrl: string,
  sourceId: string,
  streamName: string,
  instanceId: string
): Promise<string> {
  const par = (
    await fetchJson(`${asUrl}/oauth/par`, {
      body: JSON.stringify({
        authorization_details: [
          {
            access_mode: "continuous",
            purpose_code: "https://pdpp.dev/purpose/analytics",
            purpose_description: "owner-connection delete boundary test",
            source: { id: sourceId, kind: "connector" },
            streams: [{ fields: ["id"], instance_ids: [instanceId], name: streamName }],
            type: "https://pdpp.dev/data-access",
          },
        ],
        client_id: "longview",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    })
  ).body as { request_uri?: string };
  assert.ok(par.request_uri);
  const review = (
    await fetchJson(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: par.request_uri, subject_id: OWNER_SUBJECT_ID }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    })
  ).body as { approval_review?: object; approval_review_revision?: string; request_uri?: string };
  assert.ok(review.approval_review);
  assert.ok(review.approval_review_revision);
  assert.equal(review.request_uri, par.request_uri);
  const approved = (
    await fetchJson(`${asUrl}/consent/approve`, {
      body: JSON.stringify({
        approval_review_revision: review.approval_review_revision,
        request_uri: review.request_uri,
      }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    })
  ).body as { token?: string };
  assert.ok(approved.token, "consent approval should issue a client grant token");
  return approved.token;
}

interface ReferenceManifest {
  connector_id: string;
  display_name?: string;
  streams: { name: string; [key: string]: unknown }[];
  [key: string]: unknown;
}

function loadReferenceManifest(name: string): ReferenceManifest {
  return JSON.parse(
    readFileSync(join(REFERENCE_IMPL_DIR, "fixtures", "seed-manifests", `${name}.json`), "utf8")
  ) as ReferenceManifest;
}

async function registerConnector(asUrl: string, manifest: ReferenceManifest): Promise<ReferenceManifest> {
  const resp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201, `register ${manifest.connector_id} failed: ${resp.status}`);
  return manifest;
}

interface SeedInstanceOptions {
  connectorId: string;
  connectorInstanceId: string;
  displayName: string;
  ownerSubjectId?: string;
  sourceBinding?: Record<string, unknown>;
  sourceBindingKey: string;
  sourceKind?: string;
  status?: string;
}

async function seedInstance({
  connectorInstanceId,
  connectorId,
  displayName,
  sourceBindingKey,
  sourceKind = "account",
  sourceBinding,
  ownerSubjectId = OWNER_SUBJECT_ID,
  status = "active",
}: SeedInstanceOptions): Promise<void> {
  const store = createSqliteConnectorInstanceStore();
  await store.upsert({
    connectorId,
    connectorInstanceId,
    createdAt: NOW,
    displayName,
    ownerSubjectId,
    sourceBinding: sourceBinding ?? { account_hint: sourceBindingKey },
    sourceBindingKey,
    sourceKind,
    status,
    updatedAt: NOW,
  });
}

interface ConnectorInstanceRow {
  connector_instance_id: string;
  status: string;
  [key: string]: unknown;
}

function getInstance(connectorInstanceId: string): ConnectorInstanceRow | null {
  return createSqliteConnectorInstanceStore().get(connectorInstanceId) as ConnectorInstanceRow | null;
}

// ─── Direct table reads/writes for cascade assertions ──────────────────────
// A connection-delete erases rows the high-level ingest path does not let us
// observe through projections; counting them directly is the honest proof.

function countRows(table: string, connectorInstanceId: string): number {
  return (
    getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE connector_instance_id = ?`).get(connectorInstanceId) as {
      n: number;
    }
  ).n;
}

function countLexical(connectorInstanceId: string): number {
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM lexical_search_index WHERE connector_instance_id = ?")
      .get(connectorInstanceId) as { n: number }
  ).n;
}

interface SeedLexicalOptions {
  connectorId: string;
  connectorInstanceId: string;
  recordKey: string;
  stream: string;
}

// Seed a lexical search-index row for a connection directly. The ingest path
// only indexes fields a registered search config declares searchable (a
// separate backfill step), so seeding the row directly gives the cascade a
// deterministic lexical row to prove it tears down — matching the FTS columns.
function seedLexical({ connectorId, connectorInstanceId, stream, recordKey }: SeedLexicalOptions): void {
  getDb()
    .prepare(
      `INSERT INTO lexical_search_index(connector_id, connector_instance_id, stream, record_key, field, text)
       VALUES(?, ?, ?, ?, 'name', 'alpha track')`
    )
    .run(connectorId, connectorInstanceId, stream, recordKey);
}

interface SeedBlobOptions extends SeedLexicalOptions {
  blobId: string;
}

// Seed a blob + binding for a connection so the cascade has blob rows to erase.
function seedBlob({ connectorId, connectorInstanceId, stream, recordKey, blobId }: SeedBlobOptions): void {
  getDb()
    .prepare(
      `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256, data)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(blobId, connectorId, connectorInstanceId, stream, recordKey, "text/plain", 3, "deadbeef", Buffer.from("abc"));
  getDb()
    .prepare(
      `INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key, json_path)
       VALUES(?, ?, ?, ?, ?, '@record')`
    )
    .run(blobId, connectorId, connectorInstanceId, stream, recordKey);
}

// Gmail attachments are content-addressed. A duplicate Gmail connection can
// bind the same blob_id even though the blob row records the first connection
// that stored the bytes. This fixture keeps one shared blob plus one
// target-only blob, with durable record and summary-evidence rows for both
// connections, so deletion exercises the actual cross-connection FK edge.
function seedSharedGmailFixture({
  connectorId,
  stream,
  targetConnectionId,
  siblingConnectionId,
}: {
  connectorId: string;
  stream: string;
  targetConnectionId: string;
  siblingConnectionId: string;
}): void {
  const db = getDb();
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1, "disposable SQLite enforces foreign keys");
  const messages = [
    [targetConnectionId, "gmail_primary_message"],
    [siblingConnectionId, "gmail_duplicate_message"],
  ] as const;
  for (const [connectorInstanceId, recordKey] of messages) {
    db.prepare(
      `INSERT INTO records(
         connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version
       ) VALUES(?, ?, ?, ?, ?, ?, 1)`
    ).run(
      connectorId,
      connectorInstanceId,
      stream,
      recordKey,
      JSON.stringify({
        id: recordKey,
        labelIds: ["INBOX"],
        payload: { headers: [{ name: "Subject", value: "Quarterly report" }] },
        snippet: "Synthetic Gmail message for the connection-delete FK proof.",
        threadId: "thread_duplicate_fixture",
      }),
      NOW
    );
    db.prepare(
      `INSERT INTO record_changes(
         connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at
       ) VALUES(?, ?, ?, ?, 1, ?, ?)`
    ).run(connectorId, connectorInstanceId, stream, recordKey, JSON.stringify({ id: recordKey }), NOW);
    db.prepare(
      `INSERT INTO version_counter(connector_id, connector_instance_id, stream, max_version)
       VALUES(?, ?, ?, 1)`
    ).run(connectorId, connectorInstanceId, stream);
    db.prepare(
      `INSERT INTO connector_summary_evidence(
         connector_instance_id, connector_id, display_name, total_records, stream_count, stream_records_json
       ) VALUES(?, ?, ?, 1, 1, ?)`
    ).run(connectorInstanceId, connectorId, connectorInstanceId, JSON.stringify([{ record_count: 1, stream }]));
  }

  const sharedBytes = Buffer.from("From: automated@example.test\\r\\nSubject: Quarterly report\\r\\n", "utf8");
  db.prepare(
    `INSERT INTO blobs(
       blob_id, connector_id, connector_instance_id, stream, record_key,
       mime_type, size_bytes, sha256, data
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "blob_gmail_shared",
    connectorId,
    targetConnectionId,
    stream,
    "gmail_primary_message",
    "message/rfc822",
    sharedBytes.byteLength,
    "sha256_gmail_shared",
    sharedBytes
  );
  const targetOnlyBytes = Buffer.from("target-only Gmail bytes", "utf8");
  db.prepare(
    `INSERT INTO blobs(
       blob_id, connector_id, connector_instance_id, stream, record_key,
       mime_type, size_bytes, sha256, data
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "blob_gmail_target_only",
    connectorId,
    targetConnectionId,
    stream,
    "gmail_primary_message",
    "application/octet-stream",
    targetOnlyBytes.byteLength,
    "sha256_gmail_target_only",
    targetOnlyBytes
  );
  for (const [connectorInstanceId, recordKey, blobId] of [
    [targetConnectionId, "gmail_primary_message", "blob_gmail_shared"],
    [siblingConnectionId, "gmail_duplicate_message", "blob_gmail_shared"],
    [targetConnectionId, "gmail_primary_message", "blob_gmail_target_only"],
  ] as const) {
    db.prepare(
      `INSERT INTO blob_bindings(
         blob_id, connector_id, connector_instance_id, stream, record_key, json_path
       ) VALUES(?, ?, ?, ?, ?, '@record')`
    ).run(blobId, connectorId, connectorInstanceId, stream, recordKey);
  }
}

interface SeedAttentionOptions {
  attentionId: string;
  connectorId: string;
  connectorInstanceId: string;
}

// Seed an open attention record for a connection.
function seedAttention({ connectorId, connectorInstanceId, attentionId }: SeedAttentionOptions): void {
  getDb()
    .prepare(
      `INSERT INTO connector_attention_records(
        attention_id, dedupe_key, connector_id, connector_instance_id, connection_id,
        run_id, reason_code, lifecycle, sensitivity, expires_at, record_json, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, NULL, 'auth_expired', 'open', 'non_secret', NULL, '{}', ?, ?)`
    )
    .run(attentionId, attentionId, connectorId, connectorInstanceId, connectorInstanceId, NOW, NOW);
}

interface SeedDeviceSourceInstanceOptions {
  connectorId: string;
  connectorInstanceId: string;
  deviceId: string;
  localBindingId: string;
  sourceInstanceId: string;
}

// Seed a device + source-instance back-reference at one connection.
function seedDeviceSourceInstance({
  deviceId,
  connectorId,
  connectorInstanceId,
  sourceInstanceId,
  localBindingId,
}: SeedDeviceSourceInstanceOptions): void {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO device_exporters(device_id, owner_subject_id, display_name, status, created_at, updated_at)
       VALUES(?, ?, ?, 'active', ?, ?)`
    )
    .run(deviceId, OWNER_SUBJECT_ID, deviceId, NOW, NOW);
  getDb()
    .prepare(
      `INSERT INTO device_source_instances(
        source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id,
        display_name, status, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    )
    .run(sourceInstanceId, deviceId, connectorId, connectorInstanceId, localBindingId, sourceInstanceId, NOW, NOW);
}

interface DeviceSourceInstanceRow {
  connector_instance_id: string | null;
  source_instance_id: string;
  [key: string]: unknown;
}

function getSourceInstance(sourceInstanceId: string): DeviceSourceInstanceRow | undefined {
  return getDb().prepare("SELECT * FROM device_source_instances WHERE source_instance_id = ?").get(sourceInstanceId) as
    | DeviceSourceInstanceRow
    | undefined;
}

function seedSchedule(connectorInstanceId: string, connectorId: string): void {
  createSqliteSchedulerStore().createSchedule(OWNER_SCOPE, {
    connector_id: connectorId,
    connector_instance_id: connectorInstanceId,
    created_at: NOW,
    enabled: true,
    interval_seconds: 3600,
    jitter_seconds: 0,
    updated_at: NOW,
  });
}

function seedActiveRun(connectorInstanceId: string, connectorId: string): void {
  createSqliteSchedulerStore().upsertActiveRun(OWNER_SCOPE, {
    connector_id: connectorId,
    connector_instance_id: connectorInstanceId,
    run_generation: 1,
    run_id: `run_${connectorInstanceId}`,
    scenario_id: "default",
    started_at: NOW,
    trace_id: "trc_test",
  });
}

function scheduleRowCount(connectorInstanceId: string): number {
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM connector_schedules WHERE connector_instance_id = ?")
      .get(connectorInstanceId) as { n: number }
  ).n;
}

function activeRunRowCount(connectorInstanceId: string): number {
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM controller_active_runs WHERE connector_instance_id = ?")
      .get(connectorInstanceId) as { n: number }
  ).n;
}

// biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
async function deleteConnection(rsUrl: string, ownerToken: string, path: string): Promise<JsonResult> {
  return fetchJson(`${rsUrl}${path}`, {
    headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
    method: "DELETE",
  });
}

interface DeleteResponseBody {
  actions?: { family?: string; status?: string; method?: string | null; url?: string | null }[];
  connection_id?: string;
  deleted?: boolean;
  deleted_record_count?: number;
  deleted_stream_count?: number;
  device_refs_cleared?: number;
  error?: { code?: string; type?: string; message?: string; retry_with?: string };
  object?: string;
  schedule_deleted?: boolean;
  [key: string]: unknown;
}

function deleteBody(result: JsonResult): DeleteResponseBody {
  return result.body as DeleteResponseBody;
}

interface AuditDeleteData {
  deletion_summary?: { deleted_record_count?: number; schedule_deleted?: boolean };
  error?: { code?: string; http_status?: number };
  operation?: string;
  selector?: string;
}

function auditData(event: SpineEventRecord): AuditDeleteData {
  return (event.data ?? {}) as AuditDeleteData;
}

function findDeleteAuditEvent(resp: Response): SpineEventRecord {
  const traceId = resp.headers.get("PDPP-Reference-Trace-Id");
  assert.ok(traceId?.startsWith("trc_"), "delete response should carry an audit trace id");
  assert.ok(traceId, "expected a trace id");
  const page = listSpineEventsPage("trace", traceId, { subjectId: OWNER_SUBJECT_ID, limit: 20 });
  const event = page.events.find((entry) => entry.event_type === "owner_agent.connection.delete");
  assert.ok(event, "expected owner-agent delete audit event");
  assert.equal(event.request_id, resp.headers.get("Request-Id"));
  assert.equal(event.token_id, null, "audit event must not store bearer tokens");
  const serialized = JSON.stringify(event);
  assert.ok(!TOP_LEVEL_REGEX_1.test(serialized), "audit must not carry a bearer token");
  assert.ok(!serialized.includes("access_token"), "audit must not carry an access token");
  return event;
}

test("owner-agent delete erases a connection completely: records, history, blobs, search, attention, schedule, row", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
    const firstStream = manifest.streams[0];
    assert.ok(firstStream, "expected the manifest to declare at least one stream");
    const stream = firstStream.name;
    const cin = "cin_spotify_personal";
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: cin,
      displayName: "My Spotify",
      sourceBindingKey: "the owner@example.com",
    });

    const storageTarget = { connector_id: connectorKey, connector_instance_id: cin };
    await ingestRecord(storageTarget, { data: { id: "rec_1", name: "alpha track" }, key: "rec_1", stream });
    await ingestRecord(storageTarget, { data: { id: "rec_2", name: "beta track" }, key: "rec_2", stream });
    seedBlob({ blobId: "blob_1", connectorId: connectorKey, connectorInstanceId: cin, recordKey: "rec_1", stream });
    seedAttention({ attentionId: "att_1", connectorId: connectorKey, connectorInstanceId: cin });
    seedLexical({ connectorId: connectorKey, connectorInstanceId: cin, recordKey: "rec_1", stream });
    seedSchedule(cin, connectorKey);

    // Pre-delete: every cascade table has rows for this connection.
    assert.equal(countRows("records", cin), 2, "records before");
    assert.ok(countRows("record_changes", cin) >= 2, "record_changes before");
    assert.equal(countRows("version_counter", cin), 1, "version_counter before");
    assert.equal(countRows("blobs", cin), 1, "blobs before");
    assert.equal(countRows("blob_bindings", cin), 1, "blob_bindings before");
    assert.equal(countRows("connector_attention_records", cin), 1, "attention before");
    assert.ok(countLexical(cin) >= 1, "lexical index before");
    assert.equal(scheduleRowCount(cin), 1, "schedule before");

    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connections/${cin}`);
    assert.equal(del.status, 200);
    const delBody = deleteBody(del);
    assert.equal(delBody.object, "owner_connection_delete");
    assert.equal(delBody.connection_id, cin);
    assert.equal(delBody.deleted, true);
    assert.equal(delBody.deleted_record_count, 2);
    assert.equal(delBody.deleted_stream_count, 1);
    assert.equal(delBody.schedule_deleted, true);

    // Post-delete: every cascade table is empty for this connection, and the
    // connector_instances row is gone.
    assert.equal(countRows("records", cin), 0, "records erased");
    assert.equal(countRows("record_changes", cin), 0, "record_changes erased");
    assert.equal(countRows("version_counter", cin), 0, "version_counter erased");
    assert.equal(countRows("blobs", cin), 0, "blobs erased");
    assert.equal(countRows("blob_bindings", cin), 0, "blob_bindings erased");
    assert.equal(countRows("connector_attention_records", cin), 0, "attention erased");
    assert.equal(countLexical(cin), 0, "lexical index erased");
    assert.equal(scheduleRowCount(cin), 0, "schedule erased");
    assert.equal(getInstance(cin), null, "connector_instances row gone");

    const audit = findDeleteAuditEvent(del.resp);
    assert.equal(audit.actor_type, "owner_agent");
    assert.equal(audit.object_id, cin);
    assert.equal(audit.status, "succeeded");
    const auditDataValue = auditData(audit);
    assert.equal(auditDataValue.operation, "delete");
    assert.equal(auditDataValue.selector, "connection_id");
    assert.equal(auditDataValue.deletion_summary?.deleted_record_count, 2);
    assert.equal(auditDataValue.deletion_summary?.schedule_deleted, true);
  });
});

test("owner-agent delete removes revoked Gmail data without deleting a shared blob or sibling duplicate", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const gmailManifestEntry = readShippedManifests().find((candidate) => candidate.file === "gmail.json");
    if (!gmailManifestEntry) {
      throw new Error("no polyfill manifest found for gmail.json");
    }
    const manifest = gmailManifestEntry.manifest as ReferenceManifest;
    const registeredManifest = await registerConnector(asUrl, manifest);
    const connectorKey = canonicalConnectorKey(registeredManifest.connector_id);
    assert.ok(connectorKey, "expected a canonical Gmail connector key");
    // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
    const firstStream = registeredManifest.streams[0];
    assert.ok(firstStream, "expected the Gmail manifest to declare at least one stream");
    const stream = firstStream.name;
    const target = "cin_gmail_primary";
    const sibling = "cin_gmail_duplicate";
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: target,
      displayName: "Gmail primary",
      sourceBindingKey: "primary@example.test",
      status: "revoked",
    });
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: sibling,
      displayName: "Gmail duplicate",
      sourceBindingKey: "duplicate@example.test",
    });
    seedSharedGmailFixture({
      connectorId: connectorKey,
      siblingConnectionId: sibling,
      stream,
      targetConnectionId: target,
    });

    const blobCount = (blobId: string): number =>
      (getDb().prepare("SELECT COUNT(*) AS n FROM blobs WHERE blob_id = ?").get(blobId) as { n: number }).n;
    assert.equal(countRows("blob_bindings", target), 2, "target has shared and target-only bindings before");
    assert.equal(countRows("blob_bindings", sibling), 1, "sibling shares the content-addressed blob before");
    assert.equal(blobCount("blob_gmail_shared"), 1, "shared Gmail blob exists before");
    assert.equal(blobCount("blob_gmail_target_only"), 1, "target-only Gmail blob exists before");

    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connections/${target}`);
    assert.equal(del.status, 200);
    assert.equal(deleteBody(del).deleted_record_count, 1);

    assert.equal(getInstance(target), null, "revoked target connection is deleted");
    assert.equal(countRows("records", target), 0, "target Gmail records erased");
    assert.equal(countRows("record_changes", target), 0, "target Gmail history erased");
    assert.equal(countRows("version_counter", target), 0, "target Gmail version state erased");
    assert.equal(countRows("blob_bindings", target), 0, "target Gmail blob bindings erased");
    assert.equal(countRows("connector_summary_evidence", target), 0, "target summary evidence erased");
    assert.equal(blobCount("blob_gmail_target_only"), 0, "unreferenced target blob erased");

    assert.equal(getInstance(sibling)?.status, "active", "sibling connection remains active");
    assert.equal(countRows("records", sibling), 1, "sibling Gmail record remains");
    assert.equal(countRows("blob_bindings", sibling), 1, "sibling Gmail binding remains");
    assert.equal(countRows("connector_summary_evidence", sibling), 1, "sibling summary evidence remains");
    assert.equal(blobCount("blob_gmail_shared"), 1, "shared blob remains for sibling");
  });
});

test("shared-blob connection deletion rolls back the full SQLite cascade after the record purge", async () => {
  await withServer(async ({ asUrl }) => {
    const gmailManifestEntry = readShippedManifests().find((candidate) => candidate.file === "gmail.json");
    if (!gmailManifestEntry) {
      throw new Error("no polyfill manifest found for gmail.json");
    }
    const manifest = gmailManifestEntry.manifest as ReferenceManifest;
    const registeredManifest = await registerConnector(asUrl, manifest);
    const connectorKey = canonicalConnectorKey(registeredManifest.connector_id);
    assert.ok(connectorKey, "expected a canonical Gmail connector key");
    // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
    const firstStream = registeredManifest.streams[0];
    assert.ok(firstStream, "expected the Gmail manifest to declare at least one stream");
    const target = "cin_gmail_rollback_target";
    const sibling = "cin_gmail_rollback_sibling";
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: target,
      displayName: "Gmail rollback target",
      sourceBindingKey: "rollback-target@example.test",
      status: "revoked",
    });
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: sibling,
      displayName: "Gmail rollback sibling",
      sourceBindingKey: "rollback-sibling@example.test",
    });
    seedSharedGmailFixture({
      connectorId: connectorKey,
      siblingConnectionId: sibling,
      stream: firstStream.name,
      targetConnectionId: target,
    });

    const store = createSqliteConnectorInstanceStore();
    await assert.rejects(
      () =>
        store.deleteConnection(target, {
          now: NOW,
          ownerSubjectId: OWNER_SUBJECT_ID,
          purge: {
            deleteRecordRejectionsPostgres: (): Promise<number> => {
              throw new Error(
                "unreachable: the SQLite connection-purge path never calls deleteRecordRejectionsPostgres"
              );
            },
            deleteRecordRejectionsSqlite: () => 0,
            deleteRecordRowsPostgres: (): Promise<number> => {
              throw new Error("unreachable: the SQLite connection-purge path never calls deleteRecordRowsPostgres");
            },
            deleteRecordRowsSqlite: (id: string) => {
              const deleted = deleteConnectionRecordRowsSqlite(id);
              assert.equal(countRows("records", id), 0, "record purge ran before injected later failure");
              throw new Error(`injected post-purge failure after ${deleted} records`);
            },
            enumerateStreams: async () => ({
              connectorId: connectorKey,
              connectorInstanceId: target,
              streams: [firstStream.name],
            }),
            teardownProjection: () => Promise.resolve(),
          },
        }),
      POST_PURGE_FAILURE
    );

    // The record purge and terminal row delete share one transaction. The
    // injected failure therefore restores the target data, evidence, shared
    // blob, and sibling rows instead of leaving a half-deleted connection.
    assert.ok(getInstance(target), "target instance survives rollback");
    assert.equal(countRows("records", target), 1, "target records restored");
    assert.equal(countRows("record_changes", target), 1, "target history restored");
    assert.equal(countRows("blob_bindings", target), 2, "target bindings restored");
    assert.equal(countRows("connector_summary_evidence", target), 1, "target evidence restored");
    assert.equal(countRows("records", sibling), 1, "sibling records remain after rollback");
    assert.equal(countRows("blob_bindings", sibling), 1, "sibling binding remains after rollback");
    assert.equal(
      (getDb().prepare("SELECT COUNT(*) AS n FROM blobs").get() as { n: number }).n,
      2,
      "shared and target-only blobs both survive rollback"
    );
  });
});

test("owner-agent delete does not over-reach: a sibling connection of the same connector stays intact (I1)", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
    const firstStream = manifest.streams[0];
    assert.ok(firstStream, "expected the manifest to declare at least one stream");
    const stream = firstStream.name;
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_a",
      displayName: "A",
      sourceBindingKey: "a@example.com",
    });
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_b",
      displayName: "B",
      sourceBindingKey: "b@example.com",
    });
    await ingestRecord(
      { connector_id: connectorKey, connector_instance_id: "cin_a" },
      { data: { id: "a1" }, key: "a1", stream }
    );
    await ingestRecord(
      { connector_id: connectorKey, connector_instance_id: "cin_b" },
      { data: { id: "b1" }, key: "b1", stream }
    );

    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, "/v1/owner/connections/cin_a");
    assert.equal(del.status, 200);

    // cin_a gone; cin_b fully intact and still collectable.
    assert.equal(getInstance("cin_a"), null);
    assert.equal(countRows("records", "cin_a"), 0);
    const sibling = getInstance("cin_b");
    assert.ok(sibling, "expected the sibling connection to still exist");
    assert.equal(sibling.status, "active", "sibling row intact");
    assert.equal(countRows("records", "cin_b"), 1, "sibling records intact");
    await ingestRecord(
      { connector_id: connectorKey, connector_instance_id: "cin_b" },
      { data: { id: "b2" }, key: "b2", stream }
    );
    assert.equal(countRows("records", "cin_b"), 2, "sibling still collectable");
  });
});

test("owner-agent delete clears the device back-reference but preserves the device edge and sibling on the same device", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_dev_a",
      displayName: "Dev A",
      sourceBindingKey: "da",
      sourceKind: "local_device",
    });
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_dev_b",
      displayName: "Dev B",
      sourceBindingKey: "db",
      sourceKind: "local_device",
    });
    seedDeviceSourceInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_dev_a",
      deviceId: "dev_1",
      localBindingId: "lb_a",
      sourceInstanceId: "dsi_a",
    });
    seedDeviceSourceInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_dev_b",
      deviceId: "dev_1",
      localBindingId: "lb_b",
      sourceInstanceId: "dsi_b",
    });

    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, "/v1/owner/connections/cin_dev_a");
    assert.equal(del.status, 200);
    assert.equal(deleteBody(del).device_refs_cleared, 1, "one device back-ref cleared");

    // dsi_a's back-reference is cleared (null) but the device-edge row survives.
    const dsiA = getSourceInstance("dsi_a");
    assert.ok(dsiA, "device source-instance row survives delete");
    assert.equal(dsiA.connector_instance_id, null, "back-reference cleared to null");
    // The sibling on the same device is fully untouched.
    const dsiB = getSourceInstance("dsi_b");
    assert.ok(dsiB, "sibling device source-instance row survives delete");
    assert.equal(dsiB.connector_instance_id, "cin_dev_b", "sibling back-ref untouched");
    assert.equal(getInstance("cin_dev_b")?.status, "active", "sibling connection intact");
    // The device exporter row itself is not deleted/revoked.
    const device = getDb().prepare("SELECT status FROM device_exporters WHERE device_id = ?").get("dev_1") as
      | { status: string }
      | undefined;
    assert.equal(device?.status, "active", "device enrollment not revoked by connection delete");
  });
});

test("owner-agent delete refuses while an active run lease exists (I7) and erases nothing", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
    const firstStream = manifest.streams[0];
    assert.ok(firstStream, "expected the manifest to declare at least one stream");
    const stream = firstStream.name;
    const cin = "cin_running";
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: cin,
      displayName: "Running",
      sourceBindingKey: "r@example.com",
    });
    await ingestRecord(
      { connector_id: connectorKey, connector_instance_id: cin },
      { data: { id: "r1" }, key: "r1", stream }
    );
    seedActiveRun(cin, connectorKey);

    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connections/${cin}`);
    assert.equal(del.status, 409);
    assert.equal(deleteBody(del).error?.code, "connection_run_active");
    assert.equal(
      (deleteBody(del).error as Record<string, unknown> | undefined)?.active_run_id,
      "run_cin_running",
      "the refusal names the in-flight run so the console can cancel it"
    );

    // Nothing erased: row, records, and the active-run lease all survive.
    assert.equal(getInstance(cin)?.status, "active", "row survives refused delete");
    assert.equal(countRows("records", cin), 1, "records survive refused delete");
    assert.equal(activeRunRowCount(cin), 1, "active-run lease untouched");

    const audit = findDeleteAuditEvent(del.resp);
    assert.equal(audit.status, "failed");
    assert.equal(auditData(audit).error?.code, "connection_run_active");
    assert.equal(auditData(audit).error?.http_status, 409);
  });
});

// Points the local browser-profile purge at a throwaway root for one test.
async function withProfileRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const previous = process.env.PDPP_BROWSER_PROFILE_ROOT;
  const root = mkdtempSync(join(tmpdir(), "pdpp-profile-purge-"));
  process.env.PDPP_BROWSER_PROFILE_ROOT = root;
  try {
    await fn(root);
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_BROWSER_PROFILE_ROOT;
    } else {
      process.env.PDPP_BROWSER_PROFILE_ROOT = previous;
    }
    rmSync(root, { force: true, recursive: true });
  }
}

function seedProfileDir(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "Default"), { recursive: true });
  writeFileSync(join(dir, "Default", "Cookies"), "session-cookie-fixture");
  return dir;
}

function seedConnectorState(connectorId: string, connectorInstanceId: string, stream: string): void {
  getDb()
    .prepare(
      "INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at) VALUES(?, ?, ?, ?, ?)"
    )
    .run(connectorId, connectorInstanceId, stream, JSON.stringify({ cursor: "2026-05-30" }), NOW);
  getDb()
    .prepare(
      "INSERT INTO grant_connector_state(grant_id, connector_id, connector_instance_id, stream, state_json, updated_at) VALUES(?, ?, ?, ?, ?, ?)"
    )
    .run("grt_fixture", connectorId, connectorInstanceId, stream, JSON.stringify({ cursor: "2026-05-30" }), NOW);
}

function countTombstones(connectorInstanceId: string): number {
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM connector_instance_tombstones WHERE connector_instance_id = ?")
      .get(connectorInstanceId) as { n: number }
  ).n;
}

test("owner-agent delete erases a default-account connection (I6): records, cursor, attention, browser profile; tombstone blocks implicit re-creation", async () => {
  await withProfileRoot(async (profileRoot) => {
    await withServer(async ({ asUrl, rsUrl }) => {
      const manifest = await registerConnector(asUrl, loadReferenceManifest("github"));
      const connectorKey = canonicalConnectorKey(manifest.connector_id);
      assert.ok(connectorKey, "expected a canonical connector key");
      const stream = manifest.streams[0]?.name;
      assert.ok(stream, "expected the manifest to declare at least one stream");
      const store = createSqliteConnectorInstanceStore();
      const defaultId = makeDefaultAccountConnectorInstanceId(OWNER_SUBJECT_ID, connectorKey);
      await store.ensureDefaultAccountConnection({
        connectorId: connectorKey,
        displayName: manifest.display_name || connectorKey,
        now: NOW,
        ownerSubjectId: OWNER_SUBJECT_ID,
      });
      assert.equal(getInstance(defaultId)?.status, "active");

      const storageTarget = { connector_id: connectorKey, connector_instance_id: defaultId };
      await ingestRecord(storageTarget, { data: { id: "rec_1", name: "alpha" }, key: "rec_1", stream });
      seedAttention({ attentionId: "att_default", connectorId: connectorKey, connectorInstanceId: defaultId });
      seedConnectorState(connectorKey, defaultId, stream);
      seedSchedule(defaultId, connectorKey);
      const profileDir = seedProfileDir(profileRoot, `github__${defaultId}`);
      const siblingProfileDir = seedProfileDir(profileRoot, "github__cin_other_connection");
      assert.equal(countRows("records", defaultId), 1, "records before");
      assert.equal(countRows("connector_state", defaultId), 1, "cursor before");
      assert.equal(countRows("grant_connector_state", defaultId), 1, "grant cursor before");
      assert.equal(countRows("connector_attention_records", defaultId), 1, "attention before");

      const ownerToken = await issueOwnerToken(asUrl);
      const del = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connections/${defaultId}`);
      assert.equal(del.status, 200, JSON.stringify(del.body));
      const body = deleteBody(del);
      assert.equal(body.deleted, true);
      assert.equal(body.deleted_record_count, 1);
      assert.deepEqual(body.profile_purge, { removed: 1, status: "purged", target: "local" });

      assert.equal(getInstance(defaultId), null, "connector_instances row gone");
      assert.equal(countRows("records", defaultId), 0, "records erased");
      assert.equal(countRows("connector_state", defaultId), 0, "cursor erased");
      assert.equal(countRows("grant_connector_state", defaultId), 0, "grant cursor erased");
      assert.equal(countRows("connector_attention_records", defaultId), 0, "attention erased");
      assert.equal(scheduleRowCount(defaultId), 0, "schedule erased");
      assert.equal(countTombstones(defaultId), 1, "tombstone written");
      assert.equal(existsSync(profileDir), false, "the connection's browser profile is removed");
      assert.equal(existsSync(siblingProfileDir), true, "another connection's profile is untouched");

      const audit = findDeleteAuditEvent(del.resp);
      assert.equal(audit.status, "succeeded");
      assert.deepEqual((audit.data as Record<string, unknown>).profile_purge, {
        removed: 1,
        status: "purged",
        target: "local",
      });

      // Implicit materialization (scheduler / ingest) must not bring it back.
      await assert.rejects(
        async () =>
          await store.ensureDefaultAccountConnection({
            connectorId: connectorKey,
            now: NOW,
            ownerSubjectId: OWNER_SUBJECT_ID,
          }),
        (err: unknown) => (err as { code?: string }).code === "connection_tombstoned"
      );
      assert.equal(getInstance(defaultId), null, "no silent re-creation");
    });
  });
});

test("an explicit owner re-connect after a default-account delete re-creates the connection with an empty cursor", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("github"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    const stream = manifest.streams[0]?.name;
    assert.ok(stream, "expected the manifest to declare at least one stream");
    const store = createSqliteConnectorInstanceStore();
    const defaultId = makeDefaultAccountConnectorInstanceId(OWNER_SUBJECT_ID, connectorKey);
    await store.ensureDefaultAccountConnection({ connectorId: connectorKey, now: NOW, ownerSubjectId: OWNER_SUBJECT_ID });
    seedConnectorState(connectorKey, defaultId, stream);

    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connections/${defaultId}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));

    // The explicit connect path (POST /_ref/connectors/:id/run) clears the
    // tombstone, then materializes the default account again.
    assert.equal(
      store.clearDefaultAccountTombstone({ connectorId: connectorKey, ownerSubjectId: OWNER_SUBJECT_ID }),
      true
    );
    assert.equal(countTombstones(defaultId), 0);
    const readded = await store.ensureDefaultAccountConnection({
      connectorId: connectorKey,
      now: NOW,
      ownerSubjectId: OWNER_SUBJECT_ID,
    });
    assert.equal(readded.connectorInstanceId, defaultId, "same deterministic id");
    assert.equal(readded.status, "active");
    assert.equal(countRows("connector_state", defaultId), 0, "the re-added source starts with no cursor (full backfill)");
    assert.equal(
      store.clearDefaultAccountTombstone({ connectorId: connectorKey, ownerSubjectId: OWNER_SUBJECT_ID }),
      false,
      "clearing is idempotent"
    );
  });
});

test("owner-agent revoke purges the connection's browser profile and keeps its records", async () => {
  await withProfileRoot(async (profileRoot) => {
    await withServer(async ({ asUrl, rsUrl }) => {
      const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
      const connectorKey = canonicalConnectorKey(manifest.connector_id);
      assert.ok(connectorKey, "expected a canonical connector key");
      const stream = manifest.streams[0]?.name;
      assert.ok(stream);
      const cin = "cin_revoke_profile";
      await seedInstance({ connectorId: connectorKey, connectorInstanceId: cin, displayName: "R", sourceBindingKey: "r@x" });
      await ingestRecord(
        { connector_id: connectorKey, connector_instance_id: cin },
        { data: { id: "rec_1", name: "kept" }, key: "rec_1", stream }
      );
      const profileDir = seedProfileDir(profileRoot, `spotify__${cin}`);

      const ownerToken = await issueOwnerToken(asUrl);
      const revoke = await fetchJson(`${rsUrl}/v1/owner/connections/${cin}/revoke`, {
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
      assert.deepEqual((revoke.body as Record<string, unknown>).profile_purge, {
        removed: 1,
        status: "purged",
        target: "local",
      });
      assert.equal(existsSync(profileDir), false, "browser profile removed on revoke");
      assert.equal(getInstance(cin)?.status, "revoked");
      assert.equal(countRows("records", cin), 1, "revoke keeps records");
    });
  });
});

// A live stand-in for the browser that holds a profile: SingletonLock names
// this host and the child's pid, exactly as Chromium writes it.
async function withLiveBrowserLock(profileDir: string, fn: (stop: () => Promise<void>) => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  symlinkSync(`${hostname()}-${child.pid}`, join(profileDir, "SingletonLock"));
  const stop = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  try {
    await fn(stop);
  } finally {
    await stop();
  }
}

function purgeOf(result: JsonResult): Record<string, unknown> | undefined {
  return (result.body as { profile_purge?: Record<string, unknown> } | null)?.profile_purge;
}

async function retryPurge(asUrl: string, connectionId: string): Promise<JsonResult> {
  return await fetchJson(`${asUrl}/_ref/connections/${encodeURIComponent(connectionId)}/browser-profile/purge`, {
    method: "POST",
  });
}

test("a delete that finds a live browser reports the failed purge; the retry route removes the session after the run ends", async () => {
  await withProfileRoot(async (profileRoot) => {
    await withServer(async ({ asUrl }) => {
      await registerConnector(asUrl, loadReferenceManifest("spotify"));
      const cin = "cin_purge_live";
      await seedInstance({ connectorId: "spotify", connectorInstanceId: cin, displayName: "L", sourceBindingKey: "l@x" });
      const profileDir = seedProfileDir(profileRoot, `spotify__${cin}`);

      await withLiveBrowserLock(profileDir, async (stopBrowser) => {
        const del = await fetchJson(`${asUrl}/_ref/connections/${cin}`, { method: "DELETE" });
        assert.equal(del.status, 200, JSON.stringify(del.body));
        assert.equal(purgeOf(del)?.status, "failed");
        assert.equal(purgeOf(del)?.error_code, "profile_purge_in_use");
        assert.doesNotMatch(String(purgeOf(del)?.message), /again/, "the owner is not told to remove again");
        assert.equal(existsSync(join(profileDir, "Default", "Cookies")), true, "the live session is left alone");
        assert.equal(getInstance(cin), null, "the delete itself committed");

        const whileRunning = await retryPurge(asUrl, cin);
        assert.equal(whileRunning.status, 200, JSON.stringify(whileRunning.body));
        assert.equal(purgeOf(whileRunning)?.error_code, "profile_purge_in_use");

        await stopBrowser();
        const afterRun = await retryPurge(asUrl, cin);
        assert.equal(afterRun.status, 200, JSON.stringify(afterRun.body));
        assert.deepEqual(purgeOf(afterRun), { removed: 1, status: "purged", target: "local" });
        assert.equal(existsSync(profileDir), false, "the retry removed the saved session");
      });

      const again = await retryPurge(asUrl, cin);
      assert.deepEqual(purgeOf(again), { status: "absent", target: "local" });
    });
  });
});

// The owner's test on the RI (Core) path: two accounts of one connector each
// keep their own browser profile, and deleting one leaves the other signed in.
test("deleting one of two connections of a connector removes only its profile; the other still launches on its own", async () => {
  await withProfileRoot(async (profileRoot) => {
    await withServer(async ({ asUrl }) => {
      await registerConnector(asUrl, loadReferenceManifest("spotify"));
      await seedInstance({ connectorId: "spotify", connectorInstanceId: "cin_acct_a", displayName: "A", sourceBindingKey: "a@x" });
      await seedInstance({ connectorId: "spotify", connectorInstanceId: "cin_acct_b", displayName: "B", sourceBindingKey: "b@x" });
      const dirA = seedProfileDir(profileRoot, "spotify__cin_acct_a");
      const dirB = seedProfileDir(profileRoot, "spotify__cin_acct_b");
      writeFileSync(join(dirB, "pdpp-session-marker"), "account-b");

      const del = await fetchJson(`${asUrl}/_ref/connections/cin_acct_a`, { method: "DELETE" });

      assert.equal(del.status, 200, JSON.stringify(del.body));
      assert.deepEqual(purgeOf(del), { removed: 1, status: "purged", target: "local" });
      assert.equal(existsSync(dirA), false, "the deleted account's profile is gone");
      assert.equal(readFileSync(join(dirB, "Default", "Cookies"), "utf8"), "session-cookie-fixture");

      // The connector runtime names a connection's profile
      // `<profileName>__<connectionId>`; launching it for account B reuses B's
      // surviving directory.
      const { acquireIsolatedBrowser } = await import("@pdpp/polyfill-connectors/browser-launch");
      const browser = await acquireIsolatedBrowser({ headless: true, profileName: "spotify__cin_acct_b" });
      try {
        const page = await browser.context.newPage();
        await page.goto("data:text/html,account-b");
        assert.equal(readFileSync(join(dirB, "pdpp-session-marker"), "utf8"), "account-b");
        assert.ok(
          readdirSync(join(dirB, "Default")).length > 1,
          "Chromium wrote its profile into account B's own directory"
        );
        assert.deepEqual(readdirSync(profileRoot), ["spotify__cin_acct_b"]);
      } finally {
        await browser.release();
      }
      assert.equal(existsSync(dirA), false, "launching B does not recreate A's profile");
    });
  });
});

test("a revoke during a run keeps the profile (no lock needed) and the retry purges it once the run ends", async () => {
  await withProfileRoot(async (profileRoot) => {
    await withServer(async ({ asUrl }) => {
      await registerConnector(asUrl, loadReferenceManifest("spotify"));
      const cin = "cin_purge_headless";
      await seedInstance({ connectorId: "spotify", connectorInstanceId: cin, displayName: "H", sourceBindingKey: "h@x" });
      const profileDir = seedProfileDir(profileRoot, `spotify__${cin}`);
      seedActiveRun(cin, "spotify");

      const revoke = await fetchJson(`${asUrl}/_ref/connections/${cin}/revoke`, { method: "POST" });
      assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
      assert.equal(purgeOf(revoke)?.error_code, "profile_purge_in_use");
      assert.equal(existsSync(join(profileDir, "Default", "Cookies")), true, "the running browser keeps its profile");

      getDb().prepare("DELETE FROM controller_active_runs WHERE connector_instance_id = ?").run(cin);
      const retry = await retryPurge(asUrl, cin);
      assert.deepEqual(purgeOf(retry), { removed: 1, status: "purged", target: "local" });
      assert.equal(existsSync(profileDir), false);
    });
  });
});

test("a delete clears a dangling SingletonLock left by a dead browser and removes the session", async () => {
  await withProfileRoot(async (profileRoot) => {
    await withServer(async ({ asUrl }) => {
      await registerConnector(asUrl, loadReferenceManifest("spotify"));
      const cin = "cin_purge_stale";
      await seedInstance({ connectorId: "spotify", connectorInstanceId: cin, displayName: "S", sourceBindingKey: "s@x" });
      const profileDir = seedProfileDir(profileRoot, `spotify__${cin}`);
      symlinkSync("somehost-99999", join(profileDir, "SingletonLock"));

      const del = await fetchJson(`${asUrl}/_ref/connections/${cin}`, { method: "DELETE" });

      assert.equal(del.status, 200, JSON.stringify(del.body));
      assert.deepEqual(purgeOf(del), { removed: 1, status: "purged", target: "local" });
      assert.equal(existsSync(profileDir), false);
    });
  });
});

test("the purge retry accepts a revoked connection and refuses an active, unknown, or foreign one", async () => {
  await withProfileRoot(async (profileRoot) => {
    await withServer(async ({ asUrl }) => {
      await registerConnector(asUrl, loadReferenceManifest("spotify"));
      const revokedId = "cin_purge_revoked";
      await seedInstance({
        connectorId: "spotify",
        connectorInstanceId: revokedId,
        displayName: "R",
        sourceBindingKey: "r@x",
      });
      const profileDir = seedProfileDir(profileRoot, `spotify__${revokedId}`);
      await withLiveBrowserLock(profileDir, async (stopBrowser) => {
        const revoke = await fetchJson(`${asUrl}/_ref/connections/${revokedId}/revoke`, { method: "POST" });
        assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
        assert.equal(purgeOf(revoke)?.error_code, "profile_purge_in_use");
        await stopBrowser();
        const retry = await retryPurge(asUrl, revokedId);
        assert.deepEqual(purgeOf(retry), { removed: 1, status: "purged", target: "local" });
        assert.equal(existsSync(profileDir), false);
      });

      const activeId = "cin_purge_active";
      await seedInstance({ connectorId: "spotify", connectorInstanceId: activeId, displayName: "A", sourceBindingKey: "a@x" });
      const activeProfile = seedProfileDir(profileRoot, `spotify__${activeId}`);
      const active = await retryPurge(asUrl, activeId);
      assert.equal(active.status, 409, JSON.stringify(active.body));
      assert.equal((active.body as { error?: { code?: string } }).error?.code, "connection_not_removed");
      assert.equal(existsSync(activeProfile), true, "an active connection keeps its session");

      const unknown = await retryPurge(asUrl, "cin_never_existed");
      assert.equal(unknown.status, 404);

      const foreignId = "cin_purge_foreign";
      await seedInstance({
        connectorId: "spotify",
        connectorInstanceId: foreignId,
        displayName: "F",
        ownerSubjectId: "owner_other",
        sourceBindingKey: "f@x",
        status: "revoked",
      });
      const foreignProfile = seedProfileDir(profileRoot, `spotify__${foreignId}`);
      const foreign = await retryPurge(asUrl, foreignId);
      assert.equal(foreign.status, 404, "another owner's connection is not found");
      assert.equal(existsSync(foreignProfile), true);
    });
  });
});

async function withFakeDesktopHost(
  fn: (requests: { method: string; url: string; authorization: string }[]) => Promise<void>
): Promise<void> {
  const requests: { method: string; url: string; authorization: string }[] = [];
  const host = createServer((req: IncomingMessage, res) => {
    requests.push({ authorization: req.headers.authorization ?? "", method: req.method ?? "", url: req.url ?? "" });
    res.statusCode = 204;
    res.end();
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  const address = host.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const keys = ["PDPP_BROWSER_SURFACE_MODE", "PDPP_BROWSER_SURFACE_HOST_ENDPOINT", "PDPP_BROWSER_SURFACE_HOST_TOKEN"];
  const previous = keys.map((key) => process.env[key]);
  process.env.PDPP_BROWSER_SURFACE_MODE = "host";
  process.env.PDPP_BROWSER_SURFACE_HOST_ENDPOINT = `http://127.0.0.1:${port}`;
  process.env.PDPP_BROWSER_SURFACE_HOST_TOKEN = "host-token-fixture";
  try {
    await fn(requests);
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    });
    host.closeAllConnections();
    await new Promise((resolve) => host.close(resolve));
  }
}

test("in desktop host mode a delete resets only that connection's host profile", async () => {
  await withFakeDesktopHost(async (hostRequests) => {
    await withServer(async ({ asUrl }) => {
      await registerConnector(asUrl, loadReferenceManifest("spotify"));
      await seedInstance({ connectorId: "spotify", connectorInstanceId: "cin_host_a", displayName: "A", sourceBindingKey: "a@x" });
      await seedInstance({ connectorId: "spotify", connectorInstanceId: "cin_host_b", displayName: "B", sourceBindingKey: "b@x" });

      const first = await fetchJson(`${asUrl}/_ref/connections/cin_host_a`, { method: "DELETE" });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.deepEqual(purgeOf(first), { removed: 1, status: "purged", target: "host" });

      const second = await fetchJson(`${asUrl}/_ref/connections/cin_host_b/revoke`, { method: "POST" });
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.deepEqual(purgeOf(second), { removed: 1, status: "purged", target: "host" });
      assert.deepEqual(hostRequests, [
        {
          authorization: "Bearer host-token-fixture",
          method: "DELETE",
          url: "/browser-surface/profiles/spotify/cin_host_a",
        },
        {
          authorization: "Bearer host-token-fixture",
          method: "DELETE",
          url: "/browser-surface/profiles/spotify/cin_host_b",
        },
      ]);
    });
  });
});

test("owner-agent delete is idempotent-by-typed-error: first 200, second 404 connector_instance_not_found (I4)", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    const cin = "cin_once";
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: cin,
      displayName: "Once",
      sourceBindingKey: "o@example.com",
    });
    const ownerToken = await issueOwnerToken(asUrl);

    const first = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connections/${cin}`);
    assert.equal(first.status, 200);

    const second = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connections/${cin}`);
    assert.equal(second.status, 404);
    assert.equal(deleteBody(second).error?.code, "connector_instance_not_found");
  });
});

test("owner-agent delete on an unknown connection_id returns a typed 404 (I5)", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const ownerToken = await issueOwnerToken(asUrl);
    const {
      status,
      body: rawBody,
      resp,
    } = await deleteConnection(rsUrl, ownerToken, "/v1/owner/connections/cin_missing");
    const body = rawBody as DeleteResponseBody;
    assert.equal(status, 404);
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.code, "connector_instance_not_found");
    const audit = findDeleteAuditEvent(resp);
    assert.equal(audit.status, "failed");
    assert.equal(audit.object_id, "cin_missing");
  });
});

test("owner-agent delete cannot cross owners (foreign connection is not found and not erased) (I5)", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_foreign",
      displayName: "Foreign",
      ownerSubjectId: OTHER_SUBJECT_ID,
      sourceBindingKey: "f@example.com",
    });
    const ownerToken = await issueOwnerToken(asUrl);
    const { status, body: rawBody } = await deleteConnection(rsUrl, ownerToken, "/v1/owner/connections/cin_foreign");
    const body = rawBody as DeleteResponseBody;
    assert.equal(status, 404);
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.code, "connector_instance_not_found");
    // The foreign connection still exists.
    assert.equal(getInstance("cin_foreign")?.status, "active", "foreign connection not erased");
  });
});

test("owner-agent connector-only delete auto-selects the single active connection", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_solo",
      displayName: "Solo",
      sourceBindingKey: "s@example.com",
    });
    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connectors/${encodeURIComponent(connectorKey)}`);
    assert.equal(del.status, 200);
    assert.equal(deleteBody(del).connection_id, "cin_solo");
    assert.equal(getInstance("cin_solo"), null);
    const audit = findDeleteAuditEvent(del.resp);
    assert.equal(auditData(audit).selector, "connector_id");
  });
});

test("owner-agent connector-only delete rejects two active connections with typed ambiguous_connection", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_x",
      displayName: "X",
      sourceBindingKey: "x@example.com",
    });
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_y",
      displayName: "Y",
      sourceBindingKey: "y@example.com",
    });
    const ownerToken = await issueOwnerToken(asUrl);
    const { status, body: rawBody } = await deleteConnection(
      rsUrl,
      ownerToken,
      `/v1/owner/connectors/${encodeURIComponent(connectorKey)}`
    );
    const body = rawBody as DeleteResponseBody;
    assert.equal(status, 409);
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.code, "ambiguous_connection");
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.retry_with, "connection_id");
    // Neither connection was deleted.
    assert.equal(getInstance("cin_x")?.status, "active");
    assert.equal(getInstance("cin_y")?.status, "active");
  });
});

test("owner-agent delete leaves disclosure grants untouched (I10)", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
    const firstStream = manifest.streams[0];
    assert.ok(firstStream, "expected the manifest to declare at least one stream");
    const stream = firstStream.name;
    // A non-default explicit account connection so delete is allowed while a
    // disclosure grant for the connector type exists.
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_grantable",
      displayName: "Grantable",
      sourceBindingKey: "g@example.com",
    });
    await approveClientGrant(asUrl, manifest.connector_id, stream, "cin_grantable");
    // The PAR/consent flow records a row in `grants` (status + scope + members
    // live there); delete must not touch it.
    const grantsBefore = getDb().prepare("SELECT grant_id, status FROM grants WHERE status = 'active'").all() as {
      grant_id: string;
      status: string;
    }[];
    assert.ok(grantsBefore.length >= 1, "an active disclosure grant should exist");

    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, "/v1/owner/connections/cin_grantable");
    assert.equal(del.status, 200);

    const grantsAfter = getDb().prepare("SELECT grant_id, status FROM grants WHERE status = 'active'").all() as {
      grant_id: string;
      status: string;
    }[];
    assert.deepEqual(
      // biome-ignore lint/suspicious/useArraySortCompare: fixture ordering intentionally uses lexical default sort
      grantsAfter.map((g) => g.grant_id).sort(),
      // biome-ignore lint/suspicious/useArraySortCompare: fixture ordering intentionally uses lexical default sort
      grantsBefore.map((g) => g.grant_id).sort(),
      "active disclosure grants unchanged in identity and status by connection delete"
    );
  });
});

test("owner-agent delete preserves the audit spine: prior events survive, a delete event is appended (I3)", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
    const firstStream = manifest.streams[0];
    assert.ok(firstStream, "expected the manifest to declare at least one stream");
    const stream = firstStream.name;
    const cin = "cin_audited";
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: cin,
      displayName: "Audited",
      sourceBindingKey: "au@example.com",
    });
    await ingestRecord(
      { connector_id: connectorKey, connector_instance_id: cin },
      { data: { id: "a1" }, key: "a1", stream }
    );

    const spineBefore = mustRow(
      getDb().prepare("SELECT COUNT(*) AS n FROM spine_events").get(),
      "spineBefore row exists"
    ).n;
    const ownerToken = await issueOwnerToken(asUrl);
    const del = await deleteConnection(rsUrl, ownerToken, `/v1/owner/connections/${cin}`);
    assert.equal(del.status, 200);

    const spineAfter = mustRow(
      getDb().prepare("SELECT COUNT(*) AS n FROM spine_events").get(),
      "spineAfter row exists"
    ).n;
    assert.equal(typeof spineAfter, "number");
    assert.equal(typeof spineBefore, "number");
    assert.ok(Number(spineAfter) > Number(spineBefore), "spine grew (delete event appended), never shrank");
    const deleteEvents = mustRow(
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM spine_events WHERE event_type = 'owner_agent.connection.delete'")
        .get(),
      "delete event count row exists"
    ).n;
    assert.equal(deleteEvents, 1, "exactly one delete audit event appended");
  });
});

test("owner-agent delete rejects a client grant token with 403 and audits it", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_cli",
      displayName: "Cli",
      sourceBindingKey: "c@example.com",
    });
    // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
    const firstStream = manifest.streams[0];
    assert.ok(firstStream, "expected the manifest to declare at least one stream");
    const clientToken = await approveClientGrant(asUrl, manifest.connector_id, firstStream.name, "cin_cli");

    const { status, body: rawBody, resp } = await deleteConnection(rsUrl, clientToken, "/v1/owner/connections/cin_cli");
    const body = rawBody as DeleteResponseBody;
    assert.equal(status, 403);
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.code, "permission_error");
    assert.equal(getInstance("cin_cli")?.status, "active", "client could not delete");

    const audit = findDeleteAuditEvent(resp);
    assert.equal(audit.status, "failed");
    assert.equal(audit.actor_type, "client");
    assert.equal(auditData(audit).operation, "delete");
  });
});

test("owner-agent delete rejects a request with no bearer (401)", async () => {
  await withServer(async ({ rsUrl }) => {
    const { status, body: rawBody } = await fetchJson(`${rsUrl}/v1/owner/connections/cin_any`, {
      headers: { "Content-Type": "application/json" },
      method: "DELETE",
    });
    const body = rawBody as DeleteResponseBody;
    assert.equal(status, 401);
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.type, "authentication_error");
  });
});

test("a revoked owner-agent credential cannot delete a connection (401)", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const manifest = await registerConnector(asUrl, loadReferenceManifest("spotify"));
    const connectorKey = canonicalConnectorKey(manifest.connector_id);
    assert.ok(connectorKey, "expected a canonical connector key");
    await seedInstance({
      connectorId: connectorKey,
      connectorInstanceId: "cin_dead",
      displayName: "Dead",
      sourceBindingKey: "d@example.com",
    });
    const ownerToken = await issueOwnerToken(asUrl);
    exec(referenceQueries.authTokensRevokeByClientId, [OWNER_CLIENT_ID]);
    const { status, body: rawBody } = await deleteConnection(rsUrl, ownerToken, "/v1/owner/connections/cin_dead");
    const body = rawBody as DeleteResponseBody;
    assert.equal(status, 401);
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.type, "authentication_error");
    assert.equal(getInstance("cin_dead")?.status, "active", "dead credential could not delete");
  });
});

test("/mcp continues to reject owner-agent bearers after delete control lands (I9)", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const ownerToken = await issueOwnerToken(asUrl);
    const { status, body: rawBody } = await fetchJson(`${rsUrl}/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list", params: {} }),
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    });
    const body = rawBody as DeleteResponseBody;
    assert.equal(status, 403);
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.code, "permission_error");
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.match(body?.error?.message ?? "", TOP_LEVEL_REGEX_2);
  });
});

test("owner-agent control document advertises delete_connection as supported with a DELETE URL", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const ownerToken = await issueOwnerToken(asUrl);
    const { body: rawBody } = await fetchJson(`${rsUrl}/v1/owner/control`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    const body = rawBody as DeleteResponseBody;
    const del = body.actions?.find((a) => a.family === "delete_connection");
    assert.ok(del, "delete_connection must be advertised");
    assert.equal(del.status, "supported");
    assert.equal(del.method, "DELETE");
    assert.equal(del.url, `${rsUrl}/v1/owner/connections/{connection_id}`);
  });
});
