// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A pass over the search index of a large stream takes hours, so it must run
// only for work on that stream, and stop when its manifest was replaced.

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { ingestRecord } from "../server/records.ts";
import { reconcileSearchIndexDirtyScope } from "../server/search-index-reconcile.ts";
import { __setSearchWaitLimitForTest, searchStarted } from "../server/search-priority.ts";
import {
  __setSemanticRepairPhaseHookForTest,
  configureSemanticBackend,
  makeStubBackend,
  semanticIndexBackfillForManifest,
} from "../server/search-semantic.ts";
import {
  isSearchIndexScopeDirty,
  listDirtySearchIndexScopes,
  markSearchIndexDirtySqlite,
} from "../server/stores/search-index-dirty-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

const CONNECTOR = "repeated-rebuild";
const INSTANCE = "cin_repeated_rebuild";
const SOURCE = `https://sources.example/${CONNECTOR}`;

/** `large` and `diagnostics`; each stream with the fields that its meanings come from. */
function manifest(streams: Record<string, readonly string[]>) {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR,
      display_name: CONNECTOR,
      manifest_uri: SOURCE,
      protocol_version: "0.1.0",
      streams: Object.entries(streams).map(([name, semanticFields]) => ({
        name,
        primary_key: ["id"],
        query: { search: { semantic_fields: [...semanticFields] } },
        schema: {
          properties: { id: { type: "string" }, prose: { type: "string" }, subject: { type: "string" } },
          required: ["id", "subject"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      })),
      version: "0.1.0",
    },
    { sourceId: SOURCE }
  );
}

async function save(stream: string, key: string) {
  const outcome = await ingestRecord(
    { connector_id: CONNECTOR, connector_instance_id: INSTANCE },
    {
      data: { id: key, prose: `prose ${key}`, subject: `subject ${key}` },
      emitted_at: "2026-12-24T00:00:00.000Z",
      key,
      stream,
    },
    { deferIndexes: true }
  );
  assert.equal(outcome.accepted, true);
}

/** What the save of a record of a stream leaves behind when nothing indexes that record. */
function mark(stream: string) {
  markSearchIndexDirtySqlite(
    { connectorId: CONNECTOR, connectorInstanceId: INSTANCE, stream },
    new Date().toISOString(),
    false
  );
}

async function repair(stream: string) {
  const scope = (await listDirtySearchIndexScopes(100)).find((candidate) => candidate.stream === stream);
  assert.ok(scope, `${stream} waits for its repair`);
  return (await reconcileSearchIndexDirtyScope(scope)).outcome;
}

function indexedKeys(stream: string): string[] {
  const rows = getDb()
    .prepare(
      `SELECT record_key, scope_key FROM semantic_search_blob WHERE connector_instance_id = ?
       UNION SELECT record_key, scope_key FROM semantic_search_rowid WHERE connector_instance_id = ?`
    )
    .all(INSTANCE, INSTANCE) as { record_key: string; scope_key: string }[];
  return rows.filter((row) => JSON.parse(row.scope_key)[0] === stream).map((row) => row.record_key);
}

/** Streams whose whole index was read, one entry for each pass that got to its end. */
function watchPasses(): string[] {
  const passes: string[] = [];
  __setSemanticRepairPhaseHookForTest((phase, scope) => {
    if (phase === "after-verification") {
      passes.push(scope.stream);
    }
  });
  return passes;
}

async function withLargeStream(run: () => Promise<void>) {
  initDb(":memory:");
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    await registerConnector(manifest({ diagnostics: ["subject"], large: ["subject"] }), {
      backfillRetrievalIndexes: false,
    });
    await save("large", "one");
    await save("diagnostics", "old");
    assert.equal(await repair("large"), "converged");
    assert.equal(await repair("diagnostics"), "converged");
    await run();
  } finally {
    __setSemanticRepairPhaseHookForTest(null);
    __setSearchWaitLimitForTest(null);
    configureSemanticBackend(null);
    closeDb();
  }
}

test("syncs of a stream that the manifest dropped do not read the connection's other streams again", {
  concurrency: false,
  timeout: 15_000,
}, async () => {
  await withLargeStream(async () => {
    await registerConnector(manifest({ large: ["subject"] }), { backfillRetrievalIndexes: false });
    const passes = watchPasses();
    for (let sync = 0; sync < 3; sync += 1) {
      mark("diagnostics");
      // biome-ignore lint/performance/noAwaitInLoops: one sync after the other.
      assert.equal(await repair("diagnostics"), "converged");
    }
    assert.deepEqual(passes, [], "no pass over `large`");
    assert.deepEqual(indexedKeys("diagnostics"), [], "the dropped stream has no entry left");
    assert.deepEqual(indexedKeys("large"), ["one"]);
  });
});

test("a pass stops at its next page when its manifest was replaced", {
  concurrency: false,
  timeout: 15_000,
}, async () => {
  await withLargeStream(async () => {
    mark("large");
    const passes = watchPasses();
    // A running search holds the pass before its first page.
    __setSearchWaitLimitForTest(10_000);
    const searchEnded = searchStarted();
    const older = repair("large");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await registerConnector(manifest({ large: ["prose"] }), { backfillRetrievalIndexes: false });
    mark("large");
    searchEnded();
    assert.equal(await older, "failed");
    assert.deepEqual(passes, [], "the older pass did not read to its end");

    const key = { connectorInstanceId: INSTANCE, stream: "large" };
    assert.equal(await isSearchIndexScopeDirty(key), true);
    assert.equal(
      await repair("large"),
      "converged",
      "the repair for the new manifest is not delayed by the older pass"
    );
  });
});

test("a pass over all streams stops at its next page when another stream of its manifest was replaced", {
  concurrency: false,
  timeout: 15_000,
}, async () => {
  await withLargeStream(async () => {
    const passes = watchPasses();
    __setSearchWaitLimitForTest(10_000);
    const searchEnded = searchStarted();
    const older = assert.rejects(
      semanticIndexBackfillForManifest({
        manifest: { ...manifest({ large: ["subject"], diagnostics: ["subject"] }), connector_instance_id: INSTANCE },
      }),
      /manifest/i
    );
    await new Promise((resolve) => setImmediate(resolve));
    await registerConnector(manifest({ diagnostics: ["prose"], large: ["subject"] }), {
      backfillRetrievalIndexes: false,
    });
    searchEnded();
    await older;
    assert.deepEqual(passes, [], "its end would have refused the whole pass");
  });
});
