// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rowPrimary, formatCalendarDate, formatRelative, humanizeFieldLabel } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type { ExplorerConnectionFacet } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { descriptorHasMore, type SetDescriptor } from "@pdpp/operator-ui/explore/set-descriptor";
import { recordCalendarDay, writtenRecordDay, type ViewerTimeZone } from "./record-calendar-day.ts";
import type { SourceStreamGroup } from "./explore-facet-groups.ts";

export const EXPLORE_LOADING_MESSAGE = "Loading records.";
export const EXPLORE_EMPTY_MESSAGE = "No records match this view.";
export const EXPLORE_FAILED_MESSAGE = "Couldn’t load records.";

/** A declared readable title, then the authored singular or human kind. */
export function exploreRecordTitle({ preview, stream, recordLabel }: Pick<ExplorerFeedEntry, "preview" | "stream" | "recordLabel"> & { snippet?: string | undefined }): string {
  return rowPrimary(preview ?? null, recordLabel ?? humanizeFieldLabel(stream));
}

/** A record whose title is only its kind's name ("User", "Balances") says nothing about the record. */
export function isBareKindTitle(entry: Pick<ExplorerFeedEntry, "preview" | "stream" | "recordLabel">): boolean {
  return exploreRecordTitle(entry) === (entry.recordLabel ?? humanizeFieldLabel(entry.stream));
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
    time: exploreRecordTime(entry.displayAt, now, local ? Intl.DateTimeFormat().resolvedOptions().timeZone : 0),
    title: exploreRecordTitle(entry),
  };
}

export function exploreRecordCalendarDate(value: string, zone: ViewerTimeZone = 0): string {
  const day = recordCalendarDay(value, zone);
  return day ? formatCalendarDate(new Date(`${day}T00:00:00Z`)) : "";
}

/** Relative times describe instants. A written calendar value stays on its original day. */
export function exploreRecordTime(value: string, now = Date.now(), zone: ViewerTimeZone = 0): string {
  const date = new Date(value);
  const withinAWeek = Math.abs(date.getTime() - now) < 7 * 24 * 60 * 60 * 1000;
  return withinAWeek && !writtenRecordDay(value) ? formatRelative(date, now) : exploreRecordCalendarDate(value, zone);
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
/**
 * The account part of a source's display name: "Gmail - ada@example.com" is the Gmail connector's
 * account "ada@example.com". A name that is only the connector's name has no account part.
 */
export function exploreAccountLabel(connectionDisplayName: string | null | undefined, connectorId: string): string | undefined {
  const name = connectionDisplayName?.replace(/\s+/g, " ").trim();
  if (!name) return undefined;
  const connector = exploreKindLabel(connectorId).toLowerCase();
  const separated = name.split(/\s+[-–—]\s+/);
  const rest = separated.length > 1 && separated[0]?.toLowerCase() === connector ? separated.slice(1).join(" - ") : name;
  return rest.toLowerCase() === connector ? undefined : rest;
}

/**
 * A row's one second line. It names the account only when the person has more than one account for
 * the source (`account`), the kind only when the page does not already say it (`hideKind`), and
 * otherwise the record's own second fact; nothing when there is none.
 */
export function exploreRecordSecond(
  entry: Pick<ExplorerFeedEntry, "stream" | "preview" | "recordLabel" | "connectionDisplayName"> & {snippet?: string | undefined},
  options: { account?: string | undefined; hideKind?: boolean } = {}
): string | undefined {
  const kind = entry.recordLabel ?? exploreKindLabel(entry.stream);
  const named = exploreRecordTitle(entry) !== kind;
  const secondary = entry.preview?.body?.replace(/\s+/g, " ").trim() || (!entry.preview ? entry.snippet?.replace(/\s+/g, " ").trim() : undefined);
  const own = secondary ?? (named ? undefined : entry.preview?.author?.replace(/\s+/g, " ").trim());
  const joined = (parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ") || undefined;
  if (options.hideKind) return joined([options.account, own]);
  if (named) return own ? joined([options.account, own]) : joined([kind, options.account]);
  return joined([options.account, own]);
}
