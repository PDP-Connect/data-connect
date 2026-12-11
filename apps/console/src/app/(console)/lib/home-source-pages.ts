// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { loadConnectorSummaryPage, type ConnectorSummaryPageResult } from "../components/connector-summary-page.tsx";
import type { ConnectorSummaryPageState } from "../components/connector-summary-pager.ts";

/** Home needs every data source to say what needs the person; 10 pages of 100 is a bound, not a promise. */
export const HOME_SOURCE_PAGE_CAP = 10;

type Fetch<T> = (opts: { cursor?: string; limit: number }) => Promise<{
  data: readonly T[];
  has_more: boolean;
  next_cursor?: string;
  fleet_health?: unknown;
}>;

/**
 * Read the data sources from the first page on, following each continuation, so a source that needs the
 * person on a later page is still counted. A later page that fails, or the cap, leaves `hasMore` true:
 * Home then says it did not check them all, never that nothing needs the person.
 */
export async function loadHomeSourcePages<T>(
  state: ConnectorSummaryPageState,
  fetchPage: Fetch<T>,
  cap = HOME_SOURCE_PAGE_CAP,
): Promise<ConnectorSummaryPageResult<T>> {
  const first = await loadConnectorSummaryPage<T, undefined, undefined>(state, fetchPage as never);
  if (first.kind === "error") return first;
  const items = [...first.items];
  let last = first;
  for (let page = 1; page < cap && last.hasMore && last.nextCursor; page += 1) {
    const next = await loadConnectorSummaryPage<T, undefined, undefined>({ cursor: last.nextCursor }, fetchPage as never);
    if (next.kind === "error") return { ...last, items, hasMore: true, runtime: undefined };
    items.push(...next.items);
    last = next;
  }
  return { ...last, items, runtime: undefined };
}
