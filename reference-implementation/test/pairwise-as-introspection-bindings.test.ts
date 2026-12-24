// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The authorization server's introspection response is the only carrier of
 * `pdpp_instance_bindings` (spec-core, introspection response). These tests run
 * the real AS and RS with real tokens:
 *
 *   - the RS caller receives one binding per approved stream and instance, and an
 *     app reads a record through the handle the AS issued, never the stored id;
 *   - no client-facing AS response contains the member;
 *   - a grant and token made before pairwise identity state existed still read
 *     after the next boot, with no re-consent.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureNativeManifest, registerConnector } from "../server/auth.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { closePostgresStorage, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { readPairwiseAsInstanceAuthority, recordPairwiseAsInstanceAuthority } from "../server/pairwise-as-context.ts";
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
// The owner subject the server issues. A form `subject_id` no longer picks it: the subject comes from the owner
// session, which on a one-owner install is the default owner subject.
const OWNER_ID = OWNER_AUTH_DEFAULT_SUBJECT_ID;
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
          purpose_description: "Use this data for pairwise as bindings test.",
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
      confirm_reviewed_decision: "1", request_uri: initiated.body.request_uri,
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

async function forgetPairwiseState(): Promise<void> {
  // The state of a database created before pairwise identity had a producer: no deployment, keys, sectors,
  // handles or instance authority. Tokens, grants and instances are untouched.
  const tables = [
    "pairwise_as_instance_authority_versions",
    "pairwise_as_instance_authority",
    "pairwise_identity_handles",
    "pairwise_trusted_client_sectors",
    "pairwise_identity_legacy_backfills",
    "pairwise_identity_root_keys",
    "pairwise_identity_deployment",
  ];
  for (const table of tables) {
    if (isPostgresStorageBackend()) {
      await postgresQuery(`DELETE FROM ${table}`);
    } else {
      getDb().prepare(`DELETE FROM ${table}`).run();
    }
  }
}

async function authorityRows(): Promise<number> {
  const sql = "SELECT COUNT(*) AS n FROM pairwise_as_instance_authority";
  return isPostgresStorageBackend()
    ? Number((await postgresQuery<{ n: string }>(sql)).rows[0]?.n)
    : (getDb().prepare(sql).get<{ n: number }>()?.n ?? 0);
}

function bindingsOf(response: { body: JsonObject; text: string }): JsonObject[] {
  assert.ok(Array.isArray(response.body.pdpp_instance_bindings), response.text);
  return response.body.pdpp_instance_bindings;
}

async function realAsBindings(databaseUrl: string | undefined) {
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

      // The RS caller gets the producer's bindings: handles for the app, stored ids only as rs_instance.
      const clientInfo = await introspect(first.asUrl, clientToken);
      assert.equal(clientInfo.body.active, true, clientInfo.text);
      const [binding, ...extra] = bindingsOf(clientInfo);
      assert.equal(extra.length, 0);
      assert.deepEqual(
        { rs_instance: binding?.rs_instance, source_id: binding?.source_id, stream: binding?.stream },
        { rs_instance: ctx.instanceId, source_id: ctx.sourceId, stream: "notes" }
      );
      assert.match(String(binding?.instance_id), /^inst_v1_/);
      assert.notEqual(binding?.instance_id, ctx.instanceId);

      // Core 2001: the element carries the whole grant as the app sees it, named by the app's own handles.
      const element = (clientInfo.body.authorization_details as JsonObject[])[0];
      const grant = element?.grant as { grant_id: string; streams: JsonObject[] } | undefined;
      assert.equal(grant?.grant_id, clientInfo.body.grant_id);
      assert.deepEqual(grant?.streams[0]?.instance_ids, [binding?.instance_id]);
      assert.ok(Array.isArray(grant?.streams[0]?.required_fields));
      assert.ok(!JSON.stringify(grant).includes(ctx.instanceId), "the grant named the stored instance id");

      // The instance was created after boot, so this introspection recorded its authority: the transition repair
      // in `repairAuthorityForGrant`. When creating an instance records it, this becomes `0`.
      assert.equal(await authorityRows(), 1, "introspection recorded authority for an instance created after boot");

      const ownerInfo = await introspect(first.asUrl, owner);
      const [ownerBinding] = bindingsOf(ownerInfo);
      assert.deepEqual(Object.keys(ownerBinding ?? {}).sort(), ["instance_id", "rs_instance", "source_id"]);
      assert.match(String(ownerBinding?.instance_id), /^inst_v1_/);
      assert.equal(ownerBinding?.rs_instance, ctx.instanceId);
      assert.notEqual(ownerBinding?.instance_id, binding?.instance_id, "client and owner sectors differ");

      // Both real tokens read one record through the handle the AS issued for them.
      for (const [token, handle] of [
        [clientToken, binding?.instance_id],
        [owner, ownerBinding?.instance_id],
      ] as const) {
        const read = await detail(first.rsUrl, token, `?instance_id=${handle}&connector_id=${ctx.connectorKey}`);
        assert.equal(read.status, 200, read.text);
        assert.equal(read.body.instance_id, handle);
        assert.ok(!read.text.includes(ctx.instanceId), "the RS response exposed the stored instance id");
      }
      // A saved link names the stored id: it opens the record its own grant holds, answered with the handle.
      const saved = await detail(first.rsUrl, clientToken, `?connection_id=${ctx.instanceId}`);
      assert.equal(saved.status, 200, saved.text);
      assert.equal(saved.body.instance_id, binding?.instance_id);
      assert.ok(!saved.text.includes(ctx.instanceId), "the answer to a saved link exposed the stored instance id");

      // The state of a database from before pairwise identity had a producer.
      await forgetPairwiseState();
    } finally {
      await first.stop();
    }
    // The PostgreSQL test guard refuses to reopen a database that already holds records.
    if (databaseUrl) {
      return;
    }

    // The next boot rebuilds identity state and records instance authority before serving anything; the grant
    // and token made earlier read with no re-consent.
    const second = await ctx.boot();
    try {
      assert.equal(await authorityRows(), 1, "boot recorded authority for the existing instance");
      const info = await introspect(second.asUrl, clientToken);
      assert.equal(info.body.active, true, info.text);
      const [binding] = bindingsOf(info);
      const read = await detail(second.rsUrl, clientToken, `?instance_id=${binding?.instance_id}`);
      assert.equal(read.status, 200, read.text);
      assert.equal(read.body.instance_id, binding?.instance_id);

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

test("real AS and RS: bindings reach the RS caller only, handles and saved links read records, and an earlier grant reads after the next boot on SQLite", () =>
  realAsBindings(undefined));

test(
  "real AS and RS: bindings reach the RS caller only, handles and saved links read records, and an earlier grant reads after the next boot on PostgreSQL",
  {
    skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is required",
  },
  () => realAsBindings(POSTGRES_URL)
);

// An instance whose authority row for the declared version already carries accepted legacy source aliases: an
// active grant must still get its bindings, and the row must keep its aliases.
test("an instance with a retained alias authority still gets bindings, and keeps its aliases, on SQLite", () =>
  scenario(undefined, async (ctx) => {
    const server = await ctx.boot();
    try {
      await seed(ctx);
      await recordPairwiseAsInstanceAuthority({
        acceptedLegacySourceAliases: ["https://legacy.example/old-source"],
        canonicalSourceId: ctx.sourceId,
        declarationVersion: "pairwise-as-bindings-v1",
        internalInstanceId: ctx.instanceId,
        subjectId: OWNER_ID,
      });
      const { token } = await approveClientGrant(server.asUrl, ctx.sourceId);
      const info = await introspect(server.asUrl, token);
      assert.equal(info.body.active, true, info.text);
      const [binding, ...extra] = bindingsOf(info);
      assert.equal(extra.length, 0);
      assert.equal(binding?.rs_instance, ctx.instanceId);
      const kept = await readPairwiseAsInstanceAuthority(ctx.instanceId, OWNER_ID, "pairwise-as-bindings-v1");
      assert.deepEqual(kept?.acceptedLegacySourceAliases, ["https://legacy.example/old-source"]);
    } finally {
      await server.stop();
    }
  }));
