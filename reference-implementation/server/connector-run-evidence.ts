// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connector run evidence and refresh-policy projection.
 *
 * Scope: owns connector run-summary lookups and manifest refresh-policy reads
 * used by schema/freshness projection and scheduler admission. It does not own
 * scheduler state, route mounting, or record visibility.
 *
 * Invariant: no import from index.js; this leaf imports spine reads directly.
 */

import { listEndedRuns, listSpineCorrelations, type SpineCorrelationPage, type SpineSummary } from "../lib/spine.ts";
import { isFailedRunStatus } from "@pdpp/display/run-status";
import { SAVING_STOP_REASONS } from "../lib/sync-cause.ts";
import { createTurns } from "./concurrency.ts";
import { isDiscoveryRead } from "./discovery-read-concurrency.ts";
import { type PersonScope, requirePersonScope } from "./person-scope.ts";

export function getConnectorRunEvidenceConnectorId(storageBinding: unknown): string | null {
  const connectorId =
    storageBinding && typeof storageBinding === "object" && !Array.isArray(storageBinding)
      ? (storageBinding as { connector_id?: unknown }).connector_id
      : null;
  return typeof connectorId === "string" && connectorId ? connectorId : null;
}

async function latestRunSummary(person: PersonScope, filters: {
  readonly connectorId: string;
  readonly status: string | null;
  readonly connectorInstanceId?: string;
}): Promise<{ last_at: string; status: string } | null> {
  const { summaries } = await listSpineCorrelations("run", {
    limit: 1,
    sourceId: filters.connectorId,
    sourceKind: "connector",
    discoveryPerson: person,
    subjectId: requirePersonScope(person).personId,
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.connectorInstanceId ? { connectorInstanceId: filters.connectorInstanceId } : {}),
  });
  const summary = summaries[0] || null;
  return summary ? { last_at: summary.last_at, status: summary.status } : null;
}

/** Latest run of one connection. A missing id means no evidence, never another connection's run. */
export async function getLatestConnectorRunSummary(
  connectorId: string | null | undefined,
  person: PersonScope,
  status: string | null,
  connectorInstanceId: string | null | undefined
): Promise<{ last_at: string; status: string } | null> {
  if (!connectorId || !connectorInstanceId) {
    return null;
  }
  return latestRunSummary(person, { connectorId, connectorInstanceId, status });
}

/** A source whose newest run stopped because DataConnect could not save, or was cut short while resuming such a stop. */
export interface SavingStop {
  /** When that run ended (ms since the epoch); for a run cut short, its last record. */
  readonly endedAt: number;
  /**
   * The ordinal that run carries as an automatic resume (1, 2, 3), or 0 when it is not one: a run a person or the
   * schedule started begins a new chain. The scheduler passes the ordinal to the runtime, which writes it on the run's
   * first record (`saving_resume_try`), so it is stored from the moment the run exists.
   */
  readonly tries: number;
}

/**
 * Reads one connection's newest run among one person's own runs. The caller builds it from the person it already
 * holds, so a saving stop is never read from another person's runs and this module takes no raw person of its own.
 */
export type NewestRunReader = (connectorId: string, connectorInstanceId: string) => Promise<SpineSummary | undefined>;

/**
 * The saving stop that ends a connection's history, or null when its newest run did anything else (so a sync that has
 * run since is never resumed twice, and a run still going resumes nothing). One read of one run: the chain is the
 * ordinal the scheduler stamped on the resumes it started, never a count of rows, so runs a person starts cannot spend
 * the budget, the history can be any length, and a stored busy stop from before these reasons existed is never read as
 * part of a chain.
 *
 * Two runs make a stop: one that ended for a saving reason, and an automatic resume that was cut short (DataConnect
 * closed or crashed under it, so it never wrote a final record). The second used up its try: the chain goes on from
 * it and ends after the third. A resume that ended for any other reason ends the chain, as any other run does. If
 * DataConnect stopped before the resume wrote anything, no run exists and the same try is made again, which cost
 * nothing. The scheduler and the page both read this and both turn `tries` into a step with `savingStopStep`.
 */
export async function getSavingStop(
  connectorId: string | null | undefined,
  connectorInstanceId: string | null | undefined,
  readNewestRun: NewestRunReader
): Promise<SavingStop | null> {
  if (!connectorId || !connectorInstanceId) {
    return null;
  }
  const newest = await readNewestRun(connectorId, connectorInstanceId);
  if (!newest) {
    return null;
  }
  const tries = newest.saving_resume_try ?? 0;
  const savingStop = isFailedRunStatus(newest.status) && SAVING_STOP_REASONS.includes(newest.failure?.reason ?? "");
  // Closed at boot ("abandoned"), or found with no final record at all (a failed run with the orphan reason).
  const cutShort =
    tries > 0 && (newest.status === "abandoned" || (isFailedRunStatus(newest.status) && newest.failure?.reason === "orphaned_started_run"));
  if (!(savingStop || cutShort)) {
    return null;
  }
  const endedAt = Date.parse(newest.last_at);
  return Number.isFinite(endedAt) ? { endedAt, tries } : null;
}

/** Spine page size of the read, and the most pages it reads before it answers unknown. */
const RUN_PAGE_SIZE = 50;
/** The first page: the newest run usually answers, and a page of runs costs a read of all their events. */
const FIRST_RUN_PAGE_SIZE = 5;
/**
 * 10 pages of 50 = 500 runs. A connection that finishes a run every few minutes has about 30 in the open hour; 500
 * is one every seven seconds, far beyond any schedule, so reaching the cap means something is wrong, not busy.
 */
export const CLOSED_INTERVAL_MAX_PAGES = 10;

export type RunPageReader = typeof listSpineCorrelations & { ended?: typeof listEndedRuns };

/**
 * Limit concurrent history pages for callers outside the discovery request scope. Discovery already limits each
 * database operation before it takes a connection.
 */
export const RUN_PAGE_READS_AT_ONCE = 2;
const newLine = createTurns(RUN_PAGE_READS_AT_ONCE);

/**
 * A page reader for one answer. The streams of a connection ask for the same pages of its runs and only then look at
 * different parts of them, so each page is read once. Outside discovery, the page readers take turns so a read of
 * one stream does not wait for a whole list of streams.
 */
export function sharedRunPages(readPage: RunPageReader = listSpineCorrelations): RunPageReader {
  const pages = new Map<string, Promise<SpineCorrelationPage>>();
  const inTurn = isDiscoveryRead() ? <T>(read: () => Promise<T>) => read() : newLine();
  const reader: RunPageReader = (kind, filters) => {
    const key = JSON.stringify([kind, filters]);
    const known = pages.get(key);
    if (known) return known;
    const page = inTurn(() => readPage(kind, filters));
    pages.set(key, page);
    return page;
  };
  if (readPage === listSpineCorrelations) {
    const first = new Map<string, ReturnType<typeof listEndedRuns>>();
    reader.ended = (person, filters, limit) => {
      const key = JSON.stringify([person.personId, filters, limit]);
      const existing = first.get(key);
      if (existing) return existing;
      const reply = inTurn(() => listEndedRuns(person, filters, limit));
      first.set(key, reply);
      return reply;
    };
  }
  return reader;
}

/** The part of a stream a reader may see, as far as it bounds which collections matter to that reader. */
export interface ReadStreamScope {
  readonly name: string;
  readonly resources?: readonly string[] | null;
  readonly since?: string | null;
  readonly until?: string | null;
}

/** Whether two half-open time ranges share no instant. A bound that is absent or unreadable bounds nothing. */
function rangesApart(a: Pick<ReadStreamScope, "since" | "until">, b: Pick<ReadStreamScope, "since" | "until">): boolean {
  const ended = (until: string | null | undefined, since: string | null | undefined) =>
    until != null && since != null && Date.parse(until) <= Date.parse(since);
  return ended(a.until, b.since) || ended(b.until, a.since);
}

/**
 * Whether a run could write, change or confirm a record this reader sees (Core "Freshness metadata", Scope), or
 * undefined when the run's records do not say which streams it had.
 */
export function runCouldTouch(run: { readonly run_scope?: SpineSummary["run_scope"] | undefined }, read: ReadStreamScope): boolean | undefined {
  if (!run.run_scope) {
    return undefined;
  }
  return run.run_scope.some(
    (scope) =>
      scope.name === read.name &&
      !(scope.resources && read.resources && !scope.resources.some((id) => read.resources?.includes(id))) &&
      !rangesApart(scope, read)
  );
}

/** How many finished runs are read at a time: most answers are in the first few, a stream that rarely changes further back. */
const ENDED_RUN_WINDOWS = [FIRST_RUN_PAGE_SIZE, RUN_PAGE_SIZE, CLOSED_INTERVAL_MAX_PAGES * RUN_PAGE_SIZE] as const;

/** The answer of `getLatestConnectorRunSummaryBefore` from the table of finished runs, or undefined when that table cannot tell. */
async function latestEndedRunBefore(
  sourceId: string,
  person: PersonScope,
  status: string | readonly string[],
  connectorInstanceId: string,
  beforeMs: number,
  read: ReadStreamScope,
  readPage: RunPageReader
): Promise<{ last_at: string; status: string } | null | undefined> {
  for (const limit of ENDED_RUN_WINDOWS) {
    // biome-ignore lint/performance/noAwaitInLoops: the next window is read only when this one has no answer.
    const ended = await readPage.ended?.(person, { connectorInstanceId, sourceId, sourceKind: "connector", status }, limit);
    if (!ended) return undefined;
    // The table is in the order the runs ended; the answer is the newest event, and an event can follow the end.
    const newestFirst = [...ended.runs].sort((a, b) => (b.last_at ? Date.parse(b.last_at) : Number.MAX_VALUE) - (a.last_at ? Date.parse(a.last_at) : Number.MAX_VALUE));
    for (const { last_at, last_seq, run_scope, status: how } of newestFirst) {
      if (!last_at) return null;
      // From here on a run can be missing that ended later than this one.
      if (ended.missingUpTo && last_seq <= ended.missingUpTo) return undefined;
      if (Date.parse(last_at) >= beforeMs) continue;
      const touches = runCouldTouch({ run_scope }, read);
      if (touches === undefined) return null;
      if (touches) return { last_at, status: how };
    }
    if (ended.runs.length < limit) return ended.missingUpTo ? undefined : null;
  }
  return null;
}

/**
 * Newest run of one connection with `status` (any of them, when several are given) that ended strictly before
 * `beforeMs` (Infinity: any) and could touch what the reader sees. A run that ended inside the interval still open is
 * skipped, so the answer is the newest one in an interval that has closed. Pages newest first, so neither a busy open
 * interval nor collections of other streams can hide an older run. Null (unknown, never a time that was not found) when
 * no such run exists, when a run that could be the answer does not say which streams it had, when the page cap is
 * reached first, or when the cursor does not advance.
 */
export async function getLatestConnectorRunSummaryBefore(
  connectorId: string | null | undefined,
  person: PersonScope,
  status: string | readonly string[],
  connectorInstanceId: string | null | undefined,
  beforeMs: number,
  read: ReadStreamScope,
  readPage: RunPageReader = sharedRunPages()
): Promise<{ last_at: string; status: string } | null> {
  if (!connectorId || !connectorInstanceId) {
    return null;
  }
  const known = await latestEndedRunBefore(connectorId, person, status, connectorInstanceId, beforeMs, read, readPage);
  if (known !== undefined) return known;
  let cursor: string | null = null;
  for (let pageNumber = 0; pageNumber <= CLOSED_INTERVAL_MAX_PAGES; pageNumber += 1) {
    const page: SpineCorrelationPage = await readPage("run", {
      connectorInstanceId,
      cursor,
      discoveryPerson: person,
      limit: pageNumber === 0 ? FIRST_RUN_PAGE_SIZE : RUN_PAGE_SIZE,
      sourceId: connectorId,
      sourceKind: "connector",
      status,
      subjectId: person.personId,
    });
    for (const run of page.summaries) {
      if (Date.parse(run.last_at) >= beforeMs) continue;
      const touches = runCouldTouch(run, read);
      if (touches === undefined) return null;
      if (touches) return { last_at: run.last_at, status: run.status };
    }
    // Out of runs, or a cursor that did not move (the same page would come back forever): unknown.
    if (!page.hasMore || !page.nextCursor || page.nextCursor === cursor) {
      return null;
    }
    cursor = page.nextCursor;
  }
  return null;
}

/** Latest run among the given connections only; none when the list is empty. */
export async function getLatestRunSummaryAmongConnections(
  connectorId: string | null | undefined,
  person: PersonScope,
  status: string | null,
  connectorInstanceIds: readonly string[]
): Promise<{ last_at: string; status: string } | null> {
  // One query per connection: the spine filter takes a single instance id, and a
  // grant names few connections, so a multi-id filter is not worth a new code path.
  const summaries = await Promise.all(
    connectorInstanceIds.map((id) => getLatestConnectorRunSummary(connectorId, person, status, id))
  );
  let latest: { last_at: string; status: string } | null = null;
  for (const summary of summaries) {
    if (summary && (!latest || Date.parse(summary.last_at) > Date.parse(latest.last_at))) {
      latest = summary;
    }
  }
  return latest;
}

/** Latest run of any of the person's connections of a connector, for callers that have no connection in scope. */
export async function getLatestRunSummaryAcrossConnections(
  connectorId: string | null | undefined,
  person: PersonScope,
  status: string | null = null
): Promise<{ last_at: string; status: string } | null> {
  if (!connectorId) {
    return null;
  }
  return latestRunSummary(person, { connectorId, status });
}

export function getManifestRefreshPolicy(manifest: Record<string, unknown> | null | undefined) {
  const capabilities = manifest?.capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return null;
  }
  return (capabilities as Record<string, unknown>).refresh_policy ?? null;
}

export function getMaximumStalenessSeconds(refreshPolicy: unknown): number | null {
  if (!refreshPolicy || typeof refreshPolicy !== "object" || Array.isArray(refreshPolicy)) {
    return null;
  }
  const value = (refreshPolicy as Record<string, unknown>).maximum_staleness_seconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
