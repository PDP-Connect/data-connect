// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The gaps the runtime itself makes for a record that cannot be stored, such
 * as one that is larger than any request may be.
 *
 * The connector does not know about them, so it never says that one is over.
 * The runtime does: when a record with the same stream and key is accepted,
 * the source has sent a copy that can be stored, and the gap closes. A
 * permanent gap that a connector reported is left alone.
 *
 * A record that the server refused for good gets such a gap too. What it holds
 * is shown only with its receipt, so its gap names a digest of its key.
 */

import { createHash } from "node:crypto";
import { PERMANENT_DETAIL_GAP_REASON } from "@pdpp/connector-protocol/connector-runtime-protocol";

/** `detail_locator.kind` of a gap the runtime made for a record that cannot be stored. */
export const UNSTORABLE_RECORD_LOCATOR_KIND = "unstorable_record";
const PAGE_ROWS = 500;
/** The most gaps one run makes for records that the server refused: as many as a connection has receipts by default. */
export const MAX_REFUSED_RECORD_GAPS = 250;

/** The `record_key` of the gap of a refused record. */
export function refusedRecordGapKey(recordKey: string): string {
  return `sha256:${createHash("sha256").update(recordKey).digest("hex")}`;
}

interface StoredGap {
  created_at?: string;
  detail_locator?: unknown;
  gap_id: string;
  record_key?: string | number | null;
  stream?: string;
}

export interface UnstorableRecordGapStore<Gap extends StoredGap> {
  listPendingGapsForConnectorInstance?:
    | ((
        connectorId: string,
        connectorInstanceId: string,
        options: {
          after?: { createdAt: string; gapId: string } | null;
          limit?: number;
          reasons?: readonly string[] | null;
        }
      ) => Promise<Gap[]>)
    | undefined;
  markGapStatus: (gapId: string, status: string, options: { runId?: string }) => Promise<Gap | null>;
}

function isMadeByRuntime(gap: StoredGap): boolean {
  return (gap.detail_locator as { kind?: unknown } | null | undefined)?.kind === UNSTORABLE_RECORD_LOCATOR_KIND;
}

/** One run's view of these gaps: the ones earlier runs left open, and the ones this run makes. */
export function createUnstorableRecordGaps<Gap extends StoredGap>({
  connectorId,
  connectorInstanceId,
  store,
}: {
  connectorId: string;
  connectorInstanceId: string | null;
  store: UnstorableRecordGapStore<Gap>;
}) {
  // stream -> record key -> ids. A key can have one gap per grant.
  const openByStream = new Map<string, Map<string, Set<string>>>();
  const reportedByStream = new Map<string, Set<string>>();
  const refusedGapIds = new Set<string>();
  let earlierRunsRead = false;

  function open(stream: string, recordKey: string, gapId: string): void {
    const byKey = openByStream.get(stream) ?? new Map<string, Set<string>>();
    openByStream.set(stream, byKey);
    byKey.set(recordKey, (byKey.get(recordKey) ?? new Set<string>()).add(gapId));
  }

  /** Read once per run, before the first gap could close; almost every connection has none. */
  async function readEarlierRuns(): Promise<void> {
    if (earlierRunsRead) {
      return;
    }
    earlierRunsRead = true;
    if (!(connectorInstanceId && store.listPendingGapsForConnectorInstance)) {
      return;
    }
    let after: { createdAt: string; gapId: string } | null = null;
    do {
      // biome-ignore lint/performance/noAwaitInLoops: each page starts after the last row of the one before.
      const page: Gap[] = await store.listPendingGapsForConnectorInstance(connectorId, connectorInstanceId, {
        after,
        limit: PAGE_ROWS,
        reasons: [PERMANENT_DETAIL_GAP_REASON],
      });
      for (const gap of page) {
        if (isMadeByRuntime(gap) && gap.stream && gap.record_key !== null && gap.record_key !== undefined) {
          open(gap.stream, String(gap.record_key), gap.gap_id);
        }
      }
      const last = page.length === PAGE_ROWS ? page.at(-1) : undefined;
      after = last?.created_at ? { createdAt: last.created_at, gapId: last.gap_id } : null;
    } while (after);
  }

  return {
    /** Closes the gaps of records that are stored now. Returns the closed rows. */
    async closeStored(stream: string, recordKeys: Iterable<string>): Promise<Gap[]> {
      await readEarlierRuns();
      const byKey = openByStream.get(stream);
      const closed: Gap[] = [];
      if (!byKey?.size) {
        return closed;
      }
      const holdsRefused = [...byKey.keys()].some((key) => key.startsWith("sha256:"));
      for (const recordKey of [...recordKeys].flatMap((key) => (holdsRefused ? [key, refusedRecordGapKey(key)] : [key]))) {
        for (const gapId of byKey.get(recordKey) ?? []) {
          // The store keeps a gap closed for the rest of the run it names. This run can still meet a copy that cannot
          // be stored, and that must open the gap again, so no run is named; the run's own event says which it was.
          // biome-ignore lint/performance/noAwaitInLoops: rare, and one write at a time on the run's connection.
          const gap = await store.markGapStatus(gapId, "recovered", {});
          if (gap) {
            closed.push(gap);
          }
        }
        byKey.delete(recordKey);
      }
      return closed;
    },
    /** The open gaps of one record. */
    openGapIds: (stream: string, recordKey: string): ReadonlySet<string> =>
      openByStream.get(stream)?.get(recordKey) ?? new Set(),
    /** The gaps this run made for refused records. The connector knows nothing of them, so its counts leave them out. */
    refusedGapIds: (): ReadonlySet<string> => refusedGapIds,
    /** Notes a gap this run made for a refused record. */
    reportRefused(stream: string, gapKey: string, gapId: string): void {
      open(stream, gapKey, gapId);
      refusedGapIds.add(gapId);
    },
    /** Notes a gap this run made. */
    report(stream: string, recordKey: string, gapId: string): void {
      open(stream, recordKey, gapId);
      reportedByStream.set(stream, (reportedByStream.get(stream) ?? new Set<string>()).add(recordKey));
    },
    /** The keys this run reported on `stream`, closed since or not. */
    reportedKeys: (stream: string): ReadonlySet<string> => reportedByStream.get(stream) ?? new Set(),
  };
}
