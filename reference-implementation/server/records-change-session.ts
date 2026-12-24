// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A `changes_since` session over one stream (PDPP Core §8), for one connection or several, on either database.
 *
 * A session freezes one window `(since, max]` per connection when it starts and then walks the windows in the order
 * Core gives every change list: connection, then canonical record key. No other value takes part, so the order of a
 * page can never tell a client when a field it may not see changed. The engines supply the candidates of one window;
 * this module owns what a page holds, where it stops and how the next one resumes. It does no I/O.
 */

/** Where a session starts on one connection: version 0 for `beginning`, else where the previous session ended. */
export interface ChangesStart {
  epoch?: string | undefined;
  /**
   * Set when the previous session held records back because they were deleted after its first page. A record deleted
   * at or below this version counts as changed, so the client gets its tombstone or its current state.
   */
  retell?: number | undefined;
  since: number;
  /** For a stream that declares links: the head of each stream they may point into when the previous session opened. */
  targets?: Readonly<Record<string, number>> | undefined;
}

/** One connection's frozen window under reset generation `epoch`, and how far the session has walked it. */
export interface ChangesWindow extends ChangesStart {
  /** The last record key examined, or null before the first. */
  after: string | null;
  done?: boolean | undefined;
  epoch: string;
  /** The heads of the linked streams when this session opened; the next session's `targets`. */
  heads?: Readonly<Record<string, number>> | undefined;
  max: number;
  /** The stream's head version when this session last held a record back; the next session's `retell`. */
  withheld?: number | undefined;
}

/** A record changed after `since`, with its state at the window's horizon. */
export interface ChangeCandidate {
  key: string;
  retell: boolean;
  /** The record's latest version in the window; null when every change to it came after the horizon. */
  version: number | null;
  /** The record was deleted after the horizon, so its earlier state must no longer be served. */
  withheld: boolean;
}

export interface ChangesPageLimits {
  /** Candidates one read may examine. */
  budget: number;
  /** Payload left on this page, as JSON.stringify length. */
  chars: number;
  /** The page is empty so far: its first change is served whatever its size, so every session moves on. */
  first: boolean;
  /** Records left on this page. Zero asks only whether another change exists. */
  take: number;
}

export interface ChangesWindowRead<R> {
  after: string | null;
  candidates: number;
  chars: number;
  examined: number;
  records: R[];
  /** `end`: the window is finished. `full`: the next change does not fit. `budget`: more candidates may follow. */
  stop: "budget" | "end" | "full";
  withheld?: number | undefined;
}

/** Collects one read of one window. The engine offers each candidate with the record the caller may learn of, if any. */
export function changesWindowPage<R extends object>(
  window: ChangesWindow,
  limits: ChangesPageLimits,
  head: number
): { finish(candidates: number): ChangesWindowRead<R>; offer(candidate: ChangeCandidate, record: R | null): boolean } {
  const page: ChangesWindowRead<R> = {
    after: window.after,
    candidates: 0,
    chars: 0,
    examined: 0,
    records: [],
    stop: "end",
  };
  return {
    finish(candidates) {
      page.candidates = candidates;
      if (page.stop === "end" && candidates >= limits.budget) {
        page.stop = "budget";
      }
      return page;
    },
    offer(candidate, record) {
      page.examined += 1;
      if (record && candidate.withheld && !("deleted" in record)) {
        page.withheld = head;
      } else if (record) {
        const size = JSON.stringify(record).length;
        const overruns = page.chars + size > limits.chars && !(limits.first && page.records.length === 0);
        if (page.records.length === limits.take || overruns) {
          page.stop = "full";
          return false;
        }
        page.chars += size;
        page.records.push(record);
      }
      page.after = candidate.key;
      return true;
    },
  };
}

// Candidates one read may examine, and a soft payload limit per page.
const EXAMINE_FLOOR = 64;
const PAGE_CHARS = 8 * 1024 * 1024;
// Reads that find only changes the caller may not learn of before an empty page hands back its cursor.
const EMPTY_READS = 16;

/** One page of a session: the windows in list order, each read until it ends or the page is full. */
export async function readChangesPage<R>(
  windows: readonly ChangesWindow[],
  order: "ASC" | "DESC",
  limit: number,
  read: (index: number, window: ChangesWindow, limits: ChangesPageLimits) => Promise<ChangesWindowRead<R>>
): Promise<{ hasMore: boolean; records: R[]; windows: ChangesWindow[] }> {
  const next = [...windows];
  const records: R[] = [];
  let chars = PAGE_CHARS;
  let emptyReads = 0;
  const indexes = order === "ASC" ? [...next.keys()] : [...next.keys()].reverse();
  for (const index of indexes) {
    for (let window = next[index]; window && !window.done; window = next[index]) {
      const take = limit - records.length;
      const page = await read(index, window, {
        budget: Math.max(EXAMINE_FLOOR, 4 * (take + 1)),
        chars,
        first: records.length === 0,
        take,
      });
      chars -= page.chars;
      records.push(...page.records);
      next[index] = {
        ...window,
        after: page.after,
        ...(page.stop === "end" ? { done: true } : {}),
        ...(page.withheld === undefined ? {} : { withheld: page.withheld }),
      };
      if (page.stop === "full") {
        return { hasMore: true, records, windows: next };
      }
      if (page.stop === "budget") {
        emptyReads += 1;
        if (records.length > 0 || emptyReads === EMPTY_READS) {
          return { hasMore: true, records, windows: next };
        }
      }
    }
  }
  return { hasMore: false, records, windows: next };
}

/** Where the session after this finished one starts. */
export function nextChangesStart(window: ChangesWindow): ChangesStart {
  return { epoch: window.epoch, retell: window.withheld, since: window.max, targets: window.heads };
}

/** True when a page cursor's window belongs to the session that `start` opens. */
export function sameChangesStart(window: ChangesWindow, start: ChangesStart): boolean {
  return start.since === window.since && (start.since === 0 || (start.epoch ?? "0") === window.epoch);
}

function isVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function optional<T>(value: unknown, matches: (value: unknown) => value is T): boolean {
  return value === undefined || matches(value);
}

const isText = (value: unknown): value is string => typeof value === "string";

const isHeads = (value: unknown): value is Record<string, number> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(isVersion);

/** A start carried in a sync token, or null when it is not one this module wrote. */
export function parseChangesStart(value: unknown): ChangesStart | null {
  const { epoch, retell, since, targets } = (value ?? {}) as Partial<Record<string, unknown>>;
  if (!(isVersion(since) && optional(epoch, isText) && optional(retell, isVersion) && optional(targets, isHeads))) {
    return null;
  }
  return {
    epoch: epoch as string | undefined,
    retell: retell as number | undefined,
    since,
    ...(targets === undefined ? {} : { targets: targets as Record<string, number> }),
  };
}

/** A window carried in a page cursor, or null when it is not one this module wrote. */
export function parseChangesWindow(value: unknown): ChangesWindow | null {
  const start = parseChangesStart(value);
  const { after, done, heads, max, withheld } = (value ?? {}) as Partial<Record<string, unknown>>;
  if (!(start && isText(start.epoch) && isVersion(max) && max >= start.since)) {
    return null;
  }
  if (!((after === null || isText(after)) && optional(withheld, isVersion) && optional(heads, isHeads))) {
    return null;
  }
  return {
    ...start,
    after,
    done: done === true,
    epoch: start.epoch,
    ...(heads === undefined ? {} : { heads: heads as Record<string, number> }),
    max,
    withheld: withheld as number | undefined,
  };
}

/** Versions since the start up to which the changed records are found by version instead of by walking every key. */
export const NARROW_CHANGE_WINDOW = 50_000;
