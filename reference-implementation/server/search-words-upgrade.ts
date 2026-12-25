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

import { type PageTurns, wordPages } from "./search-priority.ts";
import {
  type BulkChunkBudget,
  isPostgresStorageBackend,
  postgresBulkQuery,
  runWithinStatementBudget,
  withPostgresBulkTransaction,
} from "./postgres-storage.ts";
import { POSTGRES_WORDS_SUFFIX, withPostgresSearchDocuments } from "./search-words.ts";
import { assertCurrentStorageGeneration } from "./storage-generation.ts";

/** Storage blocks of 8 KB per page: a few thousand rows of short texts. */
const BLOCKS_PER_PAGE = 64;
/** A row another writer holds is left out and its page read again after this wait. */
const HELD_ROW_WAIT_MS = 200;
const BLOCKS_PER_LOG_LINE = 100_000;

interface OldStream {
  connector_instance_id: string;
  fields_fingerprint: string;
  stream: string;
}

interface OldRow {
  id: string;
  text: string;
  xmin: string;
}

let running = false;

type PhaseHook = ((phase: "page-read" | "page-written", from: number) => Promise<void>) | null;
let phaseHook: PhaseHook = null;

/** Test only: stops the walk between the read and the write of a page, or after its write. */
export function __setLexicalWordsUpgradePhaseHookForTest(hook: PhaseHook): void {
  phaseHook = hook;
}

/** True while the walk runs: a stream that waits only for its new words needs no pass of its own. */
export function lexicalWordsUpgradeRunning(): boolean {
  return running;
}

/** The scope's own work was not started, because the running walk is about to do it. */
export class LexicalWordsUpgradeRunningError extends Error {
  constructor(stream: string) {
    super(`the words of stream '${stream}' are being replaced with those of all streams`);
  }
}

/**
 * Streams with a saved position but without this splitter's mark. A stream without a position was never
 * complete, so it keeps its full pass. A stream whose declared fields changed too gets the mark here and still
 * its full pass afterwards, because the fields in its fingerprint differ from the declared ones.
 */
async function listOldStreams(): Promise<OldStream[]> {
  const result = await postgresBulkQuery<OldStream & Record<string, unknown>>(
    `SELECT connector_instance_id, stream, fields_fingerprint
       FROM lexical_search_meta
      WHERE indexed_through_version IS NOT NULL
        AND fields_fingerprint NOT LIKE '%|words:%'`
  );
  return result.rows;
}

/** `file` changes when PostgreSQL rewrites the table, for example for VACUUM FULL; row addresses then mean nothing. */
async function readTableExtent(): Promise<{ blocks: number; file: string }> {
  const result = await postgresBulkQuery<{ blocks: string; file: string }>(
    `SELECT pg_relation_filenode('lexical_search_index'::regclass)::text AS file,
            (pg_relation_size('lexical_search_index'::regclass) / current_setting('block_size')::int)::text AS blocks`
  );
  const row = result.rows[0];
  return { blocks: Number(row?.blocks ?? 0), file: row?.file ?? "" };
}

async function readRows(streams: readonly OldStream[], from: number, to: number): Promise<OldRow[]> {
  const result = await postgresBulkQuery<OldRow & Record<string, unknown>>(
    `SELECT l.ctid::text AS id, l.xmin::text AS xmin, l.value AS text
       FROM lexical_search_index l
       JOIN unnest($1::text[], $2::text[]) AS s(connector_instance_id, stream)
         ON s.connector_instance_id = l.connector_instance_id AND s.stream = l.stream
      WHERE l.ctid >= format('(%s,0)', $3::bigint)::tid AND l.ctid < format('(%s,0)', $4::bigint)::tid`,
    [streams.map((row) => row.connector_instance_id), streams.map((row) => row.stream), from, to]
  );
  return result.rows;
}

/**
 * Writes the documents that differ. `held` counts the rows left out because another writer held them.
 *
 * `xmin` with the address names one version of a row, so a row written since it was
 * read is left alone: its writer used the present splitter. Held rows are skipped
 * and never waited for, so this cannot close a deadlock with a sync that writes the
 * same rows in another order.
 */
async function writeDocuments(rows: readonly (OldRow & { document: string })[], generation: number): Promise<{ changed: number; held: number }> {
  return await withPostgresBulkTransaction(async (client) => {
    assertCurrentStorageGeneration(generation);
    const result = await client.query<{ changed: number; differing: number }>(
      `WITH differing AS MATERIALIZED (
         SELECT l.ctid AS id, u.xmin, u.document::tsvector AS document
           FROM unnest($1::tid[], $2::text[], $3::text[]) AS u(id, xmin, document)
           JOIN lexical_search_index l ON l.ctid = u.id
          WHERE l.xmin::text = u.xmin AND l.document IS DISTINCT FROM u.document::tsvector
       ), mine AS MATERIALIZED (
         SELECT l.ctid AS id, d.document
           FROM differing d
           JOIN lexical_search_index l ON l.ctid = d.id
          WHERE l.xmin::text = d.xmin
            FOR UPDATE OF l SKIP LOCKED
       ), written AS (
         UPDATE lexical_search_index l SET document = mine.document FROM mine WHERE l.ctid = mine.id
       )
       SELECT (SELECT COUNT(*) FROM differing)::int AS differing, (SELECT COUNT(*) FROM mine)::int AS changed`,
      [rows.map((row) => row.id), rows.map((row) => row.xmin), rows.map((row) => row.document)]
    );
    const { changed = 0, differing = 0 } = result.rows[0] ?? {};
    return { changed, held: differing - changed };
  });
}

/** All rows now have the present words. A stream that was reset or rebuilt meanwhile has another fingerprint or no position. */
async function markStreams(streams: readonly OldStream[], generation: number): Promise<void> {
  await withPostgresBulkTransaction(async (client) => {
    assertCurrentStorageGeneration(generation);
    await client.query(
      `UPDATE lexical_search_meta m
          SET fields_fingerprint = m.fields_fingerprint || $4, updated_at = $5
         FROM unnest($1::text[], $2::text[], $3::text[]) AS s(connector_instance_id, stream, fields_fingerprint)
        WHERE m.connector_instance_id = s.connector_instance_id AND m.stream = s.stream
          AND m.fields_fingerprint = s.fields_fingerprint AND m.indexed_through_version IS NOT NULL`,
      [
        streams.map((row) => row.connector_instance_id),
        streams.map((row) => row.stream),
        streams.map((row) => row.fields_fingerprint),
        POSTGRES_WORDS_SUFFIX,
        new Date().toISOString(),
      ]
    );
  });
}

/** One walk over the table. Returns the number of rows it rewrote. */
async function walk(
  streams: readonly OldStream[],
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
    // biome-ignore lint/performance/noAwaitInLoops: pages are sequential by construction.
    const { changed, held, to } = await runWithinStatementBudget(budget, blocks - from, async (limit, restartClock) => {
      const end = from + limit;
      await pages.next();
      restartClock();
      const rows = await withPostgresSearchDocuments(await readRows(streams, from, end));
      await phaseHook?.("page-read", from);
      return { ...(await writeDocuments(rows, generation)), to: end };
    });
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
  signal,
}: {
  generation: number;
  log: (message: string) => void;
  signal: AbortSignal | null;
}): Promise<void> {
  if (!isPostgresStorageBackend()) {
    return;
  }
  const streams = await listOldStreams();
  if (streams.length === 0) {
    return;
  }
  running = true;
  try {
    await wordPages.run({ stream: "*", target: POSTGRES_WORDS_SUFFIX }, signal, async (pages) => {
      let extent = await readTableExtent();
      log(`[PDPP] Lexical index: replacing old words of ${streams.length} streams in ${extent.blocks} blocks`);
      for (;;) {
        // biome-ignore lint/performance/noAwaitInLoops: each walk checks the one before it.
        const rewritten = await walk(streams, extent.blocks, generation, pages, log);
        const after = await readTableExtent();
        if (rewritten === 0 && after.file === extent.file) {
          break;
        }
        log(`[PDPP] Lexical index: rewrote the words of ${rewritten} rows; reading all rows once more to check`);
        extent = after;
      }
      await markStreams(streams, generation);
      log(`[PDPP] Lexical index: old words replaced in ${streams.length} streams`);
    });
  } finally {
    running = false;
  }
}
