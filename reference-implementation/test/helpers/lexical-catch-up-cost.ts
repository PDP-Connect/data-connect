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
import { registerConnector } from "../../server/auth.ts";
import { deleteAllRecords, ingestRecord } from "../../server/records.ts";
import {
  __setConnectorInstanceWritePhaseHookForTest,
  ConnectorInstanceAdmissionError,
} from "../../server/connector-instance-write-coordinator.ts";
import { __setLexicalBackfillPhaseHookForTest, lexicalIndexBackfillForManifest } from "../../server/search.ts";
import { __setLexicalPageRetryWaitForTest } from "../../server/search-priority.ts";
import { reconcileSearchIndexDirtyScope } from "../../server/search-index-reconcile.ts";
import { listDirtySearchIndexScopes, markStartupSearchIndexFailure } from "../../server/stores/search-index-dirty-store.ts";
import { currentStorageGeneration } from "../../server/storage-generation.ts";
import { withFixtureSourceDeclaration } from "./fixture-source-declaration.ts";

const PAGE = 500;
export const CONNECTOR_ID = "search-catch-up-cost";
export const INSTANCE_ID = "cin_search_catch_up_cost";

export function manifest(lexicalFields: readonly string[] = ["subject"]) {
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
          query: { search: { lexical_fields: [...lexicalFields] } },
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

/** The index the fixture records must produce: one `subject` row per record `k{index}`, built independently of the index. */
export function expectedIndexDump(keys: Iterable<number>): string[] {
  return [...keys].map((index) => `k${index}|subject|subject ${index}`).sort();
}

export async function dirtyScope() {
  const scope = (await listDirtySearchIndexScopes(10)).find(
    (candidate) => candidate.connectorInstanceId === INSTANCE_ID && candidate.stream === "items"
  );
  assert.ok(scope, "fixture must leave one dirty lexical scope");
  return scope;
}

/**
 * One lexical index pass for the fixture stream, the function reconcile runs before it clears the dirty flag.
 * `repair` is repair mode. `onPhase` sees every phase point of the pass and may throw to interrupt it.
 */
export async function lexicalPass(
  options: { lexicalFields?: readonly string[]; onPhase?: (phase: string, pagesFetched: number) => void | Promise<void>; repair?: boolean; signal?: AbortSignal } = {}
): Promise<{ pages: number }> {
  let pages = 0;
  __setLexicalBackfillPhaseHookForTest(async (phase) => {
    if (phase === "after-page-fetch") {
      pages += 1;
    }
    await options.onPhase?.(phase, pages);
  });
  try {
    await lexicalIndexBackfillForManifest({
      manifest: { ...manifest(options.lexicalFields), storage_binding: { connector_instance_id: INSTANCE_ID } },
      orphanStreamCleanup: false,
      signal: options.signal ?? null,
      verifyContent: options.repair ?? false,
    } as unknown as Parameters<typeof lexicalIndexBackfillForManifest>[0]);
  } finally {
    __setLexicalBackfillPhaseHookForTest(null);
  }
  return { pages };
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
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
  markFullCheck(): Promise<void>;
  /** Every index row of the fixture instance as "record_key|field|text", sorted: the whole index, not a count. */
  indexDump(): Promise<string[]>;
  /** Index text stored for one record key (all fields). */
  indexedText(recordKey: string): Promise<string[]>;
  /** Distinct indexed fields of the fixture instance with their row counts. */
  indexedFieldCounts(): Promise<Record<string, number>>;
  /** Remove records by version without writing tombstones, as old-data cleanup paths do. */
  removeRecordsWithoutTombstone(throughVersion: number): Promise<void>;
  /** Give one record's index rows another record key, so the row counts stay equal. */
  renameIndexedKey(from: string, to: string): Promise<void>;
  /** The saved position of the fixture stream (`null` when none). */
  savedPosition(): Promise<number | null>;
  /** Forget the saved position, as on a stream indexed before positions existed (`null`) or after a reset (a number). */
  setSavedPosition(position: number | null): Promise<void>;
  /** Give every record of the fixture stream that is newer than `afterVersion` the same `version`, as imported or legacy data can. */
  tieVersions(afterVersion: number, version: number): Promise<void>;
  /** Fresh storage with the fixture connector registered; tears down after `body`. */
  withStorage(body: () => Promise<void>): Promise<void>;
}

export function defineLexicalCatchUpCostTests(backend: LexicalCatchUpBackend): void {
  const { hitsFor, indexDump, indexedFieldCounts, indexedRows, indexedText, markFullCheck, removeRecordsWithoutTombstone, renameIndexedKey, savedPosition, setSavedPosition, tieVersions, withStorage } = backend;

  test("a full check repairs old drift even when new records arrive", { concurrency: false, timeout: 120_000 }, async () => {
    await withStorage(async () => {
      await ingest(0, 10);
      assert.equal((await reconcileCounting()).outcome, "converged");
      await removeRecordsWithoutTombstone(5);
      await markFullCheck();
      await ingest(10, 15);
      assert.equal((await dirtyScope()).needsFullCheck, true);
      let pieces = 0;
      assert.equal((await reconcileCounting((_pages, phase) => {
        if (phase === "orphan-sweep-piece") pieces += 1;
      })).outcome, "converged");
      assert.ok(pieces > 0);
      assert.deepEqual(await indexedText("k0"), []);
      assert.deepEqual(await indexedText("k12"), ["subject 12"]);
      await ingest(15, 16);
      assert.equal((await dirtyScope()).needsFullCheck, false);
    });
  });

  test("a full pass goes on when each write after its first page is refused the writer slot once", { concurrency: false, timeout: 120_000 }, async () => {
    await withStorage(async () => {
      await ingest(0, PAGE + 10);
      await lexicalPass();
      // A full pass with two pages, rows for the sweep to remove, and the publication.
      await removeRecordsWithoutTombstone(5);
      await setSavedPosition(null);
      let asked = 0;
      __setLexicalPageRetryWaitForTest(1);
      __setConnectorInstanceWritePhaseHookForTest((stage) => {
        if (stage === "before_key_acquire") {
          asked += 1;
          if (asked % 2 === 0) throw new ConnectorInstanceAdmissionError();
        }
      });
      try {
        await lexicalPass();
      } finally {
        __setConnectorInstanceWritePhaseHookForTest(null);
        __setLexicalPageRetryWaitForTest(null);
      }
      assert.equal(asked, 7, "the first page, then second page, sweep and publication: each refused once, then done");
      assert.deepEqual(await indexDump(), expectedIndexDump(Array.from({ length: PAGE + 5 }, (_, index) => index + 5)));
      assert.equal(await savedPosition(), PAGE + 10);
    });
  });

  test("manifest changes and startup failures each require a full check", { concurrency: false, timeout: 120_000 }, async () => {
    await withStorage(async () => {
      await ingest(0, 2);
      assert.equal((await reconcileCounting()).outcome, "converged");
      await registerConnector(manifest(["id"]), { queueDerivedRepair: true, skipDerivedRepair: true });
      assert.equal((await dirtyScope()).needsFullCheck, true);
      assert.equal((await reconcileCounting()).outcome, "converged");
      await markStartupSearchIndexFailure({ connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE_ID, generation: currentStorageGeneration() });
      assert.equal((await dirtyScope()).needsFullCheck, true);
      assert.equal((await reconcileCounting()).outcome, "converged");
    });
  });

  test("interrupted lexical catch-up resumes after the pages already written", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    const written = 2;
    const added = PAGE * (written + 2) + PAGE / 2; // written + 3 pages
    await withStorage(async () => {
      await ingest(0, PAGE);
      assert.equal((await reconcileCounting()).outcome, "converged");
      await ingest(PAGE, PAGE + added);
      // A failed attempt backs the scope off the dirty queue; the rerun is the same scope again.
      const scope = await dirtyScope();
      const interrupted = await reconcileCounting((pagesFetched, phase) => {
        if (phase === "after-page-upsert" && pagesFetched === written) {
          throw new Error("simulated interruption");
        }
      }, scope);
      assert.equal(interrupted.outcome, "failed");
      assert.equal(await indexedRows(), PAGE + written * PAGE, "the interrupted attempt keeps the pages it finished");

      const rerun = await reconcileCounting(undefined, scope);
      assert.equal(rerun.outcome, "converged");
      assert.equal(await indexedRows(), PAGE + added);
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
      assert.equal((await dirtyScope()).needsFullCheck, false);
      let sweeps = 0;
      const catchUp = await reconcileCounting((_pages, phase) => {
        if (phase === "orphan-sweep-piece") sweeps += 1;
      });
      assert.equal(catchUp.outcome, "converged");
      assert.equal(sweeps, 0);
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
  // `records.version` is not unique in the schema: imported or legacy rows can share one. A page cut inside such a
  // group must not leave the rest of the group behind, in the pass or in the position a restart resumes from.
  test("rows that share one version across more than one page are all indexed by a full pass", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    const total = PAGE * 2 + 100;
    await withStorage(async () => {
      await ingest(0, total);
      await tieVersions(0, 7);
      assert.equal((await reconcileCounting()).outcome, "converged");
      assert.equal(await indexedRows(), total, "every row of the tied group is indexed, not only the first page");
      assert.deepEqual(
        await indexDump(),
        expectedIndexDump(Array.from({ length: total }, (_, index) => index)),
        "every record has exactly its own key, field and text, not just the right count"
      );
    });
  });

  test("a catch-up interrupted inside a group of rows sharing one version resumes before the unread rows", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    const added = PAGE * 2 + 100;
    await withStorage(async () => {
      await ingest(0, 10);
      assert.equal((await reconcileCounting()).outcome, "converged");
      const positionBefore = await savedPosition();
      await ingest(10, 10 + added);
      await tieVersions(positionBefore ?? 0, 5000);
      const scope = await dirtyScope();
      const interrupted = await reconcileCounting((pagesFetched, phase) => {
        if (phase === "after-page-upsert" && pagesFetched === 1) {
          throw new Error("simulated interruption");
        }
      }, scope);
      assert.equal(interrupted.outcome, "failed");
      const saved = await savedPosition();
      assert.ok((saved ?? 0) < 5000, `the position must not pass a group that is only partly read, saved ${saved}`);
      const rerun = await reconcileCounting(undefined, scope);
      assert.equal(rerun.outcome, "converged");
      assert.equal(await indexedRows(), 10 + added, "the rerun reads the rest of the group");
      assert.deepEqual(
        await indexDump(),
        expectedIndexDump(Array.from({ length: 10 + added }, (_, index) => index)),
        "the whole index equals the one built independently from the records"
      );
      assert.equal(await savedPosition(), 5000);
    });
  });

  // A page that is exactly PAGE rows ends a pass only once the next read proves nothing is left. Until then the saved
  // position stays one version below it (the last version may continue on the next page); the proof must save it, or
  // the next pass replays the tail for nothing and the saved position disagrees with a finished index.
  test("a catch-up whose last page is exactly one page of rows sharing one version saves the position at that version", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    await withStorage(async () => {
      await ingest(0, 10);
      assert.equal((await lexicalPass()).pages, 1);
      const positionBefore = (await savedPosition()) ?? 0;
      await ingest(10, 10 + PAGE);
      await tieVersions(positionBefore, 5000);
      const first = await lexicalPass();
      assert.equal(first.pages, 1, "one full page, then an empty read that proves the end");
      assert.equal(await savedPosition(), 5000, "the proven end of the tied group is saved");
      const second = await lexicalPass();
      assert.equal(second.pages, 0, "the next pass has nothing to read");
      assert.deepEqual(await indexDump(), expectedIndexDump(Array.from({ length: 10 + PAGE }, (_, index) => index)));
    });
  });

  test("a catch-up whose last page is exactly one page of distinct versions saves the position at its last version", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    await withStorage(async () => {
      await ingest(0, 10);
      await lexicalPass();
      await ingest(10, 10 + PAGE);
      const first = await lexicalPass();
      assert.equal(first.pages, 1);
      const newest = 10 + PAGE;
      assert.equal(await savedPosition(), newest, "no version is left unread, so none is left unsaved");
      assert.equal((await lexicalPass()).pages, 0, "the next pass does not replay the last row");
      assert.deepEqual(await indexDump(), expectedIndexDump(Array.from({ length: newest }, (_, index) => index)));
    });
  });

  // New records that arrive faster than pages are read must not keep one pass from finishing: a pass reads
  // through the newest version it saw when it began, and the dirty mark the later writes left starts the next one.
  test("a pass stops at the newest version it saw when it began while a writer keeps adding records", {
    concurrency: false,
    timeout: 240_000,
  }, async () => {
    const existing = PAGE * 2 + 100;
    await withStorage(async () => {
      await ingest(0, existing);
      let next = existing;
      let writes = 0;
      await lexicalPass({
        onPhase: async (phase) => {
          // A writer that adds a full page at every page boundary; it stops after a few so a pass that
          // chases the newest version still ends and fails the row count below.
          if (phase === "after-page-upsert" && writes < 4) {
            writes += 1;
            await ingest(next, next + PAGE);
            next += PAGE;
          }
        },
      });
      // Pages are not counted: the writer's time counts as the page's time, so on a slow machine the pass takes
      // smaller pages, and more of them, for the same records.
      assert.equal(await indexedRows(), existing, "the pass reads only the records that existed when it began");
      await lexicalPass();
      assert.equal(await indexedRows(), next, "the next pass reads what arrived meanwhile");
    });
  });

  // A full pass saves its fingerprint and position together, when it finishes. An
  // aborted one leaves the old pair, so the next pass sees the same mismatch and
  // starts over (it never returns early on a half-saved pair).
  for (const abortAfterPage of [1, 3]) {
    test(`a full pass aborted after page ${abortAfterPage} of 3 starts again under the new fields`, {
      concurrency: false,
      timeout: 120_000,
    }, async () => {
      const total = PAGE * 2 + 100;
      await withStorage(async () => {
        await ingest(0, total);
        assert.equal((await lexicalPass()).pages, 3);
        assert.deepEqual(await indexedFieldCounts(), { subject: total });
        const positionBefore = await savedPosition();

        await registerConnector(manifest(["id"]), { backfillRetrievalIndexes: false });
        await assert.rejects(
          lexicalPass({
            lexicalFields: ["id"],
            onPhase: (phase, pagesFetched) => {
              if (phase === "after-page-upsert" && pagesFetched === abortAfterPage) {
                throw new Error("simulated interruption");
              }
            },
          }),
          /simulated interruption/
        );
        assert.equal(await savedPosition(), positionBefore, "an aborted full pass leaves the saved position as it was");

        const rerun = await lexicalPass({ lexicalFields: ["id"] });
        assert.equal(rerun.pages, 3, `the rerun must read the whole stream again, read ${rerun.pages} pages`);
        assert.deepEqual(await indexedFieldCounts(), { id: total }, "the index ends under the new fields only");
      });
    });
  }

  // The reset epoch fence. Pass A reads its page, then the stream is reset and new
  // records arrive and are indexed by pass B. A must not move B's saved position or
  // write rows for the records the reset removed.
  test("a pass that began before a stream reset cannot move the new stream's saved position", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    await withStorage(async () => {
      await ingest(0, 3);
      const parked = deferred();
      const resume = deferred();
      let held = false;
      const stale = lexicalPass({
        onPhase: async (phase) => {
          if (phase === "after-page-fetch" && !held) {
            held = true;
            parked.release();
            await resume.promise;
          }
        },
      });
      await parked.promise;
      await deleteAllRecords({ connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID }, "items");
      await ingestOne("n0", "new 0");
      await ingestOne("n1", "new 1");
      await lexicalPass();
      assert.equal(await savedPosition(), 2);
      await ingestOne("n2", "new 2");

      const staleOutcome = assert.rejects(stale, /reset/);
      resume.release();
      await staleOutcome;
      assert.equal(await savedPosition(), 2, "the old pass leaves the new stream's saved position alone");
      assert.deepEqual(await indexedText("k0"), [], "the old pass writes no rows for records the reset removed");

      await lexicalPass();
      assert.deepEqual(await indexedText("n2"), ["new 2"], "the next catch-up still reads the record the old pass would have skipped");
      assert.equal(await savedPosition(), 3);
    });
  });

  // Records removed without a tombstone (old-data cleanup and similar) leave index rows behind. Deletes
  // that carry a tombstone reach the index through the saved position, so a pass that read pages needs no sweep.
  test("a repair pass that read new records does not sweep the index", { concurrency: false, timeout: 120_000 }, async () => {
    await withStorage(async () => {
      await ingest(0, 10);
      await lexicalPass();
      await removeRecordsWithoutTombstone(5);
      await ingest(10, 15);
      let pieces = 0;
      const { pages } = await lexicalPass({
        onPhase: (phase) => {
          if (phase === "orphan-sweep-piece") {
            pieces += 1;
          }
        },
        repair: true,
      });
      assert.equal(pages, 1);
      assert.equal(pieces, 0, "a pass that read pages runs no sweep");
      assert.deepEqual(await indexedText("k12"), ["subject 12"]);
      assert.deepEqual(await indexedText("k0"), ["subject 0"], "leftover rows wait for a repair pass with nothing new");
    });
  });

  test("a repair pass with nothing new removes index rows left by records removed without a tombstone", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    await withStorage(async () => {
      await ingest(0, 10);
      await lexicalPass();
      await removeRecordsWithoutTombstone(4);
      assert.equal(await indexedRows(), 10);
      let pieces = 0;
      const { pages } = await lexicalPass({
        onPhase: (phase) => {
          if (phase === "orphan-sweep-piece") {
            pieces += 1;
          }
        },
        repair: true,
      });
      assert.equal(pages, 0, "nothing new: no page is read");
      assert.ok(pieces > 0, "drift with nothing new runs the sweep");
      assert.equal(await indexedRows(), 6);
      assert.deepEqual(await indexedText("k0"), []);
      assert.deepEqual(await indexedText("k9"), ["subject 9"]);
    });
  });

  test("the sweep of a large index runs in short pieces and frees the lock between them", {
    concurrency: false,
    timeout: 240_000,
  }, async () => {
    const orphans = PAGE * 2 + 300;
    await withStorage(async () => {
      await ingest(0, orphans + 1);
      await lexicalPass();
      await removeRecordsWithoutTombstone(orphans);
      let removedPieces = 0;
      let betweenPieces = 0;
      let walkFinished = false;
      const ingestsDoneBeforeWalkEnd: boolean[] = [];
      await lexicalPass({
        onPhase: async (phase) => {
          if (phase === "after-stale-page-check") {
            removedPieces += 1;
          }
          if (phase === "orphan-sweep-piece") {
            // A writer that needs the connection's lock completes between pieces, so no piece holds it across the sweep.
            betweenPieces += 1;
            await ingestOne(`w${betweenPieces}`, "written during the sweep");
            ingestsDoneBeforeWalkEnd.push(!walkFinished);
          }
        },
        repair: true,
      });
      walkFinished = true;
      assert.ok(ingestsDoneBeforeWalkEnd.length >= 3 && ingestsDoneBeforeWalkEnd.every(Boolean), "each ingest finished while the walk was still running");
      // The next catch-up reads the records written mid-walk.
      await lexicalPass();
      assert.deepEqual(await indexedText("w1"), ["written during the sweep"]);
      assert.deepEqual(await indexedText(`w${betweenPieces}`), ["written during the sweep"]);
      assert.equal(removedPieces, 3, `${orphans} leftover rows go in 3 pieces of at most ${PAGE}, not one statement`);
      assert.ok(betweenPieces >= 3);
      assert.deepEqual(await indexedText(`k${orphans}`), [`subject ${orphans}`]);
      assert.deepEqual(await indexedText("k0"), [], "every leftover row is gone");
    });
  });

  // A row count proves nothing about which rows exist. Repair mode (a dirty scope) walks the stream in pieces
  // and compares the rows with the canonical ones, so drift at equal counts is repaired.
  test("a repair pass with nothing new repairs a renamed indexed key although the counts are equal", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    await withStorage(async () => {
      await ingest(0, 20);
      await lexicalPass();
      await renameIndexedKey("k3", "ghost");
      const rowsBefore = await indexedRows();
      const { pages } = await lexicalPass({ repair: true });
      assert.equal(pages, 1, "the stream is rebuilt from its first record");
      assert.equal(await indexedRows(), rowsBefore, "the counts stayed equal throughout");
      assert.deepEqual(await indexedText("k3"), ["subject 3"], "the record has its own row again");
      assert.deepEqual(await indexedText("ghost"), [], "the row under the wrong key is gone");
    });
  });

  // The cheap path rests on two facts: no record changed after the saved position, and no scope is dirty
  // (a pass that is not in repair mode). Then the pass reads no page and walks no piece.
  test("a pass with nothing new and no dirty scope reads nothing", { concurrency: false, timeout: 240_000 }, async () => {
    await withStorage(async () => {
      await ingest(0, PAGE * 2 + 1);
      await lexicalPass();
      const walked: string[] = [];
      const { pages } = await lexicalPass({
        onPhase: (phase) => {
          if (phase === "orphan-sweep-piece" || phase === "content-check-piece") {
            walked.push(phase);
          }
        },
      });
      assert.equal(pages, 0);
      assert.deepEqual(walked, []);
    });
  });

  // A full pass publishes its fingerprint and position together only after its leftover-row sweep. A process
  // that dies between the last page and the end of the sweep must still sweep when it restarts.
  test("a full pass that dies before its sweep ends sweeps when it restarts", { concurrency: false, timeout: 120_000 }, async () => {
    await withStorage(async () => {
      await ingest(0, 10);
      await lexicalPass();
      await removeRecordsWithoutTombstone(4);
      const positionBefore = await savedPosition();
      await registerConnector(manifest(["id"]), { backfillRetrievalIndexes: false });
      await assert.rejects(
        lexicalPass({
          lexicalFields: ["id"],
          onPhase: (phase) => {
            if (phase === "orphan-sweep-piece") {
              throw new Error("simulated crash");
            }
          },
        }),
        /simulated crash/
      );
      assert.equal(await savedPosition(), positionBefore, "the position is not published before the sweep");
      const rerun = await lexicalPass({ lexicalFields: ["id"] });
      assert.ok(rerun.pages > 0, "the restart runs the full pass again, because the new fields were never published");
      assert.deepEqual(await indexedFieldCounts(), { id: 6 }, "the sweep ran: no row of the old fields or of removed records is left");
    });
  });
}
