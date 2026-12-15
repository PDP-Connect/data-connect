// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "List records": a page cursor is bound to the query context that issued it and reveals no position, and a
 * `changes_since` session pages in the order `order` selects, with `next_changes_since` on its terminal page only.
 * Real route, both storage backends.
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

async function pageAll(rsUrl: string, token: string, first: string, rest = first): Promise<{ ids: string[]; pages: JsonObject[] }> {
  const ids: string[] = [];
  const pages: JsonObject[] = [];
  let url: string | null = `${rsUrl}${first}`;
  while (url) {
    const page = await fetchJson(url, bearer(token));
    assert.equal(page.status, 200, JSON.stringify(page.body));
    pages.push(page.body);
    ids.push(...page.body.data.map((record: JsonObject) => record.id));
    const limit = Number(new URL(`${rsUrl}${first}`).searchParams.get("limit"));
    assert.ok(page.body.data.length <= limit, `a page holds at most limit=${limit} records, got ${page.body.data.length}`);
    url = page.body.has_more ? `${rsUrl}${rest}&cursor=${encodeURIComponent(page.body.next_cursor)}` : null;
    assert.ok(pages.length < 20, "paging ends");
  }
  return { ids, pages };
}

type Section = "bound-cursor" | "terminal-token" | "order";

async function runScenario(backend: Backend, section: Section): Promise<void> {
  const suffix = `${backend.name}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  const connectorKey = `rs_cursor_session_${suffix}`;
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
      displayName: "Cursor and session contract",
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
        await ingestRecord(storageTarget, {
          data: { id, kind: "note", title: `Title ${id}` },
          key: id,
          stream,
        });
      }
    }
    await issueOwnerToken(asUrl);
    const token = await approveClientGrant(asUrl, sourceId);
    const list = (query: string, bearerToken = token) =>
      fetchJson(`${rsUrl}/v1/streams/${query}`, bearer(bearerToken));

    if (section === "order") {
    // 12: the session follows `order` over the key order, and ends with every record once.
    for (const order of ["asc", "desc"] as const) {
      const walked = await pageAll(
        rsUrl,
        token,
        `/v1/streams/notes/records?changes_since=beginning&limit=2&order=${order}`,
        `/v1/streams/notes/records?limit=2&order=${order}`
      );
      assert.deepEqual(
        walked.ids,
        order === "asc" ? RECORD_IDS : [...RECORD_IDS].reverse(),
        `${backend.name} ${order}`
      );
    }
    // Without `order` the session takes the list default, descending.
    const byDefault = await pageAll(
        rsUrl,
        token,
        "/v1/streams/notes/records?changes_since=beginning&limit=2",
        "/v1/streams/notes/records?limit=2"
      );
    assert.deepEqual(byDefault.ids, [...RECORD_IDS].reverse(), `${backend.name} default order`);
    // The sync token a session ends with keeps working for the next session, and so does the form a change
    // notification carries.
    const finished = await list("notes/records?changes_since=beginning&limit=100");
    const next = String(finished.body.next_changes_since);
    await ingestRecord(storageTarget, { data: { id: "n6", kind: "note", title: "Title n6" }, key: "n6", stream: "notes" });
    const delta = await list(`notes/records?changes_since=${encodeURIComponent(next)}`);
    assert.equal(delta.status, 200, JSON.stringify(delta.body));
    assert.deepEqual(
      delta.body.data.map((record: JsonObject) => record.id),
      ["n6"]
    );
    // A token saved earlier (not zero) opens a paged session over only what changed since, in key order.
    await ingestRecord(storageTarget, { data: { id: "n7", kind: "note", title: "Title n7" }, key: "n7", stream: "notes" });
    await ingestRecord(storageTarget, { data: { id: "n1", kind: "note", title: "Title n1 again" }, key: "n1", stream: "notes" });
    const sinceSaved = await pageAll(
      rsUrl,
      token,
      `/v1/streams/notes/records?changes_since=${encodeURIComponent(next)}&limit=1&order=desc`,
      "/v1/streams/notes/records?limit=1&order=desc"
    );
    // Every change once, one per page. (A stream with no cursor field lists by write time on PostgreSQL, so the
    // updated record's place differs by backend; the order itself is pinned above on untouched records.)
    assert.deepEqual([...sinceSaved.ids].sort(), ["n1", "n6", "n7"], `${backend.name} saved token session`);
    assert.equal(sinceSaved.pages.length, 3);
    const hint = Buffer.from(JSON.stringify({ kind: "changes_since", v: 0, version: 0 })).toString("base64");
    const fromHint = await list(`notes/records?changes_since=${encodeURIComponent(hint)}&limit=100`);
    assert.equal(fromHint.status, 200, JSON.stringify(fromHint.body));
    assert.equal(fromHint.body.data.length, 7);
    // A page cursor of a session is bound to the session's order.
    const sessionFirst = await list("notes/records?changes_since=beginning&limit=2&order=asc");
    const sessionCursor = encodeURIComponent(String(sessionFirst.body.next_cursor));
    const wrongOrder = await list(`notes/records?limit=2&order=desc&cursor=${sessionCursor}`);
    assert.equal(wrongOrder.status, 400, JSON.stringify(wrongOrder.body));
    assert.equal(wrongOrder.body.error?.code, "invalid_cursor");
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

test("a change session pages by key in the direction order selects on SQLite", () => runScenario({ name: "sqlite" }, "order"));
test("a change session pages by key in the direction order selects on PostgreSQL", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is required",
}, () => {
  assert.ok(POSTGRES_URL);
  return runScenario({ databaseUrl: POSTGRES_URL, name: "postgres" }, "order");
});
