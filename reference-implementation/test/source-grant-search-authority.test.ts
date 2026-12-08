// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which records the three searches return to an app approved for one source.
 *
 * Risk: an app approved for source A (or only for some records of A) is sent a record of source B, or a
 * record of A it was not approved for, by one of the searches; or a search answers an error instead.
 *
 * Oracle: the real server over HTTP on both storage backends, two sources holding the same words. The
 * app is approved for A. Each search (words, meaning, both) must return exactly the approved records of A,
 * every hit naming A's connector and A's connection, and none of B's. The same holds when the approval names
 * only some records of A. Every search answers 200 with a non-empty list: an empty list or an error is a failure.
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
const OWNER_ID = "source_grant_search_owner";
const SEARCHES = [
  { name: "words", path: "/v1/search?q=Alpine" },
  { name: "meaning", path: "/v1/search/semantic?q=Alpine" },
  { name: "both", path: "/v1/search/hybrid?q=Alpine" },
] as const;

function notesStream(): JsonObject {
  return {
    name: "notes",
    primary_key: ["id"],
    query: { search: { lexical_fields: ["title"], semantic_fields: ["title"] } },
    schema: {
      properties: { id: { type: "string" }, title: { type: "string" } },
      required: ["id"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  };
}

function runtimeManifest(connectorKey: string, sourceId: string): JsonObject {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: connectorKey,
      connector_key: connectorKey,
      display_name: "Source grant search",
      manifest_uri: `https://implementations.example/connectors/${connectorKey}`,
      protocol_version: "0.1.0",
      streams: [notesStream()],
      version: "1.0.0",
    },
    { sourceId }
  );
}

function localFulfillment(sourceId: string, connectorKey: string): JsonObject {
  return {
    source_declaration: {
      declaration_version: "source-grant-search-v1",
      display: { name: "Source grant search" },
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

async function approveClientGrant(asUrl: string, sourceId: string, resources: string[] | null): Promise<string> {
  const initiated = await fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/source-grant-search-test",
          source: { id: sourceId, kind: "provider_native" },
          streams: [{ fields: ["id", "title"], name: "notes", ...(resources ? { resources } : {}) }],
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

interface Hit {
  connection_id?: unknown;
  connector_id?: unknown;
  connector_instance_id?: unknown;
  record_key?: unknown;
  stream?: unknown;
}

interface Observed {
  connectorKeyA: string;
  instanceA: string;
  /** Per search name: the status and the hits an app approved for A (all records, then only n1) receives. */
  whole: Record<string, { hits: Hit[]; status: number; text: string }>;
  onlyN1: Record<string, { hits: Hit[]; status: number; text: string }>;
}

async function runScenario(backend: Backend): Promise<Observed> {
  const suffix = `${backend.name}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  const connectorKeyA = `source_grant_search_a_${suffix}`;
  const connectorKeyB = `source_grant_search_b_${suffix}`;
  const instanceA = `cin_a_${suffix}`;
  const instanceB = `cin_b_${suffix}`;
  const sourceA = `https://sources.example/a/${suffix}`;
  const sourceB = `https://sources.example/b/${suffix}`;
  let server: TestServer | null = null;

  try {
    server = (await startServer({
      ownerAuthSubjectId: OWNER_ID,
      asPort: 0,
      ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" as const } : {}),
      dbPath: ":memory:",
      hybridRetrievalSupported: true,
      lexicalRetrievalSupported: true,
      nativeManifest: localFulfillment(sourceA, connectorKeyA),
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      reconcilePolyfillManifests: false,
      rsPort: 0,
      semanticRetrievalSupported: true,
      startClientEventDeliveryWorker: false,
    })) as TestServer;

    await registerConnector(runtimeManifest(connectorKeyA, sourceA));
    await registerConnector(runtimeManifest(connectorKeyB, sourceB));
    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;

    const now = new Date().toISOString();
    for (const [connectorId, connectorInstanceId] of [
      [connectorKeyA, instanceA],
      [connectorKeyB, instanceB],
    ] as const) {
      await createRequestConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId,
        createdAt: now,
        displayName: "Source grant search",
        ownerSubjectId: OWNER_ID,
        sourceBinding: { fixture: connectorInstanceId },
        sourceBindingKey: connectorInstanceId,
        sourceKind: "manual",
        status: "active",
        updatedAt: now,
      });
    }
    // Source A holds n1 and n2; source B holds b1 and a record that shares A's key (n1): all say "Alpine".
    for (const id of ["n1", "n2"]) {
      await ingestRecord(
        { connector_id: connectorKeyA, connector_instance_id: instanceA },
        { data: { id, title: `Alpine note ${id}` }, key: id, stream: "notes" }
      );
    }
    for (const id of ["b1", "n1"]) {
      await ingestRecord(
        { connector_id: connectorKeyB, connector_instance_id: instanceB },
        { data: { id, title: `Alpine other source ${id}` }, key: id, stream: "notes" }
      );
    }

    const search = async (token: string) => {
      const out: Observed["whole"] = {};
      for (const { name, path } of SEARCHES) {
        const response = await fetchJson(`${rsUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });
        out[name] = {
          hits: Array.isArray(response.body.data) ? (response.body.data as Hit[]) : [],
          status: response.status,
          text: response.text,
        };
      }
      return out;
    };
    const whole = await search(await approveClientGrant(asUrl, sourceA, null));
    const onlyN1 = await search(await approveClientGrant(asUrl, sourceA, ["n1"]));
    return { connectorKeyA, instanceA, onlyN1, whole };
  } finally {
    await closeServer(server);
    configureNativeManifest(null);
    await closePostgresStorage();
    closeDb();
  }
}

async function registerChecks(t: test.TestContext, observed: Observed): Promise<void> {
  const exact = (label: string, got: Observed["whole"], expectedKeys: string[]) =>
    t.test(label, () => {
      for (const { name } of SEARCHES) {
        const answer = got[name];
        assert.ok(answer, name);
        const { hits, status, text } = answer;
        assert.equal(status, 200, `${name}: ${text}`);
        assert.deepEqual(
          hits.map((hit) => hit.record_key).sort(),
          expectedKeys,
          `${name}: exactly the approved records of source A, none of source B (B holds b1 and its own n1): ${text}`
        );
        for (const hit of hits) {
          assert.equal(hit.stream, "notes", name);
          assert.equal(hit.connector_id, observed.connectorKeyA, `${name}: the hit names source A's connector`);
          assert.equal(hit.connector_instance_id, observed.instanceA, `${name}: the hit names source A's connection`);
          assert.equal(hit.connection_id, observed.instanceA, name);
        }
      }
    });
  await exact("an app approved for source A is sent exactly A's records, each naming A", observed.whole, ["n1", "n2"]);
  await exact("an app approved for only record n1 of source A is sent only that record", observed.onlyN1, ["n1"]);
}

test("an app approved for one source gets only that source's records from every search, on SQLite", async (t) => {
  await registerChecks(t, await runScenario({ name: "sqlite" }));
});

test("an app approved for one source gets only that source's records from every search, on PostgreSQL", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is required",
}, async (t) => {
  assert.ok(configuredPostgresTestUrl);
  await registerChecks(t, await runScenario({ databaseUrl: configuredPostgresTestUrl, name: "postgres" }));
});
