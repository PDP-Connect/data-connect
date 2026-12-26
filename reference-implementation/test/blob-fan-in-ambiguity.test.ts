// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Route-level regression for `GET /v1/blobs/:blob_id` under multi-binding
 * (multi-connection) deployments. Pins the owner-review revision
 * (`tmp/workstreams/fan-in-branch-owner-review-report.md`) for:
 *
 *   P1: a blob_id is unique only within one instance, so every blob request
 *       names it with `instance_id`. A request without it is refused with 400
 *       `invalid_request`, an owner's too, whether one connection or several
 *       hold the blob (Core, "Get a blob").
 *
 *   P2: blob reads must respect grant-scope `streams[].instance_ids`. A
 *       grant pinned to connection A for stream S must not expose blob
 *       bytes reachable only from connection B for stream S.
 *
 * The tests drive the actual Fastify route through the public surface so a
 * regression at the route adapter (not just the helper) is caught.
 */

import { clientBlobUrl } from "./helpers/client-blob-url.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { exec, referenceQueries } from "../lib/db.ts";
import { registerConnector } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { ingestRecord } from "../server/records.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";

const CONNECTOR_ID = "spotify";
const SOURCE_ID = "https://registry.pdpp.dev/connectors/spotify";
const STREAM_A = "photos";
const STREAM_B = "videos";
const INSTANCE_A = "cin_blob_account_a";
const INSTANCE_B = "cin_blob_account_b";

const baseManifest = {
  capabilities: { human_interaction: [] },
  connector_id: SOURCE_ID,
  display_name: "Blob Fan-in Test Connector",
  protocol_version: "0.1.0",
  source: { id: SOURCE_ID, kind: "connector" },
  streams: [
    {
      consent_time_field: "received_at",
      cursor_field: "received_at",
      name: STREAM_A,
      primary_key: ["id"],
      query: { aggregations: { count: true } },
      schema: {
        properties: {
          blob_ref: {
            properties: {
              blob_id: { type: "string" },
              mime_type: { type: "string" },
              sha256: { type: "string" },
              size_bytes: { type: "integer" },
            },
            required: ["blob_id"],
            type: "object",
          },
          id: { type: "string" },
          received_at: { format: "date-time", type: "string" },
        },
        required: ["id", "received_at"],
        type: "object",
      },
      selection: { fields: true, resources: false },
      semantics: "mutable_state",
    },
    {
      consent_time_field: "received_at",
      cursor_field: "received_at",
      name: STREAM_B,
      primary_key: ["id"],
      query: { aggregations: { count: true } },
      schema: {
        properties: {
          blob_ref: {
            properties: {
              blob_id: { type: "string" },
              mime_type: { type: "string" },
              sha256: { type: "string" },
              size_bytes: { type: "integer" },
            },
            required: ["blob_id"],
            type: "object",
          },
          id: { type: "string" },
          received_at: { format: "date-time", type: "string" },
        },
        required: ["id", "received_at"],
        type: "object",
      },
      selection: { fields: true, resources: false },
      semantics: "mutable_state",
    },
  ],
  version: "1.0.0",
};

function target(instanceId: string) {
  return { connector_id: CONNECTOR_ID, connector_instance_id: instanceId };
}

async function seedInstance(instanceId: string, displayName: string, sourceBindingKey: string) {
  const store = createSqliteConnectorInstanceStore();
  const now = new Date().toISOString();
  await store.upsert({
    connectorId: CONNECTOR_ID,
    connectorInstanceId: instanceId,
    createdAt: now,
    displayName,
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    sourceBinding: { account: sourceBindingKey },
    sourceBindingKey,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}

// Insert a blob row + binding directly into the SQLite tables so we
// fully control the (connector_id, connector_instance_id, stream, record_key)
// tuples each binding references. Mirrors the columns
// `persistContentAddressedBlob` writes.
interface SeedBlobParams {
  blobId: string;
  connectorInstanceId: string;
  data: Buffer;
  mimeType: string;
  recordKey: string;
  stream: string;
}

function seedBlob({ blobId, connectorInstanceId, stream, recordKey, mimeType, data }: SeedBlobParams) {
  exec(referenceQueries.blobsInsertBlob, [
    blobId,
    CONNECTOR_ID,
    connectorInstanceId,
    stream,
    recordKey,
    mimeType,
    data.length,
    "sha256_test",
    data,
  ]);
}

interface SeedBlobBindingParams {
  blobId: string;
  connectorInstanceId: string;
  recordKey: string;
  stream: string;
}

function seedBlobBinding({ blobId, connectorInstanceId, stream, recordKey }: SeedBlobBindingParams) {
  exec(referenceQueries.blobsInsertBinding, [blobId, CONNECTOR_ID, connectorInstanceId, stream, recordKey]);
}

type TestServer = Awaited<ReturnType<typeof startServer>> & {
  asServer: { close: (cb: (err?: Error) => void) => void; closeAllConnections: () => void };
  rsServer: { close: (cb: (err?: Error) => void) => void; closeAllConnections: () => void };
};

async function issueOwnerOnlyHarness(testFn: (server: TestServer) => Promise<void>) {
  // For owner-mode blob reads the route resolves storage binding from
  // `req.query.connector_id` + optional `connector_instance_id`. For
  // grant-mode blob reads the route uses the grant's resolved storage
  // binding. We test both.
  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  })) as TestServer;
  try {
    await registerConnector(baseManifest);
    await seedInstance(INSTANCE_A, "Account A", "a@example.com");
    await seedInstance(INSTANCE_B, "Account B", "b@example.com");
    await testFn(server);
  } finally {
    server.asServer.closeAllConnections();
    server.rsServer.closeAllConnections();
    await Promise.allSettled([
      new Promise((r) => server.asServer.close(r)),
      new Promise((r) => server.rsServer.close(r)),
    ]);
  }
}

async function getOwnerToken(server: TestServer): Promise<string> {
  const asUrl = `http://localhost:${server.asPort}`;
  const clientId = "cli_longview";
  const deviceResp = await fetch(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: clientId }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const deviceText = await deviceResp.text();
  if (!deviceResp.ok) {
    throw new Error(`device_authorization failed: ${deviceResp.status} ${deviceText}`);
  }
  const device = JSON.parse(deviceText);
  await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({
      subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      user_code: device.user_code,
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const tokenResp = await fetch(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: clientId,
      device_code: device.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const tokenText = await tokenResp.text();
  if (!tokenResp.ok) {
    throw new Error(`token failed: ${tokenResp.status} ${tokenText}`);
  }
  const tokenBody = JSON.parse(tokenText);
  if (!tokenBody.access_token) {
    throw new Error(`no access_token: ${JSON.stringify(tokenBody)}`);
  }
  return tokenBody.access_token;
}

// ─── P1: every blob request names its instance ──────────────────────────────

async function assertNamesNoInstance(resp: Response): Promise<void> {
  const text = await resp.text();
  assert.equal(resp.status, 400, text);
  const { error } = JSON.parse(text) as { error: { code: string; message: string; param: string } };
  assert.equal(error.code, "invalid_request");
  assert.equal(error.param, "instance_id");
  assert.match(error.message, /read the record again/i);
}

test("GET /v1/blobs/:blob_id refuses an owner request that names no instance when two connections hold the blob", async () => {
  await issueOwnerOnlyHarness(async (server) => {
    const blobId = "blob_sha256_ambig_001";
    const sharedBytes = Buffer.from("shared-bytes");
    // Seed: the same blob_id is referenced by records under TWO different
    // connector_instance_ids, both under the same stream.
    seedBlob({
      blobId,
      connectorInstanceId: INSTANCE_A,
      data: sharedBytes,
      mimeType: "text/plain",
      recordKey: "rec-a-1",
      stream: STREAM_A,
    });
    seedBlobBinding({
      blobId,
      connectorInstanceId: INSTANCE_B,
      recordKey: "rec-b-1",
      stream: STREAM_A,
    });
    // The records themselves must reference the blob via blob_ref.
    await ingestRecord(target(INSTANCE_A), {
      data: { blob_ref: { blob_id: blobId }, id: "rec-a-1", received_at: "2026-05-19T00:00:00.000Z" },
      emitted_at: "2026-05-19T00:00:00.000Z",
      key: "rec-a-1",
      stream: STREAM_A,
    });
    await ingestRecord(target(INSTANCE_B), {
      data: { blob_ref: { blob_id: blobId }, id: "rec-b-1", received_at: "2026-05-19T00:00:00.000Z" },
      emitted_at: "2026-05-19T00:00:00.000Z",
      key: "rec-b-1",
      stream: STREAM_A,
    });

    const ownerToken = await getOwnerToken(server);
    const rsUrl = `http://localhost:${server.rsPort}`;
    const resp = await fetch(
      `${rsUrl}/v1/blobs/${encodeURIComponent(blobId)}?connector_id=${encodeURIComponent(CONNECTOR_ID)}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } }
    );
    await assertNamesNoInstance(resp);
  });
});

test("GET /v1/blobs/:blob_id?instance_id=X serves the file of the named connection", async () => {
  await issueOwnerOnlyHarness(async (server) => {
    const blobId = "blob_sha256_ambig_002";
    const sharedBytes = Buffer.from("shared-bytes-2");
    seedBlob({
      blobId,
      connectorInstanceId: INSTANCE_A,
      data: sharedBytes,
      mimeType: "text/plain",
      recordKey: "rec-a-1",
      stream: STREAM_A,
    });
    seedBlobBinding({
      blobId,
      connectorInstanceId: INSTANCE_B,
      recordKey: "rec-b-1",
      stream: STREAM_A,
    });
    await ingestRecord(target(INSTANCE_A), {
      data: { blob_ref: { blob_id: blobId }, id: "rec-a-1", received_at: "2026-05-19T00:00:00.000Z" },
      emitted_at: "2026-05-19T00:00:00.000Z",
      key: "rec-a-1",
      stream: STREAM_A,
    });
    await ingestRecord(target(INSTANCE_B), {
      data: { blob_ref: { blob_id: blobId }, id: "rec-b-1", received_at: "2026-05-19T00:00:00.000Z" },
      emitted_at: "2026-05-19T00:00:00.000Z",
      key: "rec-b-1",
      stream: STREAM_A,
    });

    const ownerToken = await getOwnerToken(server);
    const rsUrl = `http://localhost:${server.rsPort}`;
    const resp = await fetch(
      `${rsUrl}/v1/blobs/${encodeURIComponent(blobId)}?connector_id=${encodeURIComponent(CONNECTOR_ID)}&instance_id=${encodeURIComponent(INSTANCE_A)}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } }
    );
    assert.equal(resp.status, 200, `narrowed read must succeed (got ${resp.status})`);
    const buf = Buffer.from(await resp.arrayBuffer());
    assert.deepEqual(buf, sharedBytes);
  });
});

// ─── P2: blob reads respect grant-scope per-stream instance_ids ───────────

test("blob route per-stream binding resolution narrows by grant instance_ids", async () => {
  // The blob route resolves the addressable set per (binding's) stream by
  // calling `resolveReadRequestBindings({ grant, streamName: binding.stream })`.
  // When the grant pins stream A → connection X, the resolver MUST return
  // only X for stream A (regardless of what active bindings exist under
  // the connector). This locks the P2 fix at the resolution layer the
  // blob route relies on.
  await issueOwnerOnlyHarness(async () => {
    const { resolveReadRequestBindings } = await import("../server/records.ts");
    const pinnedGrant = {
      streams: [
        { fields: ["id", "received_at"], instance_ids: [INSTANCE_A], name: STREAM_A },
        { fields: ["id", "received_at"], instance_ids: [INSTANCE_B], name: STREAM_B },
      ],
    };
    const { bindings: photosBindings } = await resolveReadRequestBindings({
      grant: pinnedGrant,
      ownerRead: false,
      person: personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } }),
      requestParams: {},
      storageBinding: { connector_id: CONNECTOR_ID },
      streamName: STREAM_A,
    });
    assert.equal(
      photosBindings.length,
      1,
      `stream A's bindings must collapse to its grant-pinned connection (got ${JSON.stringify(photosBindings)})`
    );
    const [photosBinding] = photosBindings;
    assert.ok(photosBinding, "stream A resolved at least one binding");
    assert.equal(photosBinding.connectorInstanceId, INSTANCE_A);

    const { bindings: videosBindings } = await resolveReadRequestBindings({
      grant: pinnedGrant,
      ownerRead: false,
      person: personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } }),
      requestParams: {},
      storageBinding: { connector_id: CONNECTOR_ID },
      streamName: STREAM_B,
    });
    assert.equal(
      videosBindings.length,
      1,
      `stream B's bindings must collapse to its grant-pinned connection (got ${JSON.stringify(videosBindings)})`
    );
    const [videosBinding] = videosBindings;
    assert.ok(videosBinding, "stream B resolved at least one binding");
    assert.equal(videosBinding.connectorInstanceId, INSTANCE_B);
  });
});

test("GET /v1/blobs/:blob_id names its instance also when only one connection holds the blob", async () => {
  await issueOwnerOnlyHarness(async (server) => {
    const blobId = "blob_sha256_unique_003";
    const bytes = Buffer.from("unique-bytes");
    seedBlob({
      blobId,
      connectorInstanceId: INSTANCE_A,
      data: bytes,
      mimeType: "application/octet-stream",
      recordKey: "rec-a-1",
      stream: STREAM_A,
    });
    await ingestRecord(target(INSTANCE_A), {
      data: { blob_ref: { blob_id: blobId }, id: "rec-a-1", received_at: "2026-05-19T00:00:00.000Z" },
      emitted_at: "2026-05-19T00:00:00.000Z",
      key: "rec-a-1",
      stream: STREAM_A,
    });

    const ownerToken = await getOwnerToken(server);
    const rsUrl = `http://localhost:${server.rsPort}`;
    const read = (selector: string) =>
      fetch(`${rsUrl}/v1/blobs/${encodeURIComponent(blobId)}?connector_id=${encodeURIComponent(CONNECTOR_ID)}${selector}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
    // Another selector does not stand in for `instance_id`.
    for (const selector of ["", `&connection_id=${INSTANCE_A}`, `&connector_instance_id=${INSTANCE_A}`, "&instance_id="]) {
      const refused = await read(selector);
      assert.equal(refused.status, 400, selector);
      const { error } = (await refused.json()) as { error: { code: string; param: string } };
      assert.deepEqual([error.code, error.param], ["invalid_request", "instance_id"], selector);
    }
    const resp = await read(`&instance_id=${INSTANCE_A}`);
    assert.equal(resp.status, 200);
    const buf = Buffer.from(await resp.arrayBuffer());
    assert.deepEqual(buf, bytes);
  });
});

// ─── End-to-end client-mode grant-scope narrowing on the blob route ───────
//
// P3 follow-up from `tmp/workstreams/fan-in-revision-owner-review-report.md`:
// the prior tranche covered grant-scoped per-stream narrowing at the resolver
// layer only. This test exercises the full Fastify route under a real client
// access token: seed a blob whose ONLY visible binding for stream S is via
// connection B, issue a grant pinning stream S → connection A, and assert
// the route returns `blob_not_found` (404) instead of leaking B's bytes.

interface ApproveGrantParams {
  access_mode: string;
  client_id: string;
  connector_id: string;
  purpose_code: string;
  purpose_description: string;
  streams: { name: string; fields: string[]; instance_ids: string[] }[];
}

interface ApprovedGrant {
  token: string;
}

async function approveGrant(asUrl: string, subjectId: string, params: ApproveGrantParams): Promise<ApprovedGrant> {
  const parResp = await fetch(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: params.access_mode,
          purpose_code: params.purpose_code,
          purpose_description: params.purpose_description,
          source: { id: SOURCE_ID },
          streams: params.streams,
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: params.client_id,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const parBody = (await parResp.json()) as { request_uri?: string };
  if (!parBody.request_uri) {
    throw new Error(`PAR returned no request_uri: ${JSON.stringify(parBody)}`);
  }
  const reviewResp = await fetch(`${asUrl}/consent/review`, {
    body: JSON.stringify({ request_uri: parBody.request_uri, subject_id: subjectId }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const review = (await reviewResp.json()) as { approval_review_revision?: unknown };
  if (!reviewResp.ok || typeof review.approval_review_revision !== "string") {
    throw new Error(`consent/review failed: ${JSON.stringify(review)}`);
  }
  const approveResp = await fetch(`${asUrl}/consent/approve`, {
    body: JSON.stringify({
      approval_review_revision: review.approval_review_revision,
      confirm_reviewed_decision: "1", request_uri: parBody.request_uri,
    }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const approved = (await approveResp.json()) as Partial<ApprovedGrant>;
  if (!approved.token) {
    throw new Error(`consent/approve returned no token: ${JSON.stringify(approved)}`);
  }
  return approved as ApprovedGrant;
}

test("GET /v1/blobs/:blob_id (client mode) 404s when grant pins stream to a connection that does not hold the blob", async () => {
  await issueOwnerOnlyHarness(async (server) => {
    // The blob is reachable ONLY via connection B for stream A — connection
    // A has no record referencing this blob, and the only stored binding for
    // this blob_id is under (INSTANCE_B, STREAM_A).
    const blobId = "blob_sha256_grant_scope_004";
    const bytes = Buffer.from("only-b-can-see");
    seedBlob({
      blobId,
      connectorInstanceId: INSTANCE_B,
      data: bytes,
      mimeType: "application/octet-stream",
      recordKey: "rec-b-1",
      stream: STREAM_A,
    });
    await ingestRecord(target(INSTANCE_B), {
      data: { blob_ref: { blob_id: blobId }, id: "rec-b-1", received_at: "2026-05-19T00:00:00.000Z" },
      emitted_at: "2026-05-19T00:00:00.000Z",
      key: "rec-b-1",
      stream: STREAM_A,
    });

    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;
    // Grant pins stream A → connection A. The blob lives under connection B
    // for stream A, so the grant-scoped resolver MUST narrow stream A's
    // addressable set to {INSTANCE_A}, which filters out B's binding and
    // makes the blob unreachable.
    const approved = await approveGrant(asUrl, OWNER_AUTH_DEFAULT_SUBJECT_ID, {
      access_mode: "continuous",
      client_id: "longview",
      connector_id: CONNECTOR_ID,
      purpose_code: "https://pdpp.dev/purpose/analytics",
      purpose_description: "blob route grant-scope narrowing test",
      streams: [{ fields: ["id", "received_at"], instance_ids: [INSTANCE_A], name: STREAM_A }],
    });

    const resp = await fetch(await clientBlobUrl(rsUrl, approved.token, blobId), {
      headers: { Authorization: `Bearer ${approved.token}` },
    });
    assert.equal(resp.status, 404, `grant pinned to non-holding connection must 404, got ${resp.status}`);
    const body = (await resp.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, "blob_not_found", `expected blob_not_found, got ${JSON.stringify(body)}`);
    // Defensive: the connection that actually holds the blob must not leak
    // into the response envelope.
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes(INSTANCE_B), false, "non-granted connection_id leaked into blob 404 envelope");
  });
});

test("client blob reads fail closed for an ungranted stream and an inactive granted instance", async () => {
  await issueOwnerOnlyHarness(async (server) => {
    const ungrantedBlobId = "blob_sha256_ungranted_stream_006";
    const inactiveBlobId = "blob_sha256_inactive_instance_007";
    for (const [blobId, recordKey] of [
      [ungrantedBlobId, "rec-b-ungranted"],
      [inactiveBlobId, "rec-b-inactive"],
    ] as const) {
      seedBlob({
        blobId,
        connectorInstanceId: INSTANCE_B,
        data: Buffer.from(blobId),
        mimeType: "application/octet-stream",
        recordKey,
        stream: STREAM_A,
      });
      // These writes share one store and must complete in fixture order.
      // biome-ignore lint/performance/noAwaitInLoops: sequential fixture setup preserves deterministic state.
      await ingestRecord(target(INSTANCE_B), {
        data: { blob_ref: { blob_id: blobId }, id: recordKey, received_at: "2026-05-19T00:00:00.000Z" },
        emitted_at: "2026-05-19T00:00:00.000Z",
        key: recordKey,
        stream: STREAM_A,
      });
    }

    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;
    const otherStreamGrant = await approveGrant(asUrl, OWNER_AUTH_DEFAULT_SUBJECT_ID, {
      access_mode: "continuous",
      client_id: "longview",
      connector_id: CONNECTOR_ID,
      purpose_code: "https://pdpp.dev/purpose/analytics",
      purpose_description: "ungranted stream blob test",
      streams: [{ fields: ["id", "received_at"], instance_ids: [INSTANCE_A], name: STREAM_B }],
    });
    const ungrantedResponse = await fetch(await clientBlobUrl(rsUrl, otherStreamGrant.token, ungrantedBlobId), {
      headers: { Authorization: `Bearer ${otherStreamGrant.token}` },
    });
    assert.equal(ungrantedResponse.status, 404);

    const inactiveInstanceGrant = await approveGrant(asUrl, OWNER_AUTH_DEFAULT_SUBJECT_ID, {
      access_mode: "continuous",
      client_id: "longview",
      connector_id: CONNECTOR_ID,
      purpose_code: "https://pdpp.dev/purpose/analytics",
      purpose_description: "inactive instance blob test",
      streams: [{ fields: ["id", "received_at"], instance_ids: [INSTANCE_A], name: STREAM_A }],
    });
    // The app was given its handle for the instance while it was active; the blob is asked for after it is paused.
    const inactiveUrl = await clientBlobUrl(rsUrl, inactiveInstanceGrant.token, inactiveBlobId);
    await createSqliteConnectorInstanceStore().updateStatus(INSTANCE_A, {
      status: "paused",
      updatedAt: new Date().toISOString(),
    });
    const inactiveResponse = await fetch(inactiveUrl, {
      headers: { Authorization: `Bearer ${inactiveInstanceGrant.token}` },
    });
    assert.equal(inactiveResponse.status, 404);
  });
});

// ─── PDPP-Warning: deprecated_alias_used on the 200 success path ───────────
//
// P3 follow-up from `tmp/workstreams/fan-in-revision-owner-review-report.md`:
// the spec at `expose-connection-identity-on-public-read/spec.md:239-243`
// scopes the `PDPP-Warning: deprecated_alias_used: connector_instance_id`
// response header to the 200 OK blob path. This regression pins the header
// emission so a future refactor of `resolveReadRequestBindings` or the route
// adapter cannot silently drop the migration signal.

test("GET /v1/blobs/:blob_id sets PDPP-Warning header when caller used deprecated connector_instance_id alias", async () => {
  await issueOwnerOnlyHarness(async (server) => {
    const blobId = "blob_sha256_alias_warning_005";
    const bytes = Buffer.from("alias-warning-bytes");
    seedBlob({
      blobId,
      connectorInstanceId: INSTANCE_A,
      data: bytes,
      mimeType: "application/octet-stream",
      recordKey: "rec-a-1",
      stream: STREAM_A,
    });
    await ingestRecord(target(INSTANCE_A), {
      data: { blob_ref: { blob_id: blobId }, id: "rec-a-1", received_at: "2026-05-19T00:00:00.000Z" },
      emitted_at: "2026-05-19T00:00:00.000Z",
      key: "rec-a-1",
      stream: STREAM_A,
    });

    const ownerToken = await getOwnerToken(server);
    const rsUrl = `http://localhost:${server.rsPort}`;
    // Deliberately add the deprecated alias `connector_instance_id` beside
    // `instance_id` so the resolver emits a `deprecated_alias_used`
    // warning that the route must surface as a structured response header on
    // the 200 success envelope.
    const resp = await fetch(
      `${rsUrl}/v1/blobs/${encodeURIComponent(blobId)}` +
        `?connector_id=${encodeURIComponent(CONNECTOR_ID)}` +
        `&instance_id=${encodeURIComponent(INSTANCE_A)}` +
        `&connector_instance_id=${encodeURIComponent(INSTANCE_A)}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } }
    );
    assert.equal(resp.status, 200, `the alias beside instance_id must still serve bytes, got ${resp.status}`);
    const warning = resp.headers.get("pdpp-warning");
    assert.equal(
      warning,
      "deprecated_alias_used: connector_instance_id",
      `expected deprecated_alias_used header on 200, got ${JSON.stringify(warning)}`
    );
    const buf = Buffer.from(await resp.arrayBuffer());
    assert.deepEqual(buf, bytes);
  });
});

test("a file that thousands of other records share is still found for the one record that may show it", async () => {
  await issueOwnerOnlyHarness(async (server) => {
    const blobId = "blob_sha256_shared_by_many";
    const record = (key: string, instanceId: string) =>
      ingestRecord(target(instanceId), {
        data: { blob_ref: { blob_id: blobId }, id: key, received_at: "2026-05-19T00:00:00.000Z" },
        emitted_at: "2026-05-19T00:00:00.000Z",
        key,
        stream: STREAM_A,
      });
    seedBlob({ blobId, connectorInstanceId: INSTANCE_A, data: Buffer.from("x"), mimeType: "text/plain", recordKey: "gone-0", stream: STREAM_A });
    // The first 1,500 references of each account lead to records that are gone.
    const insert = getDb().prepare(
      "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES(?, ?, ?, ?, ?)"
    );
    for (let i = 0; i < 1500; i += 1) {
      const key = `gone-${String(i).padStart(4, "0")}`;
      for (const instanceId of [INSTANCE_A, INSTANCE_B]) insert.run(blobId, CONNECTOR_ID, instanceId, STREAM_A, key);
    }
    seedBlobBinding({ blobId, connectorInstanceId: INSTANCE_B, recordKey: "zz-kept", stream: STREAM_A });
    await record("zz-kept", INSTANCE_B);
    const ownerToken = await getOwnerToken(server);
    const resp = await fetch(
      `http://localhost:${server.rsPort}/v1/blobs/${blobId}?instance_id=${INSTANCE_B}&connector_id=${encodeURIComponent(CONNECTOR_ID)}`,
      { headers: { Authorization: `Bearer ${ownerToken}` } }
    );
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), "x");
  });
});
