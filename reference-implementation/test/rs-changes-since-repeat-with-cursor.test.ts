// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "List records": a page cursor is bound to the query context of the first page, including its `changes_since`
 * token. An app that repeats the same `changes_since` with each page's cursor keeps paging the one session; a
 * cursor sent without it, one issued for another bookmark, or one that is not a changes cursor, is `invalid_cursor`.
 * Real route.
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

async function pageAll(rsUrl: string, token: string, first: string, rest = first): Promise<{ ids: string[]; pages: JsonObject[] }> {
  const ids: string[] = [];
  const pages: JsonObject[] = [];
  let url: string | null = `${rsUrl}${first}`;
  while (url) {
    const page = await fetchJson(url, bearer(token));
    assert.equal(page.status, 200, JSON.stringify(page.body));
    pages.push(page.body);
    ids.push(...page.body.data.map((record: JsonObject) => record.id));
    url = page.body.has_more ? `${rsUrl}${rest}&cursor=${encodeURIComponent(page.body.next_cursor)}` : null;
    assert.ok(pages.length < 20, "paging ends");
  }
  return { ids, pages };
}

type Section = "repeat" | "foreign";

async function runScenario(backend: Backend, section: Section): Promise<void> {
  const suffix = `${backend.name}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  const connectorKey = `rs_cursor_repeat_${suffix}`;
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
      displayName: "Repeated changes_since",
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
    await issueOwnerToken(asUrl);
    const token = await approveClientGrant(asUrl, sourceId);
    const list = (query: string) => fetchJson(`${rsUrl}/v1/streams/${query}`, bearer(token));

    // The public registry emits opaque references even for one ordinary connection.
    const initial = await list("notes/records?limit=1");
    assert.equal(initial.status, 200);
    assert.match(String(initial.body.next_cursor), /^pdc_[A-Za-z0-9_-]{32}$/);
    const continuation = await list(`notes/records?limit=3&cursor=${encodeURIComponent(String(initial.body.next_cursor))}`);
    assert.equal(continuation.status, 200, JSON.stringify(continuation.body));
    assert.ok(continuation.body.data.length > 0);
    const terminalPage = await list("notes/records?changes_since=beginning&limit=100");
    assert.equal(terminalPage.status, 200);
    assert.match(String(terminalPage.body.next_changes_since), /^pdc_[A-Za-z0-9_-]{32}$/);
    const resumed = await list(`notes/records?limit=2&changes_since=${encodeURIComponent(String(terminalPage.body.next_changes_since))}`);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));

    // Core: a token belongs to the grant, stream, fields and filters it was asked with; another use is invalid_cursor.
    const reused: [string, string][] = [
      ["cursor", String(initial.body.next_cursor)],
      ["changes_since", String(terminalPage.body.next_changes_since)],
    ];
    const otherGrant = await approveClientGrant(asUrl, sourceId);
    const otherOwner = await issueOwnerToken(asUrl);
    for (const [param, held] of reused) {
      const query = `notes/records?${param}=${encodeURIComponent(held)}`;
      const attempts = [
        ["other fields", await list(`${query}&fields=id`)],
        ["another grant", await fetchJson(`${rsUrl}/v1/streams/${query}`, bearer(otherGrant))],
        ["the owner", await fetchJson(`${rsUrl}/v1/streams/${query}`, bearer(otherOwner))],
        ["not a token", await list(`notes/records?${param}=nonsense`)],
      ] as const;
      for (const [use, answer] of attempts) {
        assert.equal(answer.status, 400, `${param} under ${use}: ${JSON.stringify(answer.body)}`);
        assert.equal(answer.body.error?.code, "invalid_cursor", `${param} under ${use}`);
      }
    }
    // A readable sync token from before tokens were bound is expired, so the app starts again.
    const unbound = Buffer.from(JSON.stringify({ kind: "changes_since", version: 1 })).toString("base64");
    const old = await list(`notes/records?changes_since=${encodeURIComponent(unbound)}`);
    assert.equal(old.status, 410, JSON.stringify(old.body));
    assert.equal(old.body.error?.code, "cursor_expired");

    if (section === "repeat") {
      // The app repeats its changes_since on every page request, as it did on the first.
      const walked = await pageAll(
        rsUrl,
        token,
        "/v1/streams/notes/records?changes_since=beginning&limit=2",
        "/v1/streams/notes/records?changes_since=beginning&limit=2"
      );
      assert.equal(new Set(walked.ids).size, RECORD_IDS.length, `${backend.name}: every record once`);
      assert.equal(walked.ids.length, RECORD_IDS.length, `${backend.name}: no record repeated`);
      for (const [index, page] of walked.pages.entries()) {
        const terminal = index === walked.pages.length - 1;
        assert.equal(Object.hasOwn(page, "next_changes_since"), terminal, `${backend.name} page ${index}`);
      }
      assert.equal(walked.pages.length, 3);
      // The server's own link goes on with the session.
      const first = await list("notes/records?changes_since=beginning&limit=2");
      const linked = await fetchJson(`${rsUrl}${first.body.links.next}`, bearer(token));
      assert.equal(linked.status, 200, JSON.stringify(linked.body));
      assert.deepEqual(linked.body.data, walked.pages[1]?.data);
      // The cursor without the session's changes_since is another question.
      const cursorOnly = await list(`notes/records?limit=2&cursor=${encodeURIComponent(String(first.body.next_cursor))}`);
      assert.equal(cursorOnly.status, 400, JSON.stringify(cursorOnly.body));
      assert.equal(cursorOnly.body.error?.code, "invalid_cursor");
      // A cursor issued for the beginning bookmark is not valid for a later one.
      const finished = await list("notes/records?changes_since=beginning&limit=100");
      const later = encodeURIComponent(String(finished.body.next_changes_since));
      const mismatch = await list(
        `notes/records?changes_since=${later}&limit=2&cursor=${encodeURIComponent(String(first.body.next_cursor))}`
      );
      assert.equal(mismatch.status, 400, JSON.stringify(mismatch.body));
      assert.equal(mismatch.body.error?.code, "invalid_cursor");
    }

    if (section === "foreign") {
      // A cursor that is not a changes cursor (here: a plain list cursor) is refused beside changes_since.
      const plain = await list("notes/records?limit=2");
      assert.ok(plain.body.next_cursor, "plain list gives a cursor");
      const mixed = await list(
        `notes/records?changes_since=beginning&limit=2&cursor=${encodeURIComponent(String(plain.body.next_cursor))}`
      );
      assert.equal(mixed.status, 400, JSON.stringify(mixed.body));
      assert.equal(mixed.body.error?.code, "invalid_cursor");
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

const pg = { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is required" };
test("a session paged with its own changes_since reaches every record once on SQLite", () =>
  runScenario({ name: "sqlite" }, "repeat"));
test("a session paged with its own changes_since on PostgreSQL", pg, () => {
  assert.ok(POSTGRES_URL);
  return runScenario({ databaseUrl: POSTGRES_URL, name: "postgres" }, "repeat");
});
test("a cursor that is not a changes cursor beside changes_since is invalid_cursor on SQLite", () =>
  runScenario({ name: "sqlite" }, "foreign"));
test("a cursor that is not a changes cursor beside changes_since is invalid_cursor on PostgreSQL", pg, () => {
  assert.ok(POSTGRES_URL);
  return runScenario({ databaseUrl: POSTGRES_URL, name: "postgres" }, "foreign");
});
