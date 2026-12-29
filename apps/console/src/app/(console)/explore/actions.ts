"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ExploreBucketRequest } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { BUCKET_TIME_ZONE, bucketRequestUntil, type BucketSeries, chartIsVisible } from "@pdpp/operator-ui/explore/over-time-chart";
import { mapBucketsResponseToSeries } from "@pdpp/operator-ui/explore/over-time-chart-bucket-mapping";
import { FEED_TOTAL_CAP as SEARCH_SCREEN } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { liveDashboardDataSource } from "../lib/data-source.ts";
import { getOwnerToken, ReferenceServerUnreachableError } from "../lib/owner-token.ts";
import { verifyDashboardSession } from "../lib/verify-session.ts";
import type { SearchBackStep } from "./search-back.ts";

export interface SearchBackRequest {
  connectionIds: readonly string[];
  cursor: string;
  excludeConnectionIds: readonly string[];
  excludeStreams: readonly string[];
  /** "next" starts the screen after the cursor, "fill" goes on with its unfinished one. */
  read: "fill" | "next";
  streams: readonly string[];
  words: string;
}

/** One step of a "Newest first" search: looks at a fixed number of older records. The page shows the found ones by the cursor. */
export async function searchBackStep({ cursor, read, words, ...scope }: SearchBackRequest): Promise<SearchBackStep> {
  await verifyDashboardSession();
  const startedAt = performance.now();
  const page = await liveDashboardDataSource.listExploreTimeline({
    ...scope,
    cursor,
    fillScreen: read === "fill",
    limit: SEARCH_SCREEN,
    words,
  });
  return {
    added: page.data.length,
    cursor: page.page_cursor ?? cursor,
    searchedBackTo: page.searched_back_to ?? null,
    tookMs: performance.now() - startedAt,
  };
}

/**
 * DEFERRED over-time chart load (the ~7s-Explore fix).
 *
 * `assembleExplorerData` no longer awaits the 3.6s `/_ref/explore/records/buckets`
 * aggregate on the server-component critical path — the feed (~860ms) renders
 * immediately. Instead it returns the computed `ExploreBucketRequest` and the
 * canvas calls THIS action post-mount to fill the chart band in
 * (Linear/Vercel "list instant, chart fills in"). The default request covers the
 * last 30 days of the selected source; an explicit date filter selects its range.
 *
 * HONESTY (preserved exactly):
 *   - `total` is the server's exact `extent.count` for the chart's date range,
 *     mapped by the SAME `mapBucketsResponseToSeries` the old
 *     inline `loadBucketSeries` used. Deferring changes only WHEN it loads.
 *   - search suppression: the assembler returns a null `bucketRequest` for
 *     search / relevance_bounded / no-targets (so the canvas never calls this),
 *     and we ALSO re-assert `chartIsVisible` here so a hand-forged request can
 *     never make the aggregate sum the full corpus under a search lens.
 *   - chart scope == feed scope: `connections`/`streams` are the IDENTICAL
 *     structural targets the feed shows, computed in the assembler.
 *
 * Owner-gated like every other dashboard action (`verifyDashboardSession` +
 * `getOwnerToken`). A read fault returns a failure for the chart — the feed is already
 * painted and unaffected — so this never throws into a route error boundary.
 */
export async function loadExploreBuckets(req: ExploreBucketRequest): Promise<{ ok: true; series: BucketSeries | null } | { ok: false }> {
  // Re-assert the suppression gate server-side. The assembler already nulls the
  // request for search / relevance_bounded, but the action is independently
  // callable, so never let a forged request scope the all-corpus aggregate under
  // a search lens (the bars would lie against the matched feed).
  if (!chartIsVisible(req.descriptorKind, req.fromSearch)) {
    return { ok: true, series: null };
  }
  try {
    await verifyDashboardSession();
    await getOwnerToken();
    const response = await liveDashboardDataSource.listExploreRecordBuckets({
      connections: req.connections,
      // Carry the feed's `-con:` exclusions so the aggregate drops the same
      // connections the feed hid (chart scope == feed scope). `chartTargets` does
      // not pre-filter excluded connections out of `connections`, so this is the
      // only place the exclusion is applied to the bucket scan.
      excludeConnections: req.excludeConnections,
      excludeStreams: req.excludeStreams,
      granularity: req.defaultRange ? "day" : "auto",
      since: req.since || undefined,
      streams: req.streams,
      timeZone: req.timeZone || BUCKET_TIME_ZONE,
      until: bucketRequestUntil(req.until, req.defaultRange),
    });
    // The single call either counts the requested range exactly or fails
    // (→ failure), so a returned series is never a silent undercount.
    return { ok: true, series: mapBucketsResponseToSeries(response, false) };
  } catch (error) {
      if (!(error instanceof ReferenceServerUnreachableError)) throw error;
    // The feed (already rendered) is untouched.
    return { ok: false };
  }
}
