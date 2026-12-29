// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Records-list projection and `limit` oracles on both storage backends.
 *
 * The SQLite and PostgreSQL record paths build tombstones and parse `limit`
 * separately (server/records.ts, server/postgres-records.ts), so each oracle
 * runs over HTTP against both:
 *
 *   - spec-core §4 "Tombstones": a sparse `fields` read keeps the whole client
 *     tombstone envelope (object, id, instance_id, stream, deleted), carries no
 *     `deleted_at` or `emitted_at` (Core "Response records"), and adds no `data`.
 *   - spec-core §8 `fields`: an owner sparse read always includes the
 *     schema-required fields; a client sparse read stays inside the request.
 *   - spec-core §8 query parameters: a malformed `limit` is rejected with
 *     400 `invalid_request`; an over-max integer is clamped with a
 *     `limit_clamped` warning.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { configureNativeManifest, registerConnector } from "../server/auth.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { deleteRecord, ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

interface Backend {
  databaseUrl?: string;
  name: "postgres" | "sqlite";
}

interface JsonObject {
  // biome-ignore lint/suspicious/noExplicitAny: HTTP JSON test boundary.
  [key: string]: any;
}

interface TestServer {
  asPort: number;
  asServer: import("node:http").Server;
  rsPort: number;
  rsServer: import("node:http").Server;
}

const CLIENT_ID = "concert_recommendation_app";
const OWNER_CLIENT_ID = "cli_longview";
const OWNER_ID = "rs_projection_limit_owner";
const POSTGRES_URL = configuredPostgresTestUrl;
const TOMBSTONE_KEYS = ["deleted", "id", "object", "stream"];

function notesStream(): JsonObject {
  return {
    name: "notes",
    primary_key: ["id"],
    schema: {
      properties: {
        id: { type: "string" },
        kind: { type: "string" },
        secret: { type: "string" },
        ["__proto__"]: { type: "string" },
        title: { type: "string" },
      },
      required: ["id", "kind"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  };
}

function runtimeManifest(connectorKey: string): JsonObject {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: connectorKey,
      connector_key: connectorKey,
      display_name: "Records projection and limit",
      manifest_uri: `https://implementations.example/connectors/${connectorKey}`,
      protocol_version: "0.1.0",
      streams: [notesStream()],
      version: "1.0.0",
    },
    { sourceId: `https://implementations.example/connectors/${connectorKey}` }
  );
}

function localFulfillment(sourceId: string, connectorKey: string): JsonObject {
  return {
    source_declaration: {
      declaration_version: "rs-records-projection-limit-v1",
      display: { name: "Records projection and limit" },
      extensions: {},
      protocol_version: "0.1.0",
      publisher: { id: "https://publishers.example/pdpp-test" },
      source: { id: sourceId, kind: "provider_native" },
      streams: [notesStream()],
    },
    storage_binding: { connector_id: connectorKey },
    streams: [notesStream()],
  };
}

async function fetchJson(
  url: string,
  options: RequestInit = {}
): Promise<{ body: JsonObject; headers: Headers; status: number }> {
  const response = await fetch(url, options);
  const text = await response.text();
  return { body: text ? (JSON.parse(text) as JsonObject) : {}, headers: response.headers, status: response.status };
}

async function closeServer(server: TestServer | null): Promise<void> {
  if (!server) {
    return;
  }
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  await Promise.allSettled([
    new Promise<void>((resolve) => server.asServer.close(() => resolve())),
    new Promise<void>((resolve) => server.rsServer.close(() => resolve())),
  ]);
}

async function issueOwnerToken(asUrl: string): Promise<string> {
  const device = await fetchJson(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: OWNER_CLIENT_ID }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(device.status, 200, JSON.stringify(device.body));
  const approve = await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ subject_id: OWNER_ID, user_code: String(device.body.user_code) }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(approve.status, 200);
  const token = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: OWNER_CLIENT_ID,
      device_code: String(device.body.device_code),
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(token.status, 200, JSON.stringify(token.body));
  return String(token.body.access_token);
}

async function approveClientGrant(asUrl: string, sourceId: string): Promise<string> {
  const initiated = await fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/rs-records-projection-limit-test",
          purpose_description: "Use this data for rs records projection limit test.",
          source: { id: sourceId },
          streams: [{ fields: ["id", "kind", "title"], name: "notes" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: CLIENT_ID,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
  const review = await fetchJson(`${asUrl}/consent/review`, {
    body: JSON.stringify({ request_uri: initiated.body.request_uri, subject_id: OWNER_ID }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  const approved = await fetchJson(`${asUrl}/consent/approve`, {
    body: JSON.stringify({
      approval_review_revision: review.body.approval_review_revision,
      confirm_reviewed_decision: "1", request_uri: initiated.body.request_uri,
    }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.ok(approved.body.token, "approval must issue a client token");
  return String(approved.body.token);
}

function bearer(token: string): RequestInit {
  return { headers: { Authorization: `Bearer ${token}` } };
}

const SPARSE_FIELDS = ["title", "id", "kind,title"];

/** A sync token belongs to the fields it was asked with, so each sparse session has its own. */
async function sparseSyncTokens(rsUrl: string, clientToken: string): Promise<string[]> {
  return await Promise.all(
    SPARSE_FIELDS.map(async (fields) => {
      const page = await fetchJson(`${rsUrl}/v1/streams/notes/records?changes_since=beginning&fields=${fields}`, bearer(clientToken));
      assert.equal(page.status, 200, JSON.stringify(page.body));
      return String(page.body.next_changes_since);
    })
  );
}

async function assertSparseTombstone(
  rsUrl: string,
  clientToken: string,
  cursor: string,
  sparseCursors: string[],
  label: string
) {
  const full = await fetchJson(
    `${rsUrl}/v1/streams/notes/records?changes_since=${encodeURIComponent(cursor)}`,
    bearer(clientToken)
  );
  assert.equal(full.status, 200, `${label}: ${JSON.stringify(full.body)}`);
  const [fullTombstone] = full.body.data;
  assert.ok(fullTombstone, `${label}: the delete must produce a tombstone`);
  assert.deepEqual(
    Object.keys(fullTombstone)
      .filter((key) => TOMBSTONE_KEYS.includes(key))
      .sort(),
    TOMBSTONE_KEYS
  );

  for (const [index, fields] of SPARSE_FIELDS.entries()) {
    const sparse = await fetchJson(
      `${rsUrl}/v1/streams/notes/records?changes_since=${encodeURIComponent(sparseCursors[index] ?? "")}&fields=${fields}`,
      bearer(clientToken)
    );
    assert.equal(sparse.status, 200, `${label} fields=${fields}: ${JSON.stringify(sparse.body)}`);
    assert.equal(sparse.body.data.length, 1, `${label} fields=${fields}`);
    const [tombstone] = sparse.body.data;
    assert.deepEqual(tombstone, fullTombstone, `${label} fields=${fields} must keep the tombstone envelope`);
    assert.equal(tombstone.object, "record");
    assert.equal(tombstone.id, "n2");
    assert.equal(tombstone.stream, "notes");
    assert.equal(tombstone.deleted, true);
    // Core "Response records": a client tombstone carries neither timestamp.
    assert.equal(Object.hasOwn(tombstone, "deleted_at"), false, `${label} fields=${fields}`);
    assert.equal(Object.hasOwn(tombstone, "emitted_at"), false, `${label} fields=${fields}`);
    assert.equal(Object.hasOwn(tombstone, "data"), false);
    assert.equal(sparse.body.has_more, false);
    assert.equal(typeof sparse.body.next_changes_since, "string");
  }
}

async function assertLimitContract(rsUrl: string, token: string, label: string) {
  for (const query of ["limit=1junk", "limit=abc", "limit=1.5", "limit=0", "limit=", "limit=1&limit=2", "limit[]=1"]) {
    const rejected = await fetchJson(`${rsUrl}/v1/streams/notes/records?${query}`, bearer(token));
    assert.equal(rejected.status, 400, `${label} ${query}: ${JSON.stringify(rejected.body)}`);
    assert.equal(rejected.body.error?.code, "invalid_request", `${label} ${query}`);
    assert.equal(rejected.body.error?.type, "invalid_request_error", `${label} ${query}`);
    assert.equal(rejected.body.error?.param, "limit", `${label} ${query}`);
    assert.equal(Object.hasOwn(rejected.body, "data"), false, `${label} ${query}`);
  }
  const accepted = await fetchJson(`${rsUrl}/v1/streams/notes/records?limit=1`, bearer(token));
  assert.equal(accepted.status, 200, `${label} limit=1: ${JSON.stringify(accepted.body)}`);
  assert.equal(accepted.body.data.length, 1);
  for (const limit of ["101", "9007199254740992", "1".padEnd(30, "0")]) {
    const clamped = await fetchJson(`${rsUrl}/v1/streams/notes/records?limit=${limit}`, bearer(token));
    assert.equal(clamped.status, 200, `${label} limit=${limit}: ${JSON.stringify(clamped.body)}`);
    assert.ok(
      (clamped.body.meta?.warnings ?? []).some((warning: JsonObject) => warning.code === "limit_clamped"),
      `${label} limit=${limit} must carry limit_clamped`
    );
  }
}

// Exercise the real HTTP parser, handler error writer and both bearer kinds.
// Unknown keys must fail even when there are no records/bindings to validate.
async function assertReadQueryKeys(asUrl: string, rsUrl: string, token: string) {
  const records = "/v1/streams/notes/records";
  await Promise.all(
    (
      [
        [records, "q=Title", "q"],
        [records, "fitler[kind]=note", "fitler"],
        [records, "filterr[title][gte]=a", "filterr"],
        [`${records}/n1`, "feilds=title", "feilds"],
        [`${records}/n1/field-window`, "field=title&limt_chars=10", "limt_chars"],
        ["/v1/schema", "streem=notes", "streem"],
        ["/v1/streams", "conection_id=cin_missing", "conection_id"],
        ["/v1/streams/notes", "feilds=title", "feilds"],
        ["/v1/streams/notes/aggregate", "metric=count&fitler[kind]=note", "fitler"],
        ["/v1/search", "q=Title&streems[]=notes", "streems"],
        ["/v1/connectors", "streem=notes", "streem"],
        ["/v1/blobs/missing", "conection_id=cin_missing", "conection_id"],
        [records, "subject_id=someone-else", "subject_id"],
        [`${records}/n1`, "subject_id=someone-else", "subject_id"],
        ["/v1/streams", "subject_id=someone-else", "subject_id"],
      ] as const
    ).map(async ([path, query, param]) => {
      const response = await fetchJson(`${rsUrl}${path}?${query}`, bearer(token));
      assert.equal(response.status, 400, `${path}?${query}: ${JSON.stringify(response.body)}`);
      assert.equal(response.body.error?.code, "invalid_request", query);
      assert.equal(response.body.error?.param, param, query);
      assert.equal(response.body.error?.request_id, response.headers.get("Request-Id"), query);
      assert.equal(Object.hasOwn(response.body, "data"), false, query);
      if (param === "q") {
        assert.ok(response.body.error.message.includes("/v1/search"));
        const traceId = response.headers.get("PDPP-Reference-Trace-Id");
        assert.ok(traceId);
        const timeline = await fetchJson(`${asUrl}/_ref/traces/${encodeURIComponent(traceId)}`);
        const events = timeline.body.data.filter(
          (event: JsonObject) => event.object_id === response.body.error.request_id
        );
        assert.deepEqual(
          events.map((event: JsonObject) => event.event_type),
          ["query.received", "query.rejected"]
        );
        assert.equal(events[1].data.error.code, "invalid_request");
      }
    })
  );
}

async function assertLegalReadEncodings(rsUrl: string, token: string, connectionId: string) {
  await Promise.all(
    [
      "fields=id,title",
      "fields[]=id&fields[]=title",
      "fields=id&fields=title",
      "fields[0]=id&fields[1]=title",
      "count=exact&window=exact&limit=1&order=asc",
      `connection_id=${connectionId}`,
      `connector_instance_id=${connectionId}`,
      `connection_id=${connectionId}&connector_instance_id=${connectionId}`,
    ].map(async (query) => {
      const response = await fetchJson(`${rsUrl}/v1/streams/notes/records?${query}`, bearer(token));
      assert.equal(response.status, 200, `${query}: ${JSON.stringify(response.body)}`);
      assert.ok(response.body.data.length > 0, query);
      if (query.startsWith("fields")) {
        assert.equal(response.body.data[0].data.title, `Title ${response.body.data[0].id}`);
        assert.equal(Object.hasOwn(response.body.data[0].data, "secret"), false);
      }
      if (response.body.next_cursor) {
        const next = await fetchJson(
          `${rsUrl}/v1/streams/notes/records?${query.includes("limit=") ? "" : "limit=1&"}${query}&cursor=${encodeURIComponent(response.body.next_cursor)}`,
          bearer(token)
        );
        assert.equal(next.status, 200, JSON.stringify(next.body));
        assert.notEqual(next.body.data[0].id, response.body.data[0].id);
      }
    })
  );
  await Promise.all(
    ["fields=id,title", "fields[]=id&fields[]=title", "fields=id&fields=title"].map(async (query) => {
      const response = await fetchJson(`${rsUrl}/v1/streams/notes/records/n1?${query}`, bearer(token));
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.data.title, "Title n1");
      assert.equal(Object.hasOwn(response.body.data, "secret"), false);
    })
  );
}

async function runScenario(backend: Backend): Promise<void> {
  const suffix = `${backend.name}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  const connectorKey = `rs_projection_limit_${suffix}`;
  const connectorInstanceId = `cin_${suffix}`;
  const sourceId = `https://sources.example/${suffix}`;
  let server: TestServer | null = null;

  try {
    server = (await startServer({
    ownerAuthSubjectId: OWNER_ID,
      asPort: 0,
      ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" as const } : {}),
      dbPath: ":memory:",
      nativeManifest: localFulfillment(sourceId, connectorKey),
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      reconcilePolyfillManifests: false,
      rsPort: 0,
      startClientEventDeliveryWorker: false,
    })) as TestServer;

    await registerConnector(runtimeManifest(connectorKey));
    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;
    const ownerToken = await issueOwnerToken(asUrl);

    await assertReadQueryKeys(asUrl, rsUrl, ownerToken);

    const now = new Date().toISOString();
    await createRequestConnectorInstanceStore().upsert({
      connectorId: connectorKey,
      connectorInstanceId,
      createdAt: now,
      displayName: "Records projection and limit",
      ownerSubjectId: OWNER_ID,
      sourceBinding: { fixture: suffix },
      sourceBindingKey: suffix,
      sourceKind: "manual",
      status: "active",
      updatedAt: now,
    });
    const storageTarget = { connector_id: connectorKey, connector_instance_id: connectorInstanceId };
    for (const id of ["n1", "n2"]) {
      await ingestRecord(storageTarget, {
        data: { id, kind: "note", secret: `hidden-${id}`, title: `Title ${id}`, ["__proto__"]: `literal-${id}` },
        key: id,
        stream: "notes",
      });
    }

    const clientToken = await approveClientGrant(asUrl, sourceId);
    await assertReadQueryKeys(asUrl, rsUrl, ownerToken);
    await assertReadQueryKeys(asUrl, rsUrl, clientToken);
    const literal = await fetchJson(`${rsUrl}/v1/streams/notes/records?fields=__proto__`, bearer(ownerToken));
    assert.equal(literal.status, 200, JSON.stringify(literal.body));
    assert.equal(literal.body.data.length, 2);
    for (const { data } of literal.body.data) {
      assert.equal(data["__proto__"], `literal-${data.id}`);
    }
    const literalDetail = await fetchJson(`${rsUrl}/v1/streams/notes/records/n1?fields=__proto__`, bearer(ownerToken));
    assert.equal(literalDetail.status, 200, JSON.stringify(literalDetail.body));
    assert.deepEqual(literalDetail.body.data, { id: "n1", kind: "note", ["__proto__"]: "literal-n1" });
    await assertLegalReadEncodings(rsUrl, ownerToken, connectorInstanceId);
    await assertLegalReadEncodings(rsUrl, clientToken, connectorInstanceId);

    // Owner sparse reads keep schema-required fields; full reads stay whole.
    const ownerSparse = await fetchJson(`${rsUrl}/v1/streams/notes/records?fields=title`, bearer(ownerToken));
    assert.equal(ownerSparse.status, 200, `${backend.name}: ${JSON.stringify(ownerSparse.body)}`);
    assert.equal(ownerSparse.body.data.length, 2);
    for (const record of ownerSparse.body.data) {
      assert.deepEqual(Object.keys(record.data).sort(), ["id", "kind", "title"], backend.name);
    }
    const ownerFull = await fetchJson(`${rsUrl}/v1/streams/notes/records`, bearer(ownerToken));
    assert.equal(ownerFull.status, 200);
    assert.deepEqual(Object.keys(ownerFull.body.data[0].data).sort(), ["__proto__", "id", "kind", "secret", "title"]);

    // Client sparse reads carry the grant's frozen required fields, and nothing outside the grant.
    const clientSparse = await fetchJson(`${rsUrl}/v1/streams/notes/records?fields=title`, bearer(clientToken));
    assert.equal(clientSparse.status, 200, `${backend.name}: ${JSON.stringify(clientSparse.body)}`);
    for (const record of clientSparse.body.data) {
      assert.deepEqual(Object.keys(record.data).sort(), ["id", "kind", "title"], backend.name);
    }

    await assertLimitContract(rsUrl, ownerToken, `${backend.name} owner`);
    await assertLimitContract(rsUrl, clientToken, `${backend.name} client`);

    const baseline = await fetchJson(
      `${rsUrl}/v1/streams/notes/records?changes_since=beginning&limit=100`,
      bearer(clientToken)
    );
    assert.equal(baseline.status, 200, `${backend.name}: ${JSON.stringify(baseline.body)}`);
    assert.equal(baseline.body.data.length, 2);
    assert.ok(baseline.body.next_changes_since, "the terminal baseline page must carry next_changes_since");

    const sparseTokens = await sparseSyncTokens(rsUrl, clientToken);
    await deleteRecord(storageTarget, "notes", "n2");
    await assertSparseTombstone(rsUrl, clientToken, String(baseline.body.next_changes_since), sparseTokens, backend.name);
  } finally {
    await closeServer(server);
    configureNativeManifest(null);
    await closePostgresStorage();
    closeDb();
  }
}

test("records-list projection and limit contract on SQLite", () => runScenario({ name: "sqlite" }));

test("records-list projection and limit contract on PostgreSQL", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is required",
}, () => {
  assert.ok(POSTGRES_URL);
  return runScenario({ databaseUrl: POSTGRES_URL, name: "postgres" });
});
