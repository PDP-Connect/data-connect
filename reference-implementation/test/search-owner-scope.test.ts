// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The console's search inside chosen data sources and kinds.
 *
 * A page of results has fewer places than there are sources with a match, so some sources have none on the first page.
 * Limiting the search to such a source must still find its records, and the count and the cursor must be those of the
 * narrowed question. Runs on PostgreSQL when a test database is configured, otherwise on SQLite.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { exec } from "../lib/db.ts";
import { issueOwnerToken } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { SEARCH_SCOPE_HEADER } from "../server/owner-search-scope.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { referenceQueries } from "../server/queries/index.ts";
import { drainConnectorInstanceIndexWork, ingestRecord } from "../server/records.ts";
import { CONSOLE_OWNER_CLIENT_ID } from "../server/reference-local-defaults.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const OWNER = "owner_local";
const CONNECTOR = "search-owner-scope";
const SOURCES = 32;
const WORD = "harbour";
const NOW = "2026-04-01T00:00:00.000Z";

function stream(name: string) {
  return {
    consent_time_field: "created_at",
    cursor_field: "created_at",
    name,
    primary_key: ["id"],
    query: { search: { lexical_fields: ["title"], semantic_fields: ["title"] } },
    schema: {
      properties: {
        created_at: { format: "date-time", type: "string" },
        id: { type: "string" },
        title: { type: "string" },
      },
      required: ["id", "title", "created_at"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "append_only",
  };
}

const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR,
    display_name: "Search scope",
    manifest_uri: `https://registry.pdpp.dev/connectors/${CONNECTOR}`,
    protocol_version: "0.1.0",
    streams: [stream("posts"), stream("notes")],
    version: "1.0.0",
  },
  { sourceId: `https://registry.pdpp.dev/connectors/${CONNECTOR}` }
);

interface SearchBody {
  data: { connection_id: string; record_key: string; stream: string }[];
  error?: { code?: string };
  has_more: boolean;
  meta: { count: number | null };
  next_cursor?: string;
}

type Scope = Partial<Record<"connections" | "excludeConnections" | "excludeStreams" | "streams", string[]>>;

const sourceId = (n: number): string => `cin_search_scope_${String(n).padStart(2, "0")}`;

async function addRecord(connectionId: string, streamName: string, key: string, title = `${WORD} ${key}`): Promise<void> {
  await ingestRecord(
    { connector_id: CONNECTOR, connector_instance_id: connectionId },
    { data: { created_at: NOW, id: key, title }, emitted_at: NOW, key, stream: streamName }
  );
}

async function groupUnder(connectionId: string, accountId: string): Promise<void> {
  const values = [connectionId, accountId, OWNER, "proven_subset", "{}", "test", NOW];
  if (configuredPostgresTestUrl) {
    await postgresQuery(
      `INSERT INTO connector_instance_groups(connector_instance_id, canonical_connector_instance_id, owner_subject_id,
         reason, evidence, grouped_by, grouped_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      values
    );
  } else {
    exec(referenceQueries.connectorInstanceGroupsUpsert, values);
  }
}

test("a search limited to a part of the data finds what the first page of a search of everything leaves out", async (t) => {
  configureSemanticBackend(makeStubBackend({ dimensions: 16 }));
  const server = await startServer({
    asPort: 0,
    ...(configuredPostgresTestUrl && { databaseUrl: configuredPostgresTestUrl, storageBackend: "postgres" }),
    dbPath: ":memory:",
    quiet: true,
    rsPort: 0,
  });
  t.after(async () => {
    server.schedulerManager?.stop?.();
    server.abortStartupBackfill?.("search scope test is over");
    for (const http of [server.asServer, server.rsServer] as unknown as import("node:http").Server[]) {
      http.closeAllConnections();
      http.close();
    }
    await server.startupBackfillDone;
    configureSemanticBackend(null);
  });

  const registered = await fetch(`http://localhost:${server.asPort}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(registered.status, 201);
  const store = createRequestConnectorInstanceStore();
  const sources = Array.from({ length: SOURCES }, (_, n) => sourceId(n));
  for (const id of sources) {
    // biome-ignore lint/performance/noAwaitInLoops: One writer at a time keeps the order of the sources fixed.
    await store.upsert({
      connectorId: CONNECTOR,
      connectorInstanceId: id,
      createdAt: NOW,
      displayName: id,
      ownerSubjectId: OWNER,
      sourceBinding: { account: id },
      sourceBindingKey: id,
      sourceKind: "account",
      status: "active",
      updatedAt: NOW,
    });
    await addRecord(id, "posts", `${id}_a`);
    await addRecord(id, "posts", `${id}_b`);
  }
  await drainConnectorInstanceIndexWork();

  const consoleToken = await issueOwnerToken(OWNER, { clientId: CONSOLE_OWNER_CLIENT_ID });
  const otherToken = await issueOwnerToken(OWNER, { clientId: "longview" });
  async function search(
    path: "search" | "search/hybrid",
    scope: Scope | string | null,
    { token = consoleToken, ...query }: { cursor?: string; limit?: string; q?: string; token?: string } = {}
  ): Promise<{ body: SearchBody; status: number }> {
    const header = typeof scope === "string" ? scope : encodeURIComponent(JSON.stringify(scope));
    const response = await fetch(
      `http://localhost:${server.rsPort}/v1/${path}?${new URLSearchParams({ limit: "25", q: WORD, ...query })}`,
      { headers: { Authorization: `Bearer ${token}`, ...(scope !== null && { [SEARCH_SCOPE_HEADER]: header }) } }
    );
    return { body: (await response.json()) as SearchBody, status: response.status };
  }
  const found = ({ body, status }: { body: SearchBody; status: number }): string[] => {
    assert.equal(status, 200, JSON.stringify(body));
    return body.data.map((hit) => hit.record_key).sort();
  };
  const keysOf = (...ids: string[]): string[] => ids.flatMap((id) => [`${id}_a`, `${id}_b`]).sort();

  const everything = await search("search", null);
  assert.equal(everything.status, 200, JSON.stringify(everything.body));
  const onFirstPage = new Set(everything.body.data.map((hit) => hit.connection_id));
  const [late, later, third] = sources.filter((id) => !onFirstPage.has(id)) as [string, string, string];
  assert.ok(late && later && third, "the fixture must leave at least three sources off the first page");
  await addRecord(late, "notes", "late_note");
  await drainConnectorInstanceIndexWork();

  for (const path of ["search", "search/hybrid"] as const) {
    await t.test(`${path}: one source, several sources, a kind, and everything except some`, async () => {
      assert.deepEqual(found(await search(path, { connections: [late], streams: ["posts"] })), keysOf(late));
      assert.deepEqual(found(await search(path, { connections: [late] })), [...keysOf(late), "late_note"].sort());
      assert.deepEqual(found(await search(path, { connections: [later, third] })), keysOf(later, third));
      assert.deepEqual(found(await search(path, { streams: ["notes"] })), ["late_note"]);
      assert.deepEqual(found(await search(path, { excludeStreams: ["posts"] })), ["late_note"]);
      assert.deepEqual(found(await search(path, { excludeConnections: [...onFirstPage], streams: ["posts"] })),
        keysOf(...sources.filter((id) => !onFirstPage.has(id))));
      assert.deepEqual(found(await search(path, { connections: [late], excludeConnections: [late] })), []);
      assert.deepEqual(found(await search(path, { connections: ["cin_unknown"] })), []);
    });

    await t.test(`${path}: only the console narrows this way, and a malformed scope is refused`, async () => {
      const other = await search(path, { connections: [late] }, { token: otherToken });
      assert.ok(new Set(other.body.data.map((hit) => hit.connection_id)).size > 1);
      for (const malformed of ["%", "null", "[]", '{"connections":"x"}', '{"connections":[""]}', '{"sources":[]}']) {
        // biome-ignore lint/performance/noAwaitInLoops: A handful of short requests, read one by one on a failure.
        const refused = await search(path, malformed === "%" ? malformed : encodeURIComponent(malformed));
        assert.equal(refused.status, 400, malformed);
        assert.equal(refused.body.error?.code, "invalid_request", malformed);
      }
    });
  }

  await t.test("on SQLite, the owner's search of everything reads the matches together", { skip: Boolean(configuredPostgresTestUrl) }, async (sub) => {
    let matches = 0;
    const statement = Object.getPrototypeOf(getDb().prepare("SELECT 1")) as { iterate: (...args: unknown[]) => unknown };
    const original = statement.iterate;
    sub.mock.method(statement, "iterate", function count(this: { source: string }, ...args: unknown[]) {
      matches += /\blexical_search_index\b[\s\S]*\bMATCH\b/.test(this.source) ? 1 : 0;
      return original.apply(this, args);
    });
    for (const path of ["search", "search/hybrid"] as const) {
      matches = 0;
      assert.equal((await search(path, null)).status, 200);
      assert.equal(matches, 2, `${path}: one statement ranks the matches of ${SOURCES} sources and one reads the best`);
    }
  });

  await t.test("the count and the cursor belong to the narrowed question", async () => {
    const scope = { connections: [late, later], streams: ["posts"] };
    const first = await search("search", scope, { limit: "3" });
    assert.equal(first.body.data.length, 3);
    assert.equal(first.body.meta.count, 4);
    const cursor = first.body.next_cursor as string;
    const second = await search("search", scope, { cursor, limit: "3" });
    assert.deepEqual([...found(first), ...found(second)].sort(), keysOf(late, later));
    assert.equal(second.body.has_more, false);
    const elsewhere = await search("search", { connections: [third] }, { cursor, limit: "3" });
    assert.equal(elsewhere.status, 400);
    assert.equal(elsewhere.body.error?.code, "invalid_cursor");
  });

  await t.test("an account that was connected twice is searched and left out as one source", async () => {
    await groupUnder(third, later);
    assert.deepEqual(found(await search("search", { connections: [later] })), keysOf(later, third));
    const without = await search("search", { excludeConnections: [...onFirstPage, later], streams: ["posts"] });
    assert.deepEqual(found(without), keysOf(...sources.filter((id) => ![...onFirstPage, later, third].includes(id))));
  });
});
