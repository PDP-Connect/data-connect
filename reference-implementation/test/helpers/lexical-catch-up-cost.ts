// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Shared scenarios for the catch-up cost of the lexical search index; each
// backend file supplies its storage hooks (see search-lexical-catch-up-cost*.test.ts).
//
// DESIRED behaviour: when search falls behind, catching up costs the new
// records only. These two tests (1, 2) FAIL until that fix lands: today every
// attempt re-reads the whole stream from its first record (the page cursor
// lives in memory only). Test 3 is a guard that passes today and must keep
// passing. Pages fetched are counted through the existing lexical phase hook
// ("after-page-fetch"); one page is at most 500 records.

import assert from "node:assert/strict";
import test from "node:test";
import { ingestRecord } from "../../server/records.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../../server/search.ts";
import { reconcileSearchIndexDirtyScope } from "../../server/search-index-reconcile.ts";
import { listDirtySearchIndexScopes } from "../../server/stores/search-index-dirty-store.ts";
import { withFixtureSourceDeclaration } from "./fixture-source-declaration.ts";

const PAGE = 500;
export const CONNECTOR_ID = "search-catch-up-cost";
export const INSTANCE_ID = "cin_search_catch_up_cost";

export function manifest() {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR_ID,
      display_name: CONNECTOR_ID,
      manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
      protocol_version: "0.1.0",
      streams: [
        {
          name: "items",
          primary_key: ["id"],
          query: { search: { lexical_fields: ["subject"] } },
          schema: {
            properties: { id: { type: "string" }, subject: { type: "string" } },
            required: ["id", "subject"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "0.1.0",
    },
    { sourceId: `https://sources.example/${CONNECTOR_ID}` }
  );
}

export async function ingest(from: number, to: number): Promise<void> {
  for (let index = from; index < to; index += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential fixture ingest keeps record order deterministic.
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID },
      {
        data: { id: `k${index}`, subject: `subject ${index}` },
        emitted_at: "2026-07-16T00:00:00.000Z",
        key: `k${index}`,
        stream: "items",
      },
      { deferIndexes: true }
    );
  }
}

export async function ingestOne(key: string, subject: string, op: "delete" | "upsert" = "upsert"): Promise<void> {
  await ingestRecord(
    { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID },
    { data: { id: key, subject }, emitted_at: "2026-07-16T00:00:00.000Z", key, op, stream: "items" },
    { deferIndexes: true }
  );
}

export async function dirtyScope() {
  const scope = (await listDirtySearchIndexScopes(10)).find(
    (candidate) => candidate.connectorInstanceId === INSTANCE_ID && candidate.stream === "items"
  );
  assert.ok(scope, "fixture must leave one dirty lexical scope");
  return scope;
}

/** Run one reconcile attempt, counting pages read through the lexical phase hook; `onPhase` may throw to interrupt. */
export async function reconcileCounting(
  onPhase?: (pagesFetched: number, phase: string) => void,
  scope?: Awaited<ReturnType<typeof dirtyScope>>
): Promise<{ outcome: string; pages: number }> {
  const target = scope ?? (await dirtyScope());
  let pages = 0;
  __setLexicalBackfillPhaseHookForTest((phase) => {
    if (phase === "after-page-fetch") {
      pages += 1;
    }
    onPhase?.(pages, phase);
  });
  try {
    const { outcome } = await reconcileSearchIndexDirtyScope(target);
    return { outcome, pages };
  } finally {
    __setLexicalBackfillPhaseHookForTest(null);
  }
}

export interface LexicalCatchUpBackend {
  /** Hits for the given record keys in the lexical index of the fixture instance. */
  hitsFor(recordKeys: readonly string[]): Promise<number>;
  indexedRows(): Promise<number>;
  /** Index text stored for one record key (all fields). */
  indexedText(recordKey: string): Promise<string[]>;
  /** Forget the saved position, as on a stream indexed before positions existed (`null`) or after a reset (a number). */
  setSavedPosition(position: number | null): Promise<void>;
  /** Fresh storage with the fixture connector registered; tears down after `body`. */
  withStorage(body: () => Promise<void>): Promise<void>;
}

export function defineLexicalCatchUpCostTests(backend: LexicalCatchUpBackend): void {
  const { hitsFor, indexedRows, indexedText, setSavedPosition, withStorage } = backend;

  test("interrupted lexical catch-up resumes after the pages already written", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    const written = 2;
    const total = PAGE * (written + 2) + PAGE / 2; // written + 3 pages
    await withStorage(async () => {
      await ingest(0, total);
      // A failed attempt backs the scope off the dirty queue; the rerun is the same scope again.
      const scope = await dirtyScope();
      const interrupted = await reconcileCounting((pagesFetched, phase) => {
        if (phase === "after-page-upsert" && pagesFetched === written) {
          throw new Error("simulated interruption");
        }
      }, scope);
      assert.equal(interrupted.outcome, "failed");
      assert.equal(await indexedRows(), written * PAGE, "the interrupted attempt keeps the pages it finished");

      const rerun = await reconcileCounting(undefined, scope);
      assert.equal(rerun.outcome, "converged");
      assert.equal(await indexedRows(), total);
      assert.equal(rerun.pages, 3, `rerun must read only the 3 unfinished pages, read ${rerun.pages}`);
    });
  });

  test("catching up after a few new records costs the new records, not the whole stream", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    const existing = PAGE * 4;
    const added = 5;
    await withStorage(async () => {
      await ingest(0, existing);
      const first = await reconcileCounting();
      assert.equal(first.outcome, "converged");
      assert.equal(first.pages, 4);

      await ingest(existing, existing + added);
      const catchUp = await reconcileCounting();
      assert.equal(catchUp.outcome, "converged");
      assert.equal(await indexedRows(), existing + added);
      assert.equal(catchUp.pages, 1, `catching up ${added} new records must read 1 page, read ${catchUp.pages}`);
    });
  });

  test("records already indexed stay searchable while a catch-up attempt runs", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    const existing = PAGE * 2;
    const watched = ["k0", "k1", "k999"];
    await withStorage(async () => {
      await ingest(0, existing);
      assert.equal((await reconcileCounting()).outcome, "converged");
      const before = await hitsFor(watched);
      assert.equal(before, 3);
      await ingest(existing, existing + 3);
      const during: Promise<number>[] = [];
      const { outcome } = await reconcileCounting((_pagesFetched, phase) => {
        if (phase === "after-page-upsert" || phase === "after-page-fetch") {
          during.push(hitsFor(watched));
        }
      });
      assert.equal(outcome, "converged");
      const seen = await Promise.all(during);
      assert.ok(seen.length > 0, "the hook must observe the attempt");
      assert.ok(seen.every((n) => n >= before), `indexed hits dropped during the attempt: ${seen.join(",")}`);
      assert.ok((await hitsFor(watched)) >= before);
    });
  });

  test("catch-up re-indexes an edited record and removes a deleted one", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    await withStorage(async () => {
      await ingest(0, 10);
      assert.equal((await reconcileCounting()).outcome, "converged");
      await ingestOne("k1", "edited subject");
      await ingestOne("k2", "", "delete");
      const catchUp = await reconcileCounting();
      assert.equal(catchUp.outcome, "converged");
      assert.equal(catchUp.pages, 1);
      assert.deepEqual(await indexedText("k1"), ["edited subject"]);
      assert.deepEqual(await indexedText("k2"), []);
      assert.deepEqual(await indexedText("k3"), ["subject 3"]);
    });
  });

  test("a stream indexed before positions existed is rebuilt once, then caught up by position", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    const existing = PAGE * 3;
    await withStorage(async () => {
      await ingest(0, existing);
      assert.equal((await reconcileCounting()).pages, 3);
      await setSavedPosition(null);
      await ingest(existing, existing + 2);
      const upgraded = await reconcileCounting();
      assert.equal(upgraded.outcome, "converged");
      assert.equal(upgraded.pages, 4, "no saved position: one full pass");
      await ingest(existing + 2, existing + 4);
      const next = await reconcileCounting();
      assert.equal(next.pages, 1, "the full pass saved the position; the next catch-up reads the new records only");
      assert.equal(await indexedRows(), existing + 4);
    });
  });

  test("a saved position ahead of the stream (the stream was reset) is rebuilt, not trusted", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    await withStorage(async () => {
      await ingest(0, 20);
      assert.equal((await reconcileCounting()).outcome, "converged");
      await setSavedPosition(1_000_000);
      await ingestOne("k20", "subject 20");
      const rebuilt = await reconcileCounting();
      assert.equal(rebuilt.outcome, "converged");
      assert.equal(await indexedRows(), 21);
      assert.equal(rebuilt.pages, 1);
    });
  });
}
