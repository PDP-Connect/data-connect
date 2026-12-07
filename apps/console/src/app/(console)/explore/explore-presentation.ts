// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatCalendarDate, formatRelative, humanRecordTitle, humanizeFieldLabel } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type { ExplorerConnectionFacet } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { descriptorHasMore, type SetDescriptor } from "@pdpp/operator-ui/explore/set-descriptor";
import { recordCalendarDay, writtenRecordDay, type ViewerTimeZone } from "./record-calendar-day.ts";
import type { SourceStreamGroup } from "./explore-facet-groups.ts";

export const EXPLORE_LOADING_MESSAGE = "Loading records.";
export const EXPLORE_EMPTY_MESSAGE = "No records match this view.";
export const EXPLORE_FAILED_MESSAGE = "Couldn’t load records.";

const TITLE_FIELD_ORDER = ["title", "subject", "name", "description"] as const;
const TITLE_MAX_CHARS = 120;
/** One long token with no space (a tracking token, a URL, a hash) is not something a person reads as a name. */
const UNBROKEN_TOKEN_MIN_CHARS = 32;
const OPAQUE_TOKEN_MIN_CHARS = 16;
const HEX_MIN_CHARS = 8;
const BASE64_WORD_MIN_CHARS = 12;
const BASE64_CASE_CHANGES = 3;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+$/i;
/** The same two shapes anywhere in a longer text: after a bracket, quote, colon, space or the start. */
const EMBEDDED_EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const EMBEDDED_URL_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|(?<![\p{L}\p{N}])www\.)\S+/iu;
/** Long ids: only id characters, and a digit or one of + / = _ in them (so a long plain word is not one). */
const OPAQUE_ID_RE = /^[A-Za-z0-9+/_=-]+$/;
const ID_MARK_RE = /[0-9+/=_]/;
const HEX_RE = /^[0-9a-f]+$/i;
const LETTERS_ONLY_RE = /^\p{L}+$/u;
const CASE_CHANGE_RE = /\p{Ll}\p{Lu}/gu;
/** Markup, braces, a statement end, an arrow, a call with no arguments, or a declaration or import up front. */
const CODE_LIKE_RE = /[{}]|;\s*$|=>|<\/?[a-z][^>]*>|<!|\w\(\)|^\s*(?:const|let|var)\s+[\w$]+\s*=|^\s*function\s*[\w$]*\s*\(|^\s*def\s+\w+\s*\(|^\s*import\s+.+\s+from\s+["']/i;
/** A single plain word: letters, with a hyphen or apostrophe inside ("Hello", "McDonald", "Zoë", "well-known"). */
const PLAIN_WORD_RE = /^\p{L}[\p{L}'’-]*$/u;

/** A letters-only token that changes case again and again reads as base64, not as a word ("McDonald" has one change). */
function looksBase64(text: string): boolean {
  return text.length >= BASE64_WORD_MIN_CHARS && LETTERS_ONLY_RE.test(text) && (text.match(CASE_CHANGE_RE)?.length ?? 0) >= BASE64_CASE_CHANGES;
}

/**
 * Text a person reads as a name. A declared title is the author's word, so it is screened only for
 * shapes no one would call a name (placeholders, ids, a whole address or link, hashes); it is shown as
 * text, so markup in it is harmless. Text the record only happens to carry (`strict`) must also be
 * words: no code, no address or link anywhere in it (it is refused whole, never trimmed to a
 * fragment), and a lone token has to be one plain word.
 */
function humanTitleText(value: string | undefined, strict = false): string | undefined {
  const text = humanRecordTitle(value);
  if (!text || EMAIL_RE.test(text) || URL_RE.test(text)) return undefined;
  if (strict && (CODE_LIKE_RE.test(text) || EMBEDDED_EMAIL_RE.test(text) || EMBEDDED_URL_RE.test(text))) return undefined;
  if (!/\s/.test(text)) {
    if (text.length >= UNBROKEN_TOKEN_MIN_CHARS) return undefined;
    if (text.length >= OPAQUE_TOKEN_MIN_CHARS && OPAQUE_ID_RE.test(text) && ID_MARK_RE.test(text)) return undefined;
    if (text.length >= HEX_MIN_CHARS && HEX_RE.test(text) && (/\d/.test(text) || text.length >= OPAQUE_TOKEN_MIN_CHARS)) return undefined;
    if (looksBase64(text) || (strict && !PLAIN_WORD_RE.test(text))) return undefined;
  }
  return text.length > TITLE_MAX_CHARS ? `${text.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…` : text;
}

/** The first human title, subject, name or description field the record carries. */
function firstHumanField(preview: ExplorerFeedEntry["preview"]): string | undefined {
  for (const name of TITLE_FIELD_ORDER) {
    const field = preview?.fields?.find(candidate => candidate.name.toLowerCase() === name);
    const text = humanTitleText(field?.value, true);
    if (text) return text;
  }
  return undefined;
}

/** "Threads" to "Thread", "Message bodies" to "Message body": the one record, not the kind. */
function singularKind(label: string): string {
  if (/ies$/i.test(label)) return `${label.slice(0, -3)}y`;
  return /[^s]s$/i.test(label) ? label.slice(0, -1) : label;
}

type TitleInput = Pick<ExplorerFeedEntry, "preview" | "stream" | "recordLabel"> & Partial<Pick<ExplorerFeedEntry, "displayAt" | "connectionDisplayName" | "sourceName" | "parentFacts">> & {
  snippet?: string | undefined;
  /** The person's own zone: the date a nameless record is "from" is that day, never the server's. Production callers always pass it; left out, the day is the UTC day. */
  zone?: ViewerTimeZone;
};

/** The record's name, and whether it was built from the record's kind (the last resort). */
function namedRecordTitle(preview: ExplorerFeedEntry["preview"]): string | undefined {
  const named = humanTitleText(preview?.title);
  const fallback = preview?.titleFallback;
  const actor = fallback?.actor && !fallback.actor.includes("@") ? humanTitleText(fallback.actor, true) : undefined;
  const fromActor = actor ? `From ${actor}` : undefined;
  const fieldText = firstHumanField(preview);
  const bodyText = humanTitleText(fallback ? fallback.bodyFirstLine : preview?.body?.split(/\r?\n/u, 1)[0], true);
  // A kind that declares a title but this record has none (mail without a subject) is named by its sender;
  // a kind without a title (chat) is named by its first line of text.
  return named ?? fieldText ?? (fallback?.titleRoleDeclared ? fromActor ?? bodyText : bodyText ?? fromActor);
}

function resolveRecordTitle({ preview, stream, recordLabel, displayAt, connectionDisplayName, parentFacts, zone }: TitleInput): { fromKind: boolean; title: string } {
  const named = namedRecordTitle(preview) ?? humanTitleText(parentFacts?.title);
  if (named) return { fromKind: false, title: named };
  const from = (displayAt ? exploreRecordCalendarDate(displayAt, zone ?? 0) : "") || connectionDisplayName?.trim();
  if (!from) return { fromKind: true, title: "Untitled record" };
  return { fromKind: true, title: `${recordLabel ?? singularKind(humanizeFieldLabel(stream))} from ${from}` };
}

/**
 * A record is never titled by its kind. In order: the declared title; the first human
 * text it carries (title, subject, name or description, then its body), or "From <sender>" when its
 * kind declares a title this record lacks; the date
 * it is from ("Thread from Dec 4, 2026"), else the source ("Thread from Gmail").
 */
export function exploreRecordTitle(entry: TitleInput): string {
  return resolveRecordTitle(entry).title;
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

/** The line a shown record leads with when it has no text of its own. `muted` is the grey "No text". */
export interface RecordLead {
  readonly muted: boolean;
  readonly text: string;
}

/**
 * What a shown record with nothing of its own to lead with says: what its readable children carry
 * (attachments by name, or the first lines of its body), else "No text". Never an empty line.
 */
export function recordLead(entry: { childSummary?: string | undefined; hasOwnContent?: boolean | undefined; preview?: { title?: string | undefined } | undefined }): RecordLead | undefined {
  if (entry.hasOwnContent !== false) return undefined;
  // The title already comes from the child (a lone attachment names the row): do not say it twice.
  if (entry.childSummary && entry.childSummary === entry.preview?.title?.trim()) return undefined;
  return entry.childSummary ? { muted: false, text: entry.childSummary } : { muted: true, text: "No text" };
}

/** The one row's visible text, kept free of wire names and technical identifiers. */
export function exploreRecordRow(entry: Pick<ExplorerFeedEntry, "connectionDisplayName" | "displayAt" | "preview" | "stream" | "recordLabel"> & Partial<Pick<ExplorerFeedEntry, "sourceName" | "parentFacts">> & { snippet?: string | undefined }, now: number, zone: ViewerTimeZone) {
  return {
    kind: exploreKindLabel(entry.stream),
    source: entry.sourceName ?? entry.connectionDisplayName ?? "Data source",
    time: exploreRecordTime(entry.displayAt, now, zone),
    title: exploreRecordTitle({ ...entry, zone }),
  };
}

export function exploreRecordCalendarDate(value: string, zone: ViewerTimeZone): string {
  const day = recordCalendarDay(value, zone);
  return day ? formatCalendarDate(new Date(`${day}T00:00:00Z`)) : "";
}

/** Relative times describe instants. A written calendar value stays on its original day. */
export function exploreRecordTime(value: string, now: number, zone: ViewerTimeZone): string {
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

/** Only structural feed roles are handled here. Content membership is decided before paging by the server. */
export function isMixedFeedRow(entry: Partial<Pick<ExplorerFeedEntry, "feedRole">>, selectedStreams: readonly string[] = []) {
  return selectedStreams.length > 0 || !entry.feedRole || entry.feedRole === "row";
}

type FallbackSource = Pick<ExplorerFeedEntry, "connectionId" | "connectorId" | "stream"> & TitleInput;
export type FeedRowItem<T extends FallbackSource> = { entry: T } | { label: string; run: readonly T[] };

/**
 * The date fallback ("Message from Dec 5, 2026") is the last resort and must not repeat down a
 * list. Consecutive records of one kind from one source that would all read that way become one
 * item: "14 messages from Gmail". Every record stays reachable: the item opens to show them.
 * A single one stays as it is, and so does every record that has a name. A run never crosses
 * `bucket` (the local day, for a list that sorts by day), so each day keeps its own.
 */
export function groupDateFallbackRuns<T extends FallbackSource>(entries: readonly T[], bucket: (entry: T) => string = () => ""): FeedRowItem<T>[] {
  const items: FeedRowItem<T>[] = [];
  let open: T[] = [];
  const flush = () => {
    const first = open[0];
    if (first && open.length > 1) {
      const source = first.sourceName ?? first.connectionDisplayName ?? "this data source";
      items.push({
        label: `${open.length.toLocaleString()} ${exploreKindLabel(first.stream).toLowerCase()} from ${source}`,
        run: open,
      });
    } else {
      items.push(...open.map((entry) => ({ entry })));
    }
    open = [];
  };
  for (const entry of entries) {
    const previous = open[0];
    const fallback = resolveRecordTitle(entry).fromKind;
    if (fallback && previous && previous.connectionId === entry.connectionId && previous.connectorId === entry.connectorId && previous.stream === entry.stream && bucket(previous) === bucket(entry)) {
      open.push(entry);
      continue;
    }
    flush();
    if (fallback) {
      open = [entry];
    } else {
      items.push({ entry });
    }
  }
  flush();
  return items;
}
/**
 * The shared source display name, omitted when it would repeat the connector name.
 */
export function exploreAccountLabel(connectionDisplayName: string | null | undefined, connectorId: string): string | undefined {
  const name = connectionDisplayName?.replace(/\s+/g, " ").trim();
  if (!name) return undefined;
  const connector = exploreKindLabel(connectorId).toLowerCase();
  return name.toLowerCase() === connector ? undefined : name;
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
  const secondary = entry.preview?.body?.replace(/\s+/g, " ").trim() || (!entry.preview ? entry.snippet?.replace(/\s+/g, " ").trim() : undefined);
  // Only whether the record has a name of its own matters here; the date a nameless one is "from" is not used.
  const named = namedRecordTitle(entry.preview);
  const fromKind = named === undefined;
  const title = named ?? "";
  const own = (secondary && secondary !== title ? secondary : undefined) ?? (fromKind ? entry.preview?.author?.replace(/\s+/g, " ").trim() : undefined);
  const joined = (parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ") || undefined;
  // A title built from the kind already says it; a title from the record's own text leaves the kind for here.
  if (options.hideKind || fromKind || own) return joined([options.account, own]);
  return joined([kind, options.account]);
}
