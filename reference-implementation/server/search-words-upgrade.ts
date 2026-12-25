// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Gives the PostgreSQL word index the words of the present splitter after an update.
 *
 * A stream whose index is complete under the splitter before this one has every
 * row and every text it needs; only the words of some rows are old. The texts
 * are in the index itself, so this reads the table once in storage order and
 * rewrites the rows whose words differ. Looking the rows up again record by
 * record (the full pass in search.ts) is random access over the whole table, and
 * takes many times longer when the table does not fit in memory.
 *
 * It walks until one whole walk finds nothing to rewrite, and only then says that
 * the words are new. Nothing is saved on the way: after a restart it starts again
 * and only reads what it has already done.
 */

import { type PageTurns, waitToRetryPage, wordPages } from "./search-priority.ts";
import type { SystemScope } from "./person-scope.ts";
import { type BulkChunkBudget, isPostgresStorageBackend, runWithinStatementBudget } from "./postgres-storage.ts";
import { POSTGRES_WORDS_SUFFIX, withPostgresSearchDocuments } from "./search-words.ts";
import {
  listOldWordsStreams,
  markWordsReplaced,
  type OldWordsStream,
  readOldWordsRows,
  readWordTableExtent,
  writeNewDocuments,
} from "./stores/lexical-words-upgrade-store.ts";

/** Storage blocks of 8 KB per page: a few thousand rows of short texts. */
const BLOCKS_PER_PAGE = 64;
/** A row another writer holds is left out and its page read again after this wait. */
const HELD_ROW_WAIT_MS = 200;
const BLOCKS_PER_LOG_LINE = 100_000;

let holds = 0;

type PhaseHook = ((phase: "page-read" | "page-written", from: number) => Promise<void>) | null;
let phaseHook: PhaseHook = null;

/** Test only: stops the walk between the read and the write of a page, or after its write. */
export function __setLexicalWordsUpgradePhaseHookForTest(hook: PhaseHook): void {
  phaseHook = hook;
}

/**
 * Holds back the passes of single streams that wait only for their new words, until the returned function is called.
 * The server takes this before anything can start such a pass, not when the walk begins: a pass that is already
 * running shares the disk and the turns with the walk for hours.
 */
export function holdOldWordsPasses(): () => void {
  holds += 1;
  let held = true;
  return () => {
    if (held) {
      held = false;
      holds -= 1;
    }
  };
}

/** True from the start of the server until the walk has ended, well or not. */
export function oldWordsPassesHeld(): boolean {
  return holds > 0;
}

/** The scope's own work was not started, because the walk over all streams is about to do it. */
export class LexicalWordsUpgradePendingError extends Error {
  constructor(stream: string) {
    super(`the words of stream '${stream}' are replaced together with those of all streams`);
  }
}

/** One walk over the table. Returns the number of rows it rewrote. */
async function walk(
  scope: SystemScope,
  streams: readonly OldWordsStream[],
  blocks: number,
  generation: number,
  pages: PageTurns,
  log: (message: string) => void
): Promise<number> {
  const budget: BulkChunkBudget = { chunkSize: BLOCKS_PER_PAGE, maxChunkSize: BLOCKS_PER_PAGE };
  let nextLogLine = BLOCKS_PER_LOG_LINE;
  let from = 0;
  let rewritten = 0;
  while (from < blocks) {
    const { changed, held, to } = await runWithinStatementBudget(
      budget,
      blocks - from,
      async (limit, restartClock) => {
        const end = from + limit;
        await pages.next();
        restartClock();
        const rows = await withPostgresSearchDocuments(await readOldWordsRows(scope, streams, from, end));
        await phaseHook?.("page-read", from);
        return { ...(await writeNewDocuments(scope, rows, generation)), to: end };
      },
      (failures) => waitToRetryPage(pages, failures)
    );
    await phaseHook?.("page-written", from);
    rewritten += changed;
    if (held > 0) {
      await pages.pause(HELD_ROW_WAIT_MS);
      continue;
    }
    from = to;
    if (from >= nextLogLine) {
      log(`[PDPP] Lexical index: replaced old words in ${from} of ${blocks} blocks`);
      nextLogLine += BLOCKS_PER_LOG_LINE;
    }
  }
  return rewritten;
}

/** Runs once at startup, before the passes of the single streams. Does nothing when no stream has old words. */
export async function upgradeLexicalWords({
  generation,
  log,
  scope,
  signal,
}: {
  generation: number;
  log: (message: string) => void;
  scope: SystemScope;
  signal: AbortSignal | null;
}): Promise<void> {
  if (!isPostgresStorageBackend()) {
    return;
  }
  const streams = await listOldWordsStreams(scope);
  if (streams.length === 0) {
    return;
  }
  const release = holdOldWordsPasses();
  try {
    await wordPages.run({ stream: "*", target: POSTGRES_WORDS_SUFFIX }, signal, async (pages) => {
      let extent = await readWordTableExtent();
      log(`[PDPP] Lexical index: replacing old words of ${streams.length} streams in ${extent.blocks} blocks`);
      for (;;) {
        // biome-ignore lint/performance/noAwaitInLoops: each walk checks the one before it.
        const rewritten = await walk(scope, streams, extent.blocks, generation, pages, log);
        const after = await readWordTableExtent();
        if (rewritten === 0 && after.file === extent.file) {
          break;
        }
        log(`[PDPP] Lexical index: rewrote the words of ${rewritten} rows; reading all rows once more to check`);
        extent = after;
      }
      // One small write, but without it the whole walk is lost.
      await runWithinStatementBudget(
        { chunkSize: 1 },
        1,
        () => markWordsReplaced(scope, streams, generation),
        (failures) => waitToRetryPage(pages, failures)
      );
      log(`[PDPP] Lexical index: old words replaced in ${streams.length} streams`);
    });
  } finally {
    release();
  }
}
