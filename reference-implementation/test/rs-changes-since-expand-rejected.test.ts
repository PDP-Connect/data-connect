// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "List records": a `changes_since` request with `expand[]` or `expand_limit[...]` is rejected with 400
 * `invalid_request` for every token kind. The rule needs no grant or declaration, so it applies before expansion
 * is resolved. Real route, both storage backends.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { configureNativeManifest, registerConnector } from "../server/auth.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

interface Backend {
  databaseUrl?: string;
  name: "postgres" | "sqlite";
}

interface JsonObject {
  // biome-ignore lint/suspicious/noExplicitAny: HTTP JSON test boundary.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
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

function notesStream(): JsonObject {
  return {
    name: "notes",
    primary_key: ["id"],
    schema: {
      properties: {
        id: { type: "string" },
        kind: { type: "string" },
        secret: { type: "string" },
        title: { type: "string" },
      },
      required: ["id", "kind"],
      type: "object",
    },
    query: { expand: [{ name: "folders" }] },
    relationships: [{ cardinality: "has_many", foreign_key: "id", name: "folders", stream: "folders" }],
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
      streams: [notesStream(), { ...notesStream(), name: "folders" }],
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
      streams: [notesStream(), { ...notesStream(), name: "folders" }],
    },
    storage_binding: { connector_id: connectorKey },
    streams: [notesStream(), { ...notesStream(), name: "folders" }],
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
          source: { id: sourceId, kind: "provider_native" },
          streams: [
            { fields: ["id", "kind", "title"], name: "notes" },
            { fields: ["id", "kind", "title"], name: "folders" },
          ],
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


const RECORD_IDS = ["n1", "n2", "n3", "n4", "n5"];

async function runScenario(backend: Backend): Promise<void> {
  const suffix = `${backend.name}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  const connectorKey = `rs_changes_expand_${suffix}`;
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
    const now = new Date().toISOString();
    await createRequestConnectorInstanceStore().upsert({
      connectorId: connectorKey,
      connectorInstanceId,
      createdAt: now,
      displayName: "Changes with expand",
      ownerSubjectId: OWNER_ID,
      sourceBinding: { fixture: suffix },
      sourceBindingKey: suffix,
      sourceKind: "manual",
      status: "active",
      updatedAt: now,
    });
    const storageTarget = { connector_id: connectorKey, connector_instance_id: connectorInstanceId };
    for (const stream of ["notes", "folders"]) {
      for (const id of RECORD_IDS) {
        await ingestRecord(storageTarget, { data: { id, kind: "note", title: `Title ${id}` }, key: id, stream });
      }
    }
    const ownerToken = await issueOwnerToken(asUrl);
    const clientToken = await approveClientGrant(asUrl, sourceId);
    const get = (token: string, query: string) => fetchJson(`${rsUrl}/v1/streams/notes/records?${query}`, bearer(token));
    const connection = `connector_id=${encodeURIComponent(connectorKey)}`;

    for (const [who, token, extra] of [
      ["owner", ownerToken, `${connection}&`],
      ["client", clientToken, ""],
    ] as const) {
      // Core List records: an explicit default order must not change a change session.
      const implicit = await get(token, `${extra}changes_since=beginning&limit=100`);
      const explicit = await get(token, `${extra}changes_since=beginning&limit=100&order=desc`);
      assert.equal(implicit.status, 200, JSON.stringify(implicit.body));
      assert.equal(explicit.status, 200, `${backend.name} ${who}: ${JSON.stringify(explicit.body)}`);
      const implicitIds = (implicit.body.data as Array<{ id: string }>).map(({ id }) => id);
      const explicitIds = (explicit.body.data as Array<{ id: string }>).map(({ id }) => id);
      assert.ok(implicitIds.length >= 2, "the order control needs at least two results");
      assert.deepEqual(explicitIds, implicitIds);

      for (const query of [
        "changes_since=beginning&expand[]=folders",
        "changes_since=beginning&expand=folders",
        "changes_since=beginning&expand_limit[folders]=1",
        "changes_since=beginning&expand[]=not_a_relation",
      ]) {
        const response = await get(token, `${extra}${query}`);
        assert.equal(response.status, 400, `${backend.name} ${who} ${query}: ${JSON.stringify(response.body)}`);
        assert.equal(response.body.error?.code, "invalid_request", `${backend.name} ${who} ${query}`);
      }
    }
    // Without changes_since, an undeclared relation stays invalid_expand, and so does a bare expand_limit.
    const undeclared = await get(ownerToken, `${connection}&expand[]=not_a_relation`);
    assert.equal(undeclared.body.error?.code, "invalid_expand", JSON.stringify(undeclared.body));
    const bare = await get(ownerToken, `${connection}&expand_limit[folders]=1`);
    assert.equal(bare.body.error?.code, "invalid_expand", JSON.stringify(bare.body));
    // A changes page cursor belongs to the request that produced it, which had no expand.
    const first = await get(ownerToken, `${connection}&changes_since=beginning&limit=2`);
    if (first.body.next_cursor) {
      const paged = await get(ownerToken, `${connection}&limit=2&expand[]=folders&cursor=${encodeURIComponent(String(first.body.next_cursor))}`);
      assert.equal(paged.status, 400, JSON.stringify(paged.body));
      assert.equal(paged.body.error?.code, "invalid_cursor");
    }
  } finally {
    if (server) {
      await closeTestServer(server as unknown as Parameters<typeof closeTestServer>[0]);
    }
    configureNativeManifest(null);
    if (backend.databaseUrl) {
      await postgresQuery(
        "TRUNCATE connectors, connector_instances, grants, records, connector_state, rs_opaque_cursors CASCADE"
      );
    }
    await closePostgresStorage();
    closeDb();
  }
}

test("changes_since with expand or expand_limit is invalid_request on SQLite", () => runScenario({ name: "sqlite" }));
test("changes_since with expand or expand_limit is invalid_request on PostgreSQL", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is required",
}, () => {
  assert.ok(POSTGRES_URL);
  return runScenario({ databaseUrl: POSTGRES_URL, name: "postgres" });
});
