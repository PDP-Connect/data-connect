// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Preparing pairwise identity must not change what a token check or a read returns. These tests run the real AS
 * and RS with real tokens:
 *
 *   - an owner and a client token check carry no `pdpp_instance_bindings`, writes nothing, and still answers the
 *     same when the pairwise tables are unavailable;
 *   - a record read by the stored instance id still returns the record;
 *   - after a boot from a database that predates pairwise identity, start-up records which source each existing
 *     instance belongs to, and the earlier grant and token read as before.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureNativeManifest, registerConnector } from "../server/auth.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { introspectionHeaders } from "./helpers/introspection.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

interface JsonObject {
  // biome-ignore lint/suspicious/noExplicitAny: HTTP JSON test boundary.
  [key: string]: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

type Server = Awaited<ReturnType<typeof startServer>>;

const CLIENT_ID = "concert_recommendation_app";
const OWNER_CLIENT_ID = "cli_longview";
const OWNER_ID = "pairwise_as_bindings_owner";
const POSTGRES_URL = configuredPostgresTestUrl;

const stream = {
  name: "notes",
  primary_key: ["id"],
  schema: {
    properties: { id: { type: "string" }, title: { type: "string" } },
    required: ["id"],
    type: "object",
  },
  selection: { fields: true, resources: true },
  semantics: "mutable_state",
};

function nativeSource(sourceId: string, connectorKey: string): JsonObject {
  return {
    source_declaration: {
      declaration_version: "pairwise-as-bindings-v1",
      display: { name: "Pairwise AS bindings" },
      extensions: {},
      protocol_version: "0.1.0",
      publisher: { id: "https://publishers.example/pdpp-test" },
      source: { id: sourceId, kind: "provider_native" },
      streams: [stream],
    },
    storage_binding: { connector_id: connectorKey },
    streams: [stream],
  };
}

async function fetchJson(
  url: string,
  init: RequestInit = {}
): Promise<{ body: JsonObject; status: number; text: string }> {
  const response = await fetch(url, init);
  const text = await response.text();
  let body: JsonObject = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* keep the raw text */
  }
  return { body, status: response.status, text };
}

async function ownerToken(asUrl: string): Promise<string> {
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

async function approveClientGrant(asUrl: string, sourceId: string): Promise<{ approval: string; token: string }> {
  const initiated = await fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/pairwise-as-bindings-test",
          source: { id: sourceId, kind: "provider_native" },
          streams: [{ fields: ["id", "title"], name: "notes" }],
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
    body: JSON.stringify({
      approval_review_revision: review.body.approval_review_revision,
      request_uri: initiated.body.request_uri,
    }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(approved.status, 200, approved.text);
  return { approval: approved.text, token: String(approved.body.token) };
}

async function introspect(
  asUrl: string,
  token: string,
  headers = introspectionHeaders("application/x-www-form-urlencoded")
) {
  return fetchJson(`${asUrl}/introspect`, { body: new URLSearchParams({ token }).toString(), headers, method: "POST" });
}

function detail(rsUrl: string, token: string, query = "") {
  return fetchJson(`${rsUrl}/v1/streams/notes/records/n1${query}`, { headers: { Authorization: `Bearer ${token}` } });
}

async function startAs(
  options: { dbPath: string; databaseUrl?: string | undefined },
  sourceId: string,
  connectorKey: string
) {
  const server = await startServer({
    asPort: 0,
    ...(options.databaseUrl ? { databaseUrl: options.databaseUrl, storageBackend: "postgres" as const } : {}),
    dbPath: options.dbPath,
    nativeManifest: nativeSource(sourceId, connectorKey),
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    reconcilePolyfillManifests: false,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  } as Parameters<typeof startServer>[0]);
  return server as Server & { asPort: number; rsPort: number };
}

async function scenario(
  databaseUrl: string | undefined,
  run: (ctx: {
    boot: () => Promise<{ asUrl: string; rsUrl: string; stop: () => Promise<void> }>;
    connectorKey: string;
    instanceId: string;
    sourceId: string;
  }) => Promise<void>
) {
  const suffix = `${databaseUrl ? "pg" : "sqlite"}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  const dir = mkdtempSync(join(tmpdir(), "pairwise-as-bindings-"));
  const dbPath = databaseUrl ? ":memory:" : join(dir, "pdpp.sqlite");
  const sourceId = `https://sources.example/${suffix}`;
  const connectorKey = `pairwise_as_bindings_${suffix}`;
  let running: Server | null = null;
  const boot = async () => {
    const server = await startAs({ databaseUrl, dbPath }, sourceId, connectorKey);
    running = server;
    return {
      asUrl: `http://localhost:${server.asPort}`,
      rsUrl: `http://localhost:${server.rsPort}`,
      stop: async () => {
        await closeTestServer(server);
        configureNativeManifest(null);
        await closePostgresStorage();
        closeDb();
        running = null;
      },
    };
  };
  try {
    await run({ boot, connectorKey, instanceId: `cin_${suffix}`, sourceId });
  } finally {
    if (running) {
      await closeTestServer(running);
    }
    configureNativeManifest(null);
    await closePostgresStorage();
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
}

async function seed(ctx: { connectorKey: string; instanceId: string }) {
  const manifest = withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: ctx.connectorKey,
      connector_key: ctx.connectorKey,
      display_name: "Pairwise AS bindings",
      manifest_uri: `https://implementations.example/connectors/${ctx.connectorKey}`,
      protocol_version: "0.1.0",
      streams: [stream],
      version: "1.0.0",
    },
    { sourceId: `https://implementations.example/connectors/${ctx.connectorKey}` }
  );
  await registerConnector(manifest);
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: ctx.connectorKey,
    connectorInstanceId: ctx.instanceId,
    createdAt: now,
    displayName: "Pairwise AS bindings",
    ownerSubjectId: OWNER_ID,
    sourceBinding: { fixture: ctx.instanceId },
    sourceBindingKey: ctx.instanceId,
    sourceKind: "manual",
    status: "active",
    updatedAt: now,
  });
  await ingestRecord(
    { connector_id: ctx.connectorKey, connector_instance_id: ctx.instanceId },
    { data: { id: "n1", title: "Title n1" }, key: "n1", stream: "notes" }
  );
}

async function authorityRows(): Promise<number> {
  const sql = "SELECT COUNT(*) AS n FROM pairwise_as_instance_authority";
  return isPostgresStorageBackend()
    ? Number((await postgresQuery<{ n: string }>(sql)).rows[0]?.n)
    : (getDb().prepare(sql).get<{ n: number }>()?.n ?? 0);
}

/** An introspection answer without the per-call trace id. */
function stable(response: { body: JsonObject }): JsonObject {
  const rest = { ...response.body };
  delete rest.trace_id;
  return rest;
}

async function dropPairwiseTables(): Promise<void> {
  // Every pairwise table: this is also the state of a database from before pairwise identity had a producer.
  for (const table of [
    "pairwise_as_instance_authority_versions",
    "pairwise_as_instance_authority",
    "pairwise_identity_handles",
    "pairwise_trusted_client_sectors",
    "pairwise_identity_legacy_backfills",
    "pairwise_identity_root_keys",
    "pairwise_identity_deployment",
  ]) {
    if (isPostgresStorageBackend()) {
      await postgresQuery(`DROP TABLE IF EXISTS ${table} CASCADE`);
    } else {
      getDb().prepare(`DROP TABLE IF EXISTS ${table}`).run();
    }
  }
}

async function realAs(databaseUrl: string | undefined) {
  await scenario(databaseUrl, async (ctx) => {
    const first = await ctx.boot();
    let clientToken: string;
    let approval: string;
    try {
      await seed(ctx);
      const owner = await ownerToken(first.asUrl);
      const client = await approveClientGrant(first.asUrl, ctx.sourceId);
      clientToken = client.token;
      approval = client.approval;

      // A token check carries no bindings and writes nothing: nothing reads them yet.
      const clientInfo = await introspect(first.asUrl, clientToken);
      const ownerInfo = await introspect(first.asUrl, owner);
      for (const info of [clientInfo, ownerInfo]) {
        assert.equal(info.body.active, true, info.text);
        assert.ok(!info.text.includes("pdpp_instance_bindings"), info.text);
      }
      assert.equal(await authorityRows(), 0, "a token check recorded authority");

      // With the pairwise tables unavailable the answers are the same ones.
      await dropPairwiseTables();
      const clientAgain = await introspect(first.asUrl, clientToken);
      const ownerAgain = await introspect(first.asUrl, owner);
      assert.deepEqual(stable(clientAgain), stable(clientInfo));
      assert.deepEqual(stable(ownerAgain), stable(ownerInfo));

      // Record reads by the stored instance id are unchanged.
      for (const token of [clientToken, owner]) {
        const read = await detail(first.rsUrl, token, `?connection_id=${ctx.instanceId}&connector_id=${ctx.connectorKey}`);
        assert.equal(read.status, 200, read.text);
      }
    } finally {
      await first.stop();
    }
    // The PostgreSQL test guard refuses to reopen a database that already holds records.
    if (databaseUrl) {
      return;
    }

    // The next boot rebuilds identity state and records which source the existing instance belongs to; the grant
    // and token made earlier read as before.
    const second = await ctx.boot();
    try {
      assert.equal(await authorityRows(), 1, "boot recorded authority for the existing instance");
      const info = await introspect(second.asUrl, clientToken);
      assert.equal(info.body.active, true, info.text);
      assert.ok(!info.text.includes("pdpp_instance_bindings"), info.text);
      const read = await detail(second.rsUrl, clientToken, `?connection_id=${ctx.instanceId}`);
      assert.equal(read.status, 200, read.text);

      // No client-facing AS response carries the member.
      const wrongCaller = await introspect(second.asUrl, clientToken, {
        Authorization: "Basic Y2xpZW50Ondyb25n",
        "Content-Type": "application/x-www-form-urlencoded",
      });
      assert.equal(wrongCaller.status, 401);
      const revoked = await fetchJson(`${second.asUrl}/grants/${info.body.grant_id}/revoke`, {
        headers: { Authorization: `Bearer ${clientToken}` },
        method: "POST",
      });
      for (const surface of [wrongCaller.text, approval, revoked.text]) {
        assert.ok(!surface.includes("pdpp_instance_bindings"), surface);
      }
    } finally {
      await second.stop();
    }
  });
}

test("real AS and RS: token checks and reads are unchanged by pairwise preparation, and boot records authority on SQLite", () =>
  realAs(undefined));

test(
  "real AS and RS: token checks and reads are unchanged by pairwise preparation on PostgreSQL",
  {
    skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is required",
  },
  () => realAs(POSTGRES_URL)
);
