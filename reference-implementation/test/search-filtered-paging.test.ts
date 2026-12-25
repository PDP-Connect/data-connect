// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// On SQLite the server first lists the records that a filter (or a grant with a
// time limit) allows, and then searches in that list. These tests keep that
// list out of the way of the reader: the next page works after new records
// arrive, and a source may have any number of records.

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { drainConnectorInstanceIndexWork, ingestRecord } from "../server/records.ts";
import { runLexicalSearch } from "../server/search.ts";
import { runHybridSearch } from "../server/search-hybrid.ts";
import {
  configureSemanticBackend,
  makeStubBackend,
  resetVectorIndexForTests,
  runSemanticSearch,
} from "../server/search-semantic.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

const CONNECTOR = "filtered-paging";
const INSTANCE = makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, CONNECTOR);
const SOURCE = `https://sources.example/${CONNECTOR}`;
const STREAM = "notes";
const SEARCHES = { lexical: runLexicalSearch, semantic: runSemanticSearch } as const;

function noteManifest(semanticFields: readonly string[]) {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR,
      display_name: CONNECTOR,
      manifest_uri: SOURCE,
      protocol_version: "0.1.0",
      streams: [
        {
          name: STREAM,
          primary_key: ["id"],
          query: {
            search: {
              lexical_fields: ["title"],
              ...(semanticFields.length > 0 ? { semantic_fields: [...semanticFields] } : {}),
            },
          },
          schema: {
            properties: { id: { type: "string" }, kind: { type: "string" }, title: { type: "string" } },
            required: ["id"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "0.1.0",
    },
    { sourceId: SOURCE }
  );
}

async function save(id: string, kind: string) {
  const outcome = await ingestRecord(
    { connector_id: CONNECTOR, connector_instance_id: INSTANCE },
    { data: { id, kind, title: "lighthouse" }, emitted_at: "2026-12-24T00:00:00.000Z", key: id, stream: STREAM }
  );
  assert.equal(outcome.accepted, true);
  await drainConnectorInstanceIndexWork();
}

function searchArgs(manifest: ReturnType<typeof noteManifest>, query: Record<string, unknown>) {
  return {
    buildOwnerReadGrantForManifest: () => ({ streams: [{ name: STREAM }] }),
    getOwnerSubjectId: () => OWNER_AUTH_DEFAULT_SUBJECT_ID,
    opts: { lexicalRetrievalSupported: true, semanticRetrievalSupported: true },
    req: { query: { q: "lighthouse", streams: STREAM, ...query } },
    resolveGrantManifest: async () => ({ manifest, storageBinding: { connector_id: CONNECTOR } }),
    resolveOwnerManifestFromScope: () => Promise.reject(new Error("an app's search does not ask for the owner's")),
    resolveOwnerScopeForConnector: () => ({ connectorId: CONNECTOR }),
    resolveOwnerVisibleConnectorIds: () => [CONNECTOR],
    tokenInfo: {
      client_id: "filtered_paging_test",
      grant: {
        source: { id: CONNECTOR, kind: "connector" },
        streams: [{ fields: ["id", "kind", "title"], instance_ids: [INSTANCE], name: STREAM }],
      },
      grant_id: "filtered_paging_test",
      pdpp_token_kind: "client",
      subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    },
  } as never;
}

interface Page {
  data: { record_key: string }[];
  has_more: boolean;
  next_cursor?: string;
}

async function withServer(
  options: { index?: "blob-flat" | undefined; semanticFields: readonly string[] },
  work: (manifest: ReturnType<typeof noteManifest>) => Promise<void>
) {
  initDb(":memory:");
  resetVectorIndexForTests(options.index);
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    const manifest = noteManifest(options.semanticFields);
    await registerConnector(manifest);
    await work(manifest);
  } finally {
    configureSemanticBackend(null);
    resetVectorIndexForTests();
    closeDb();
  }
}

for (const [name, search] of Object.entries(SEARCHES)) {
  test(`${name}: the next page of a filtered search works after new records arrive`, async () => {
    await withServer({ semanticFields: ["title"] }, async (manifest) => {
      const saved = Array.from({ length: 7 }, (_, index) => `note-${index}`);
      for (const id of saved) {
        // biome-ignore lint/performance/noAwaitInLoops: one save after the other.
        await save(id, "kept");
      }
      const found: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        // biome-ignore lint/performance/noAwaitInLoops: each page needs the cursor of the last one.
        const { envelope } = await search(
          searchArgs(manifest, { filter: { kind: "kept" }, limit: "3", ...(cursor ? { cursor } : {}) })
        );
        const page = envelope as unknown as Page;
        found.push(...page.data.map((hit) => hit.record_key));
        cursor = page.next_cursor;
        pages += 1;
        await save(`new-${pages}`, pages % 2 === 0 ? "kept" : "other");
      } while (cursor);
      assert.equal(pages, 3);
      assert.deepEqual(found.sort(), saved);

      // Another filter is another search.
      const first = (await search(searchArgs(manifest, { filter: { kind: "kept" }, limit: "3" }))).envelope as unknown as Page;
      await assert.rejects(
        search(searchArgs(manifest, { cursor: first.next_cursor, filter: { kind: "other" }, limit: "3" })),
        (error: { code?: string }) => error.code === "invalid_cursor"
      );
    });
  });
}

for (const [name, search, index] of [
  ["lexical", runLexicalSearch, undefined],
  ["semantic", runSemanticSearch, undefined],
  ["semantic without the vector extension", runSemanticSearch, "blob-flat"],
] as const) {
  test(`${name}: a filtered search works on a source with more records than one query can name`, async () => {
    await withServer({ index, semanticFields: ["title"] }, async (manifest) => {
      await save("note", "kept");
      getDb()
        .prepare(
          `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version)
           WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 33000)
           SELECT ?, ?, ?, 'filler-' || i, json_object('id', 'filler-' || i, 'kind', 'kept'), '2026-12-24T00:00:00.000Z', i + 1
           FROM n`
        )
        .run(CONNECTOR, INSTANCE, STREAM);
      const { envelope } = await search(searchArgs(manifest, { filter: { kind: "kept" } }));
      assert.deepEqual(
        (envelope as unknown as Page).data.map((hit) => hit.record_key),
        ["note"]
      );
    });
  });
}

test("hybrid: a full page of word matches says that there are more", async () => {
  await withServer({ semanticFields: [] }, async (manifest) => {
    for (const id of ["a", "b", "c"]) {
      // biome-ignore lint/performance/noAwaitInLoops: one save after the other.
      await save(id, "kept");
    }
    const pageOf = async (limit: string) =>
      (await runHybridSearch(searchArgs(manifest, { limit }))).envelope as unknown as Page;
    const cut = await pageOf("2");
    assert.equal(cut.data.length, 2);
    assert.equal(cut.has_more, true);
    const whole = await pageOf("3");
    assert.equal(whole.data.length, 3);
    assert.equal(whole.has_more, false);
  });
});
