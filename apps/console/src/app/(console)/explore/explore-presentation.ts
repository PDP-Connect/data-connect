// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords, formatCount } from "@pdpp/display/plain-words";
import { humanRecordTitle, humanizeFieldLabel, readingAuthorLabel, type RecordPlacement, type StreamManifestEntry, streamDisplayLabel, streamSingularLabel } from "@pdpp/display";
import { formatReadDate, formatReadDateTime, readStoredTime, readTimeDayDistance } from "@pdpp/display/date-words";
import { formatReadRelativeTime } from "@pdpp/display/relative-time";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type { ExplorerConnectionFacet } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { descriptorHasMore, type SetDescriptor } from "@pdpp/operator-ui/explore/set-descriptor";
import { DEFAULT_LANGUAGE, personDate } from "../history/day-cut.ts";
import { NO_NAME_FALLBACK } from "../lib/connection-display-name.ts";
import { midSentenceKind } from "../lib/source-record-label.ts";
import { declaredRecordDateTime, recordCalendarDay, writtenRecordDay, type ViewerTimeZone } from "./record-calendar-day.ts";
import type { SourceStreamGroup } from "./explore-facet-groups.ts";

export const EXPLORE_LOADING_MESSAGE = "Loading records.";
export const EXPLORE_EMPTY_MESSAGE = "No records match this view.";
export const EXPLORE_FAILED_MESSAGE = "Couldn’t load records.";
/** Shown once at the top of Explore after the loader restarted it because the page position no longer applied. */
export const EXPLORE_RESTARTED_MESSAGE = "Explore restarted from the top because it was updated.";

export function presentRecordRowDate({
  displayAt, placement, legacyEventAt, fallbackLabel, language, now, zone, showInstant,
}: {
  displayAt: string;
  placement: RecordPlacement | null | undefined;
  legacyEventAt: string | undefined;
  fallbackLabel: string | null;
  language: string;
  now: number;
  zone: ViewerTimeZone;
  showInstant: boolean;
}) {
  const sortValue = placement === undefined ? displayAt : placement?.at ?? "";
  const eventAt = placement === undefined
    ? legacyEventAt
    : placement?.kind === "event" && !writtenRecordDay(sortValue) ? sortValue : undefined;
  const instant = showInstant ? declaredRecordDateTime(eventAt, zone, language, now) : null;
  if (instant) return { sortValue, dateTime: instant.dateTime, label: instant.label };
  const label = fallbackLabel && (placement?.kind === "added" || placement?.kind === "saved")
    ? `${placement.kind} ${fallbackLabel}`
    : fallbackLabel;
  return { sortValue, dateTime: placement?.at ?? null, label };
}

const TITLE_FIELD_ORDER = ["title", "subject", "name", "description"] as const;
const TITLE_MAX_CHARS = 120;
/** The shared record row cuts its title by lines in CSS; this only bounds the text it is given. */
export const ROW_TITLE_MAX_CHARS = 400;
/** A row's longer title copies are bounded; the record page (no limit) reads its preview's own full text. */
const usesRowCopy = (limit: number) => limit > TITLE_MAX_CHARS && Number.isFinite(limit);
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

function looksOpaque(text: string): boolean {
  return (text.length >= OPAQUE_TOKEN_MIN_CHARS && OPAQUE_ID_RE.test(text) && ID_MARK_RE.test(text)) ||
    (text.length >= HEX_MIN_CHARS && HEX_RE.test(text) && (/\d/.test(text) || text.length >= OPAQUE_TOKEN_MIN_CHARS)) ||
    looksBase64(text);
}

const HIDDEN_ACTOR_MARK = /[\p{Cc}\p{Cf}]/u;
/** A message's raw role word ("assistant") is not a sender's name and never names a row. */
const MESSAGE_ROLE_WORDS = new Set(["assistant", "system", "tool", "user"]);
const isMessageRoleWord = (value: string | undefined) => value !== undefined && MESSAGE_ROLE_WORDS.has(value.trim().toLowerCase());
const SPACED_HEX_ID = /^(?=[\da-f ]*\d)(?=(?: *[\da-f]){12})[\da-f]+(?: +[\da-f]+)+$/iu;

/** An undeclared actor may be readable as a field even when it cannot name a sender. */
export function undeclaredActorPresentation(value: string): { name?: string; hide: boolean } {
  const text = value.trim();
  if (!text) return { hide: false };
  const segments = text.split("/");
  const readablePath = segments.length > 1 && segments.every(segment => PLAIN_WORD_RE.test(segment) && !looksOpaque(segment));
  const hide = HIDDEN_ACTOR_MARK.test(value) || EMAIL_RE.test(text) || EMBEDDED_EMAIL_RE.test(text) ||
    URL_RE.test(text) || EMBEDDED_URL_RE.test(text) || SPACED_HEX_ID.test(text) ||
    (!readablePath && !/\s/u.test(text) && looksOpaque(text));
  if (hide || readablePath || /[@<>]/u.test(text) || !/\p{L}/u.test(text)) return { hide };
  const name = humanTitleText(text, true);
  if (!name) return { hide };
  const first = String.fromCodePoint(name.codePointAt(0)!);
  return { hide, name: first.toUpperCase() + name.slice(first.length) };
}

/**
 * Text a person reads as a name. A declared title is the author's word, so it is screened only for
 * shapes no one would call a name (placeholders, ids, a whole address or link, hashes); it is shown as
 * text, so markup in it is harmless. Text the record only happens to carry (`strict`) must also be
 * words: no code, no address or link anywhere in it (it is refused whole, never trimmed to a
 * fragment), and a lone token has to be one plain word.
 */
function humanTitleText(value: string | undefined, strict = false, limit = TITLE_MAX_CHARS): string | undefined {
  const text = humanRecordTitle(value);
  if (!text || EMAIL_RE.test(text) || URL_RE.test(text)) return undefined;
  if (strict && (CODE_LIKE_RE.test(text) || EMBEDDED_EMAIL_RE.test(text) || EMBEDDED_URL_RE.test(text))) return undefined;
  if (!/\s/.test(text)) {
    if (text.length >= UNBROKEN_TOKEN_MIN_CHARS || looksOpaque(text) || (strict && !PLAIN_WORD_RE.test(text))) return undefined;
  }
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/** The first human title, subject, name or description field the record carries. */
function firstHumanField(preview: ExplorerFeedEntry["preview"], limit: number): string | undefined {
  for (const name of TITLE_FIELD_ORDER) {
    const field = preview?.fields?.find(candidate => candidate.name.toLowerCase() === name);
    const full = usesRowCopy(limit) && field ? preview?.rowTitleFields?.[field.name] : undefined;
    // The longer text can carry a link or code past the compact cut; then the compact text still names the row.
    const text = humanTitleText(full, true, limit) ?? humanTitleText(field?.value, true, limit);
    if (text) return text;
  }
  return undefined;
}

type TitleInput = Pick<ExplorerFeedEntry, "preview" | "stream" | "recordLabel" | "recordTitleLabel"> & Partial<Pick<ExplorerFeedEntry, "displayAt" | "connectionDisplayName" | "sourceName" | "parentFacts">> & {
  snippet?: string | undefined;
  /** The person's own zone: the date a nameless record is "from" is that day, never the server's. Production callers always pass it; left out, the day is the UTC day. */
  zone?: ViewerTimeZone;
  hideSource?: boolean;
};

/** The record's name, and whether it was built from the record's kind (the last resort). */
function namedRecordTitle(preview: ExplorerFeedEntry["preview"], limit = TITLE_MAX_CHARS): { title: string; fromActor?: true } | undefined {
  const named = humanTitleText(usesRowCopy(limit) ? preview?.rowTitle : undefined, false, limit) ??
    humanTitleText(preview?.title, false, limit);
  const fallback = preview?.titleFallback;
  const declared = preview?.declaredAuthor;
  const legacyActor = declared === undefined && !isMessageRoleWord(fallback?.actor) ? fallback?.actor : undefined;
  const fallbackActor = declared && declared.who !== "service" ? readingAuthorLabel(declared, "") : legacyActor;
  const actor = fallbackActor && !/[@<>]/u.test(fallbackActor) &&
    !HIDDEN_ACTOR_MARK.test(fallbackActor) && !SPACED_HEX_ID.test(fallbackActor)
    ? humanTitleText(fallbackActor, true) : undefined;
  const fromActor = actor ? { title: `From ${actor}`, fromActor: true as const } : undefined;
  const fieldText = firstHumanField(preview, limit);
  const compactLine = fallback ? fallback.bodyFirstLine : preview?.body?.split(/\r?\n/u, 1)[0];
  const bodyText = humanTitleText(usesRowCopy(limit) ? preview?.rowBodyFirstLine : undefined, true, limit) ??
    humanTitleText(compactLine, true, limit);
  // A kind that declares a title but this record has none (mail without a subject) is named by its sender;
  // a kind without a title (chat) is named by its first line of text.
  // Explicit title/body keeps the existing ordering. Files replace only the
  // synthetic actor name when the record contains no readable text of its own.
  const files = preview?.hasDeclaredText === false ? preview.attachments : undefined;
  const title = named ?? fieldText ?? files;
  const fromBody = bodyText ? { title: bodyText } : undefined;
  return title ? { title } : fallback?.titleRoleDeclared ? fromActor ?? fromBody : fromBody ?? fromActor;
}

/** How a date is written: the person's language, and the clock that decides which year is the current one. */
export type TitleDates = { language: string; now?: number | undefined };

export function resolveRecordTitle({ preview, stream, recordLabel, recordTitleLabel, displayAt, connectionDisplayName, parentFacts, zone, hideSource }: TitleInput, dates: TitleDates, limit = TITLE_MAX_CHARS): { fromKind: boolean; title: string; fromActor?: true } {
  const named = namedRecordTitle(preview, limit);
  if (named) return { fromKind: false, ...named };
  const parentTitle = humanTitleText(parentFacts?.title, false, limit);
  if (parentTitle) return { fromKind: false, title: parentTitle };
  const from = (displayAt ? exploreRecordCalendarDate(displayAt, zone ?? 0, dates.language, dates.now) : "") || (hideSource ? "" : connectionDisplayName?.trim());
  // Every row is from one source: name the kind, never "Untitled record".
  if (!from) return { fromKind: true, title: hideSource ? recordTitleLabel ?? recordLabel ?? streamSingularLabel(stream) : "Untitled record" };
  return { fromKind: true, title: `${recordTitleLabel ?? recordLabel ?? streamSingularLabel(stream)} from ${from}` };
}

/**
 * A record is never titled by its kind. In order: the declared title; the first human
 * text it carries (title, subject, name or description, then its body), or "From <sender>" when its
 * kind declares a title this record lacks; the date
 * it is from ("Thread from Dec 4, 2026"), else the source ("Thread from Gmail").
 */
export function exploreRecordTitle(entry: TitleInput & TitleDates): string {
  return resolveRecordTitle(entry, entry).title;
}

/** A kind in words: the manifest's own label when it declares one, else the stream name made readable. */
export function exploreKindLabel(stream: string, declared?: string | undefined): string {
  return (typeof declared === "string" ? declared.trim() : "") || humanizeFieldLabel(stream);
}

/** The labels a manifest declares for its kinds, read by the one reader every surface uses. A kind with none is left out. */
export function declaredKindLabels(streams: readonly Pick<StreamManifestEntry, "display" | "name">[] | undefined): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const stream of streams ?? []) {
    // Only a label the manifest wrote: an absent one is left out, even though the shared reader now words it from the name.
    if (!stream.display?.label?.trim()) continue;
    const label = streamDisplayLabel(stream.name, stream as StreamManifestEntry).trim();
    if (label && label !== stream.name) labels[stream.name] = label;
  }
  return labels;
}

/** Names a kind for one account; without an account it answers only when every account that has the kind says it the same way. */
export type KindLabeler = (stream: string, connectionId?: string | null) => string;

export function kindLabeler(connections: readonly Pick<ExplorerConnectionFacet, "connectionId" | "streamLabels" | "streams">[]): KindLabeler {
  return (stream, connectionId) => {
    if (connectionId) return exploreKindLabel(stream, connections.find((connection) => connection.connectionId === connectionId)?.streamLabels?.[stream]);
    const said = new Set(connections.filter((connection) => connection.streams.includes(stream)).map((connection) => connection.streamLabels?.[stream]));
    const [only] = said;
    return exploreKindLabel(stream, said.size === 1 ? only : undefined);
  };
}

/**
 * The number beside the chosen kind in the sidebar: the same exact total the heading prints. Without one it
 * says the count is only what has loaded so far, never a bare number that could pass for the total.
 */
export function exploreKindFacetCount(args: { loaded: number; total: number | null; language: string }): string | null {
  if (args.total !== null) return formatCount(args.total, args.language);
  return args.loaded > 0 ? `${formatCount(args.loaded, args.language)} so far` : null;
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
      label: exploreKindLabel(kind.stream, connection.streamLabels?.[kind.stream]),
      selected: kind.selected,
      stream: kind.stream,
    })),
  }));
}

/** The line a shown record with nothing of its own to lead with reads: a grey "No text", never an empty line. */
export interface RecordLead {
  readonly muted: boolean;
  readonly text: string;
}

export function recordLead(entry: { hasOwnContent?: boolean | undefined }): RecordLead | undefined {
  return entry.hasOwnContent === false ? { muted: true, text: "No text" } : undefined;
}

/**
 * Whether every row shown is from the one connection the person chose, so no row needs to say its source. A search
 * hit that named no connection was matched to this one by its connector type alone, so it may be another account's.
 */
export function oneChosenSourceShown(selectedConnectionIds: readonly string[], rows: readonly Pick<ExplorerFeedEntry, "connectionInferred">[]): boolean {
  return selectedConnectionIds.length === 1 && !rows.some((row) => row.connectionInferred);
}

/** The one row's visible text, kept free of wire names and technical identifiers. */
export function exploreRecordRow(entry: TitleInput & Pick<ExplorerFeedEntry, "connectionDisplayName" | "displayAt"> & Partial<Pick<ExplorerFeedEntry, "declaredListTitle" | "declaredListEventAt" | "declaredListSender">>, now: number, zone: ViewerTimeZone, language: string, titleLimit = TITLE_MAX_CHARS) {
  // The time cell keeps the day the record was placed on. A declared date is said, and labelled, only when it is another day.
  const declaredDay = entry.declaredListEventAt ? recordCalendarDay(entry.declaredListEventAt, zone) : undefined;
  const otherDay = declaredDay !== undefined && declaredDay !== recordCalendarDay(entry.displayAt, zone);
  const date = otherDay && entry.declaredListEventAt ? exploreRecordCalendarDate(entry.declaredListEventAt, zone, language, now) : "";
  const sender = entry.declaredListSender;
  const dated = date ? `Dated ${date}` : "";
  const subtitle = sender && entry.declaredListEventAt ? (dated ? `From ${sender} · ${dated}` : `From ${sender}`) : dated && humanTitleText(entry.declaredListTitle) ? dated : undefined;
  return {
    kind: exploreKindLabel(entry.stream),
    source: entry.sourceName ?? entry.connectionDisplayName ?? "Data source",
    time: exploreRecordTime(entry.displayAt, now, zone, language),
    title: resolveRecordTitle({ ...entry, zone }, { language, now }, titleLimit).title,
    ...(subtitle ? { subtitle } : {}),
  };
}

export function exploreRecordCalendarDate(value: string, zone: ViewerTimeZone, language: string, now = Date.now()): string {
  const day = recordCalendarDay(value, zone);
  return day ? personDate(day, zone, language, now) : "";
}

/**
 * A record's own timestamp on its page: the date with the time of day ("Dec 4, 1:00 PM"). A written day has no
 * time of day and reads as a date; within a week of `now`, an instant reads relative, as in every list.
 */
export function exploreRecordMoment(value: string, now: number | undefined, zone: ViewerTimeZone, language: string): string {
  const read = readStoredTime(value);
  if (read.kind === "unreadable") return "";
  const options = { now: now ?? Date.now(), zone, language };
  if (read.kind === "instant" && now !== undefined && readTimeDayDistance(read, now, zone) < 7) {
    return formatReadRelativeTime(read, options);
  }
  return formatReadDateTime(read, zone, language, options.now);
}

/** Relative times describe instants. A written calendar value stays on its original day. */
export function exploreRecordTime(value: string, now: number, zone: ViewerTimeZone, language: string): string {
  const read = readStoredTime(value);
  if (read.kind === "unreadable") return "";
  return read.kind === "calendar-day" ? formatReadDate(read, zone, language, now) : formatReadRelativeTime(read, { now, zone, language });
}

export function exploreCountLine(args: {
  exactTotal: number | null;
  pageCount: number;
  language?: string;
}): string {
  const language = args.language ?? DEFAULT_LANGUAGE;
  return args.exactTotal === null
    ? `Showing the newest ${formatCount(args.pageCount, language)}`
    : `${formatCount(args.exactTotal, language)} records`;
}

/**
 * What the page is narrowed to, in words ("Message bodies · Gmail"), or null when nothing is chosen.
 * Kinds come first, then sources; a chosen exclusion reads "Not …". Names are the ones the rows show.
 */
export function exploreScopeWords(args: {
  connections: readonly Pick<ExplorerConnectionFacet, "connectionId" | "displayName" | "streamLabels" | "streams">[];
  excludeConnectionIds: readonly string[];
  excludeStreams: readonly string[];
  selectedConnectionIds: readonly string[];
  selectedStreams: readonly string[];
}): string | null {
  const sourceNames = (ids: readonly string[]) =>
    ids.map((id) => args.connections.find((connection) => connection.connectionId === id)?.displayName ?? "Another data source").join(", ");
  const kindOf = kindLabeler(args.connections.filter((connection) => (args.selectedConnectionIds.length ? args.selectedConnectionIds : args.connections.map((c) => c.connectionId)).includes(connection.connectionId)));
  const parts = [
    args.selectedStreams.map((stream) => kindOf(stream)).join(", "),
    sourceNames(args.selectedConnectionIds),
    args.excludeStreams.length > 0 ? `Not ${args.excludeStreams.map((stream) => kindOf(stream)).join(", ")}` : "",
    args.excludeConnectionIds.length > 0 ? `Not ${sourceNames(args.excludeConnectionIds)}` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * The one line under the search box: how many results. A set that may continue says so rather
 * than naming a total it does not have; a bounded sample says how many it kept of how many matched.
 */
export function exploreResultsLine(descriptor: SetDescriptor, shown: number, language = DEFAULT_LANGUAGE): string {
  const noun = (count: number) => countWords(count, { one: "result", other: "results" }, language);
  if (descriptor.kind === "filtered_exact") {
    return noun(descriptor.total);
  }
  if (descriptor.kind === "relevance_bounded") {
    if (typeof descriptor.total === "number" && descriptor.total > shown) {
      return `Top ${formatCount(shown, language)} of ${noun(descriptor.total)}`;
    }
    return noun(typeof descriptor.total === "number" ? descriptor.total : shown);
  }
  return descriptorHasMore(descriptor) ? `${formatCount(shown, language)} or more results` : noun(shown);
}

/** Only structural feed roles are handled here. Content membership is decided before paging by the server. */
export function isMixedFeedRow(entry: Partial<Pick<ExplorerFeedEntry, "feedRole">>, selectedStreams: readonly string[] = []) {
  return selectedStreams.length > 0 || !entry.feedRole || entry.feedRole === "row";
}

type FallbackSource = Pick<ExplorerFeedEntry, "connectionId" | "connectorId" | "stream"> & TitleInput;
export type FeedRowItem<T extends FallbackSource> = { entry: T } | { label: string; run: readonly T[] };

/** A run's label: "3 messages from Gmail", or "3 messages" when `source` is null (every row is from it). */
export function dateFallbackRunLabel(
  run: readonly FallbackSource[],
  language = DEFAULT_LANGUAGE,
  source: string | null = run[0] ? run[0].sourceName ?? run[0].connectionDisplayName ?? "this data source" : null,
  kindOf: KindLabeler = (stream) => exploreKindLabel(stream),
): string {
  const first = run[0];
  if (!first) return "";
  const kind = kindOf(first.stream, first.connectionId);
  const sourceDisplayName = source ?? first.sourceName ?? first.connectionDisplayName;
  const noun = midSentenceKind(kind, sourceDisplayName ? { displayName: sourceDisplayName } : undefined) ?? kind;
  const label = `${formatCount(run.length, language)} ${noun}`;
  return source === null ? label : `${label} from ${source}`;
}

/**
 * The date fallback ("Message from Dec 5, 2026") is the last resort and must not repeat down a
 * list. Consecutive records of one kind from one source that would all read that way become one
 * item: "14 messages from Gmail". Every record stays reachable: the item opens to show them.
 * A single one stays as it is, and so does every record that has a name. A run never crosses
 * `bucket` (the local day, for a list that sorts by day), so each day keeps its own.
 */
export function groupDateFallbackRuns<T extends FallbackSource>(
  entries: readonly T[],
  bucket: (entry: T) => string = () => "",
  language = DEFAULT_LANGUAGE,
  sourceName: (entry: T) => string | null = entry => entry.sourceName ?? entry.connectionDisplayName ?? "this data source",
  kindOf: KindLabeler = (stream) => exploreKindLabel(stream),
): FeedRowItem<T>[] {
  const items: FeedRowItem<T>[] = [];
  let open: T[] = [];
  const flush = () => {
    const first = open[0];
    if (first && open.length > 1) {
      items.push({
        label: dateFallbackRunLabel(open, language, sourceName(first), kindOf),
        run: open,
      });
    } else {
      items.push(...open.map((entry) => ({ entry })));
    }
    open = [];
  };
  for (const entry of entries) {
    const previous = open[0];
    const fallback = resolveRecordTitle(entry, { language: DEFAULT_LANGUAGE }).fromKind;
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
 * The source name assembled from the connection, shared by individual and grouped rows.
 */
export function exploreSourceName(entry: Partial<Pick<ExplorerFeedEntry, "connectionDisplayName" | "sourceName">>): string {
  const connection = entry.connectionDisplayName?.trim();
  return connection && connection !== NO_NAME_FALLBACK ? connection : entry.sourceName?.trim() || "Data source";
}

type RecordSecondEntry = Pick<ExplorerFeedEntry, "stream" | "preview" | "recordLabel" | "connectionDisplayName"> & Partial<Pick<ExplorerFeedEntry, "sourceName">> & { snippet?: string | undefined };
type RecordSecondOptions = { account?: string | undefined; hideKind?: boolean };

/**
 * A row's one second line, the same on every surface (Home, Explore, a type's page, search,
 * approval and answer rows). Who a record is from — the declared `actor`, carried as
 * `preview.author` — comes first, then the kind (unless the page or the title already says it),
 * then the source/account the caller passes. With no declared actor, the record's own second
 * fact stands where it did; nothing when there is none.
 */
export function exploreRecordSecond(entry: RecordSecondEntry, options: RecordSecondOptions = {}): string | undefined {
  const { context, preview } = exploreRecordSecondParts(entry, options);
  return [context, preview].filter(Boolean).join(" · ") || undefined;
}

/** Keep sender and source labels apart from the preview so record rows can wrap them independently. */
export function exploreRecordSecondParts(entry: RecordSecondEntry, options: RecordSecondOptions) {
  const kind = entry.recordLabel ?? exploreKindLabel(entry.stream);
  const secondary = entry.preview?.body?.replace(/\s+/g, " ").trim() || (!entry.preview ? entry.snippet?.replace(/\s+/g, " ").trim() : undefined);
  // Only whether the record has a name of its own matters here; the date a nameless one is "from" is not used.
  const named = namedRecordTitle(entry.preview);
  const fromKind = named === undefined;
  const title = named?.title ?? "";
  const own = secondary && secondary !== title ? secondary : undefined;
  const joined = (parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ") || undefined;
  // Who it is from first ("Cedar Workshop · Messages · Gmail"), unless the title already
  // names them ("From Cedar Workshop"). The body snippet does not displace the sender.
  const declared = entry.preview?.declaredAuthor;
  const rawActor = entry.preview?.author?.replace(/\s+/g, " ").trim();
  const source = entry.sourceName ?? (entry.connectionDisplayName ?? options.account)?.split(" · ", 1)[0] ?? "Data source";
  // A record can name its sender with a short number or a whole email address.
  // Other legacy values must pass the reader's sender-name check.
  const legacyActor = declared === undefined && !isMessageRoleWord(rawActor) ? rawActor : undefined;
  const legacyName = legacyActor && (
    (EMAIL_RE.test(legacyActor) && !/[<>]/u.test(legacyActor)) ||
    (legacyActor.length < HEX_MIN_CHARS && /^\p{Nd}+$/u.test(legacyActor))
      ? legacyActor
      : undeclaredActorPresentation(legacyActor).name
  );
  const actor = declared ? readingAuthorLabel(declared, source) : legacyName;
  if (actor && actor !== title && !named?.fromActor) {
    const account = options.account === actor ? undefined
      : declared?.who === "service" && options.account?.startsWith(`${actor} · `)
        ? options.account.slice(actor.length + 3) : options.account;
    return { context: joined([actor, options.hideKind || fromKind ? undefined : kind, account]) };
  }
  // A title built from the kind already says it; a title from the record's own text leaves the kind for here.
  if (options.hideKind || fromKind || own) return { context: options.account, preview: own };
  return { context: joined([kind, options.account]) };
}
