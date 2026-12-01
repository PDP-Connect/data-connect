// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rowPrimary, formatCalendarDate, formatInstantAbsolute, formatRelative, humanizeFieldLabel } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type { ExplorerConnectionFacet } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { descriptorHasMore, type SetDescriptor } from "@pdpp/operator-ui/explore/set-descriptor";
import type { SourceStreamGroup } from "./explore-facet-groups.ts";

export const EXPLORE_LOADING_MESSAGE = "Loading records.";
export const EXPLORE_EMPTY_MESSAGE = "No records match this view.";
export const EXPLORE_FAILED_MESSAGE = "Couldn’t load records.";

/** A declared readable title, then the authored singular or human kind. */
export function exploreRecordTitle({ preview, stream, recordLabel }: Pick<ExplorerFeedEntry, "preview" | "stream" | "recordLabel"> & { snippet?: string | undefined }): string {
  return rowPrimary(preview ?? null, recordLabel ?? humanizeFieldLabel(stream));
}

export function exploreKindLabel(stream: string): string {
  return humanizeFieldLabel(stream);
}

export interface ExploreDataSourceRow {
  connection: ExplorerConnectionFacet;
  kinds: Array<{ count: number; excluded: boolean; label: string; selected: boolean; stream: string }>;
}

/** Pair each account with its own selectable record kinds for the single filter list. */
export function exploreDataSourceRows(
  connections: readonly ExplorerConnectionFacet[],
  groups: readonly SourceStreamGroup[]
): ExploreDataSourceRow[] {
  const groupByConnection = new Map(groups.map((group) => [group.connectionId, group]));
  return connections.map((connection) => ({
    connection,
    kinds: (groupByConnection.get(connection.connectionId)?.streams ?? []).map((kind) => ({
      count: kind.loadedCount,
      excluded: kind.excluded,
      label: exploreKindLabel(kind.stream),
      selected: kind.selected,
      stream: kind.stream,
    })),
  }));
}

/** The one row's visible text, kept free of wire names and technical identifiers. */
export function exploreRecordRow(entry: Pick<ExplorerFeedEntry, "connectionDisplayName" | "displayAt" | "preview" | "stream" | "recordLabel"> & { snippet?: string | undefined }, now = Date.now(), local = false) {
  return {
    kind: exploreKindLabel(entry.stream),
    source: entry.connectionDisplayName ?? "Data source",
    time: exploreRecordTime(entry.displayAt, now, local),
    title: exploreRecordTitle(entry),
  };
}

/**
 * Recent times use relative language. Older records use a calendar date: in UTC
 * where the page is drawn on the server, in the viewer's own zone (`local`) where
 * it is drawn only in the browser.
 */
export function exploreRecordTime(value: string, now = Date.now(), local = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const withinAWeek = Math.abs(date.getTime() - now) < 7 * 24 * 60 * 60 * 1000;
  return withinAWeek ? formatRelative(date, now) : local ? formatInstantAbsolute(date, "date", true) : formatCalendarDate(date);
}

export function exploreCountLine(args: {
  exactTotal: number | null;
  pageCount: number;
}): string {
  return args.exactTotal === null
    ? `Showing the newest ${args.pageCount.toLocaleString()}`
    : `${args.exactTotal.toLocaleString()} records`;
}

/**
 * What the page is narrowed to, in words ("Message bodies · Gmail"), or null when nothing is chosen.
 * Kinds come first, then sources; a chosen exclusion reads "Not …". Names are the ones the rows show.
 */
export function exploreScopeWords(args: {
  connections: readonly Pick<ExplorerConnectionFacet, "connectionId" | "displayName">[];
  excludeConnectionIds: readonly string[];
  excludeStreams: readonly string[];
  selectedConnectionIds: readonly string[];
  selectedStreams: readonly string[];
}): string | null {
  const sourceNames = (ids: readonly string[]) =>
    ids.map((id) => args.connections.find((connection) => connection.connectionId === id)?.displayName ?? "Another data source").join(", ");
  const parts = [
    args.selectedStreams.map(exploreKindLabel).join(", "),
    sourceNames(args.selectedConnectionIds),
    args.excludeStreams.length > 0 ? `Not ${args.excludeStreams.map(exploreKindLabel).join(", ")}` : "",
    args.excludeConnectionIds.length > 0 ? `Not ${sourceNames(args.excludeConnectionIds)}` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * The one line under the search box: how many results. A set that may continue says so rather
 * than naming a total it does not have; a bounded sample says how many it kept of how many matched.
 */
export function exploreResultsLine(descriptor: SetDescriptor, shown: number): string {
  const noun = (count: number) => `${count.toLocaleString()} ${count === 1 ? "result" : "results"}`;
  if (descriptor.kind === "filtered_exact") {
    return noun(descriptor.total);
  }
  if (descriptor.kind === "relevance_bounded") {
    if (typeof descriptor.total === "number" && descriptor.total > shown) {
      return `Top ${shown.toLocaleString()} of ${noun(descriptor.total)}`;
    }
    return noun(typeof descriptor.total === "number" ? descriptor.total : shown);
  }
  return descriptorHasMore(descriptor) ? `${shown.toLocaleString()} or more results` : noun(shown);
}

/** Choosing a kind always keeps it reachable; placement only narrows mixed feeds. */
export function isMixedFeedRow(entry: {feedRole?: string | undefined}, selectedStreams: readonly string[] = []) {
  return selectedStreams.length > 0 || !entry.feedRole || entry.feedRole === "row";
}
export function exploreRecordSecond(entry: Pick<ExplorerFeedEntry, "stream" | "preview" | "recordLabel" | "connectionDisplayName"> & {snippet?: string | undefined}) {
  const source = entry.connectionDisplayName ?? "Data source";
  const kind = entry.recordLabel ?? exploreKindLabel(entry.stream);
  const named = exploreRecordTitle(entry) !== kind;
  const secondary = entry.preview?.body?.replace(/\s+/g, " ").trim() || (!entry.preview ? entry.snippet?.replace(/\s+/g, " ").trim() : undefined);
  if (named) return secondary ?? `${exploreKindLabel(entry.stream)} · ${source}`;
  return [source, secondary ?? entry.preview?.author?.replace(/\s+/g, " ").trim()].filter(Boolean).join(" · ");
}
