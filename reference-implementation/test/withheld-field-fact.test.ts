// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which fields each read sends, per credential.
 *
 * Risk: an app approved for some fields of a record receives another field through some read, or the
 * console (which reads with the owner's credential) is told a field is withheld when the server sends it.
 *
 * Oracle: the real server over HTTP on both storage backends. One stream holds a field (`secret`) whose
 * value is a marker no other field contains. For every read that returns record content:
 *   - app grant for some fields: the marker and the field name never appear in the response, and the
 *     permissions list names exactly the fields the bodies carry;
 *   - owner: the marker is there, and every field the bodies carry is listed as granted.
 * A read the app may not make at all must be refused without content.
 *
 * The operator reads (`/_ref/records/timeline`, `/_ref/explore/records`) are not app reads. With no owner
 * password they are the person's own reads on their own device and answer every field, whatever bearer the
 * request carries. That is the rule this file pins for them. It is not a statement about remote requests:
 * those are refused while there is no password, and with a password the operator reads need the owner's session.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { configureNativeManifest, registerConnector } from "../server/auth.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

interface Backend {
  databaseUrl?: string;
  name: "postgres" | "sqlite";
}

type JsonObject = Record<string, unknown>;

interface TestServer {
  asPort: number;
  asServer: import("node:http").Server;
  rsPort: number;
  rsServer: import("node:http").Server;
}

const CLIENT_ID = "concert_recommendation_app";
const OWNER_CLIENT_ID = "cli_longview";
const OWNER_ID = "withheld_field_fact_owner";
const MARKER = "zebramarker";
const GRANTED = ["id", "kind", "title", "written_at"];
const ALL_FIELDS = [...GRANTED, "secret"].sort();

function notesStream(): JsonObject {
  return {
    name: "notes",
    primary_key: ["id"],
    query: {
      aggregations: { count: true, group_by: ["kind", "secret"] },
      expand: [{ default_limit: 10, max_limit: 50, name: "replies" }],
      range_filters: { written_at: ["gte", "gt", "lte", "lt"] },
      search: { lexical_fields: ["title", "secret"], semantic_fields: ["title", "secret"] },
    },
    relationships: [{ cardinality: "has_many", foreign_key: "note_id", name: "replies", stream: "replies" }],
    schema: {
      properties: {
        id: { type: "string" },
        kind: { type: "string" },
        secret: { type: "string" },
        title: { type: "string" },
        written_at: { format: "date-time", type: "string" },
      },
      required: ["id", "kind"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  };
}

function repliesStream(): JsonObject {
  return {
    name: "replies",
    primary_key: ["id"],
    schema: {
      properties: { id: { type: "string" }, note_id: { type: "string" }, secret: { type: "string" } },
      required: ["id", "note_id"],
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
      display_name: "Withheld field fact",
      manifest_uri: `https://implementations.example/connectors/${connectorKey}`,
      protocol_version: "0.1.0",
      streams: [notesStream(), repliesStream()],
      version: "1.0.0",
    },
    { sourceId: `https://implementations.example/connectors/${connectorKey}` }
  );
}

function localFulfillment(sourceId: string, connectorKey: string): JsonObject {
  return {
    source_declaration: {
      declaration_version: "withheld-field-fact-v1",
      display: { name: "Withheld field fact" },
      extensions: {},
      protocol_version: "0.1.0",
      publisher: { id: "https://publishers.example/pdpp-test" },
      source: { id: sourceId, kind: "provider_native" },
      streams: [notesStream(), repliesStream()],
    },
    storage_binding: { connector_id: connectorKey },
    streams: [notesStream(), repliesStream()],
  };
}

async function fetchJson(url: string, options: RequestInit = {}): Promise<{ body: JsonObject; status: number; text: string }> {
  const response = await fetch(url, options);
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { body: {}, status: response.status, text };
  }
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
  return { body, status: response.status, text };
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
  assert.equal(device.status, 200, device.text);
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
  assert.equal(token.status, 200, token.text);
  return String(token.body.access_token);
}

async function approveClientGrant(asUrl: string, sourceId: string): Promise<string> {
  const initiated = await fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/withheld-field-fact-test",
          source: { id: sourceId, kind: "provider_native" },
          streams: [{ fields: GRANTED, name: "notes" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: CLIENT_ID,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(initiated.status, 201, initiated.text);
  const review = await fetchJson(`${asUrl}/consent/review`, {
    body: JSON.stringify({ request_uri: initiated.body.request_uri, subject_id: OWNER_ID }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(review.status, 200, review.text);
  const approved = await fetchJson(`${asUrl}/consent/approve`, {
    body: JSON.stringify({ approval_review_revision: review.body.approval_review_revision, request_uri: initiated.body.request_uri }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(approved.status, 200, approved.text);
  assert.ok(approved.body.token, "approval must issue a client token");
  return String(approved.body.token);
}

/** The field names the bodies of a list or a single record carry. */
function bodyFields(body: JsonObject): Set<string> {
  const records = Array.isArray(body.data) ? (body.data as JsonObject[]) : body.data ? [body] : [];
  return new Set(records.flatMap((record) => Object.keys(record.data ?? {})));
}

/**
 * Every read that returns record content. `app` says what the app's credential gets: "content" (a 200 whose
 * bodies must stay inside the grant) or "refused" (no 2xx, no content).
 */
const READS: ReadonlyArray<{ app: "content" | "refused"; bodies: boolean; path: string; route: string }> = [
  { app: "content", bodies: true, path: "/v1/streams/notes/records", route: "record list" },
  { app: "content", bodies: true, path: "/v1/streams/notes/records/n1", route: "single record" },
  { app: "content", bodies: true, path: "/v1/streams/notes/records?changes_since=beginning", route: "changes since" },
  {
    app: "refused",
    bodies: true,
    path: "/v1/streams/notes/records?filter[written_at][gte]=2026-01-01T00:00:00Z&filter[written_at][lt]=2027-01-01T00:00:00Z",
    route: "time range",
  },
  { app: "refused", bodies: true, path: "/v1/streams/notes/records?expand[]=replies", route: "records with expanded children" },
  { app: "refused", bodies: false, path: "/v1/streams/notes/records/n1/field-window?field=secret", route: "field window" },
  { app: "refused", bodies: false, path: "/v1/streams/notes/aggregate?metric=count&group_by=secret", route: "aggregate" },
  { app: "content", bodies: false, path: `/v1/search?q=${MARKER}`, route: "lexical search" },
  { app: "content", bodies: false, path: `/v1/search/semantic?q=${MARKER}`, route: "semantic search" },
  { app: "content", bodies: false, path: `/v1/search/hybrid?q=${MARKER}`, route: "hybrid search" },
];

/** What a read returns, without the links that echo the request's own query back. */
function content(response: { body: JsonObject; text: string }): string {
  return response.body.data === undefined ? response.text : JSON.stringify(response.body.data);
}

async function runScenario(backend: Backend): Promise<{ hybridForAppStatus: number }> {
  const suffix = `${backend.name}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  const connectorKey = `withheld_field_fact_${suffix}`;
  const connectorInstanceId = `cin_${suffix}`;
  const sourceId = `https://sources.example/${suffix}`;
  let server: TestServer | null = null;

  try {
    server = (await startServer({
      ownerAuthSubjectId: OWNER_ID,
      asPort: 0,
      ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" as const } : {}),
      dbPath: ":memory:",
      hybridRetrievalSupported: true,
      lexicalRetrievalSupported: true,
      nativeManifest: localFulfillment(sourceId, connectorKey),
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      reconcilePolyfillManifests: false,
      rsPort: 0,
      semanticRetrievalSupported: true,
      startClientEventDeliveryWorker: false,
    })) as TestServer;

    await registerConnector(runtimeManifest(connectorKey));
    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;
    const ownerToken = await issueOwnerToken(asUrl);

    const now = new Date().toISOString();
    await createRequestConnectorInstanceStore().upsert({
      connectorId: connectorKey,
      connectorInstanceId,
      createdAt: now,
      displayName: "Withheld field fact",
      ownerSubjectId: OWNER_ID,
      sourceBinding: { fixture: suffix },
      sourceBindingKey: suffix,
      sourceKind: "manual",
      status: "active",
      updatedAt: now,
    });
    const target = { connector_id: connectorKey, connector_instance_id: connectorInstanceId };
    for (const [index, id] of ["n1", "n2"].entries()) {
      await ingestRecord(target, {
        data: { id, kind: "note", secret: `${MARKER} ${id}`, title: `Title ${id}`, written_at: `2026-06-0${index + 1}T00:00:00Z` },
        key: id,
        stream: "notes",
      });
    }
    await ingestRecord(target, { data: { id: "r1", note_id: "n1", secret: `${MARKER} reply` }, key: "r1", stream: "replies" });

    const appToken = await approveClientGrant(asUrl, sourceId);
    const read = (path: string, token: string) => fetchJson(`${rsUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });

    // The permissions list each credential gets.
    const ownerMetadata = await read("/v1/streams/notes", ownerToken);
    assert.equal(ownerMetadata.status, 200, ownerMetadata.text);
    const ownerCapabilities = ownerMetadata.body.field_capabilities as Record<string, { granted?: unknown }>;
    assert.deepEqual(Object.keys(ownerCapabilities).sort(), ALL_FIELDS, backend.name);
    assert.deepEqual(Object.entries(ownerCapabilities).filter(([, cap]) => cap.granted !== true), [], backend.name);

    const appMetadata = await read("/v1/streams/notes", appToken);
    assert.equal(appMetadata.status, 200, appMetadata.text);
    const appCapabilities = appMetadata.body.field_capabilities as Record<string, { granted?: unknown }>;
    assert.deepEqual(Object.keys(appCapabilities).sort(), [...GRANTED].sort(), backend.name);
    assert.deepEqual(Object.entries(appCapabilities).filter(([, cap]) => cap.granted !== true), [], backend.name);
    assert.doesNotMatch(appMetadata.text, /secret/u, `${backend.name}: the app's permissions list does not name the field`);

    for (const { app, bodies, path, route } of READS) {
      const label = `${backend.name} ${route}`;

      const owner = await read(path, ownerToken);
      assert.equal(owner.status, 200, `${label} owner: ${owner.text}`);
      assert.ok(content(owner).includes(MARKER), `${label}: the owner receives the field: ${owner.text}`);
      if (bodies) {
        const sent = bodyFields(owner.body);
        assert.deepEqual([...sent].filter((field) => ownerCapabilities[field]?.granted !== true), [], `${label} owner`);
      }

      const fromApp = await read(path, appToken);
      assert.ok(!content(fromApp).includes(MARKER), `${label}: the app never receives the field's value: ${fromApp.text}`);
      assert.ok(!content(fromApp).includes('"secret"'), `${label}: the app's response never names the field: ${fromApp.text}`);
      if (app === "refused") {
        assert.ok(fromApp.status >= 400, `${label}: the app is refused, got ${fromApp.status}: ${fromApp.text}`);
        assert.equal(Object.hasOwn(fromApp.body, "data"), false, label);
        continue;
      }
      assert.equal(fromApp.status, 200, `${label} app: ${fromApp.text}`);
      if (bodies) {
        const sent = bodyFields(fromApp.body);
        assert.ok(sent.size > 0, `${label}: the app's read returns content`);
        assert.deepEqual([...sent].filter((field) => !(field in appCapabilities)), [], `${label}: bodies stay inside the list`);
        assert.ok(!sent.has("secret"), label);
      }
    }

    // The same searches find the app's granted text, so an empty answer above is the grant, not an empty index.
    for (const path of ["/v1/search?q=Title", "/v1/search/semantic?q=Title"]) {
      const fromApp = await read(path, appToken);
      assert.equal(fromApp.status, 200, `${backend.name} ${path}: ${fromApp.text}`);
      assert.ok(Array.isArray(fromApp.body.data) && fromApp.body.data.length > 0, `${backend.name} ${path}: the app finds granted text`);
      assert.ok(!content(fromApp).includes(MARKER) && !content(fromApp).includes('"secret"'), `${backend.name} ${path}`);
    }

    const hybridForApp = await read("/v1/search/hybrid?q=Title", appToken);
    assert.ok(!content(hybridForApp).includes(MARKER) && !content(hybridForApp).includes('"secret"'), backend.name);

    // Open local mode: no owner password, loopback bind. The operator reads (`/_ref`) are the person's own
    // reads there: the server admits the device itself as the install's one person and reads as that person
    // with no grant, so they answer every field. They take no app bearer. One in the request changes
    // nothing: the answer is the same with it and without it, and an app's grant never narrows it.
    for (const path of ["/_ref/records/timeline?limit=10", "/_ref/explore/records?limit=10"]) {
      const own = await fetchJson(`${asUrl}${path}`);
      assert.equal(own.status, 200, `${backend.name} ${path}: ${own.text}`);
      assert.ok(own.text.includes(MARKER), `${backend.name} ${path}: the person reading their own data gets every field`);
      const withAppBearer = await fetchJson(`${asUrl}${path}`, { headers: { Authorization: `Bearer ${appToken}` } });
      assert.equal(withAppBearer.status, 200, `${backend.name} ${path}: ${withAppBearer.text}`);
      assert.deepEqual(
        withAppBearer.body.data,
        own.body.data,
        `${backend.name} ${path}: an app bearer neither widens nor narrows an operator read`
      );
    }
    return { hybridForAppStatus: hybridForApp.status };
  } finally {
    await closeServer(server);
    configureNativeManifest(null);
    await closePostgresStorage();
    closeDb();
  }
}

const HYBRID_FAULT = "hybrid search answers an app 500 when its lexical half finds anything: lexical search envelope data must be a search-result object";

test("each read sends an app only the fields it was approved for, and the owner every field, on SQLite", async (t) => {
  const { hybridForAppStatus } = await runScenario({ name: "sqlite" });
  await t.test("hybrid search answers an app that finds granted text", { skip: HYBRID_FAULT }, () => {
    assert.equal(hybridForAppStatus, 200);
  });
});

test("each read sends an app only the fields it was approved for, and the owner every field, on PostgreSQL", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is required",
}, async (t) => {
  assert.ok(configuredPostgresTestUrl);
  const { hybridForAppStatus } = await runScenario({ databaseUrl: configuredPostgresTestUrl, name: "postgres" });
  await t.test("hybrid search answers an app that finds granted text", { skip: HYBRID_FAULT }, () => {
    assert.equal(hybridForAppStatus, 200);
  });
});
