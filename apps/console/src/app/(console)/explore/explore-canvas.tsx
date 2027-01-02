// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * ExploreCanvas — the Ink Carbon "Recordroom · Explore" reading room.
 *
 * The deepest console view: one record viewer for the whole product, with
 * owner-grade query power (typed operators + a machine-parity query line),
 * instance-true facets, day-grouped feed, and a record inspector that always
 * shows the full owner view plus what stays withheld and what's connected.
 *
 * ── DATA SEAM (real, not mocked) ──────────────────────────────────
 * This component consumes the SAME `RecordsExplorerData` the live page already
 * assembles via `assembleExplorerData(...)` (see page.tsx). It renders that
 * shape; it never calls a data source itself. URL state (`q`, `connection`,
 * `stream`, `since`, `until`, `peek`, `order`, `cursor`,
 * `anchor`) is the source of truth — every server-backed interaction navigates
 * with a local `buildHref`, so the SSR re-fetch stays authoritative. Client-only
 * operators filter the already-loaded feed in the browser.
 *
 * ── HONESTY ENGINE (the set-descriptor) ───────────────────────────
 * Every claim the feed makes about its own completeness is CONSTRAINED by
 * `data.descriptor` (the typed set-descriptor). The presentation layer reads the
 * descriptor; it never invents a completeness claim the descriptor does not
 * permit. The count line uses the exact total only for the current scope
 * (`scopeCount`); the search header label comes straight
 * from `feedHeaderLabel(descriptor)`.
 *
 * ── SERVER-DECLARED SIGNALS (no client-side reinvention) ──────────
 *   - Blobs / images: every feed entry and peek field carries a server-declared
 *     `blobAffordance` (built by operator-ui `buildBlobAffordance`). The feed
 *     badge and the inspector blob render from THAT signal only — never a URL
 *     regex.
 *   - Relationships: resolved server-side and passed in as `peekRelationships`.
 *   - field:value etc.: a `field:value` over a declared exact-filterable field
 *     is a real server `filter[]` param; only server-inexpressible operators
 *     stay client-side, and the compiled line marks those honestly.
 */
"use client";

import { personMonth } from "@pdpp/display/date-words";
import { countWords } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE, zoneName } from "../history/day-cut.ts";
import { usePersonDate } from "../history/person-date-context.tsx";
import { ExploreBurstHeading } from "./explore-burst-heading.tsx";
import { useViewerTimeZone } from "./use-viewer-time-zone.ts";
import type { ViewerTimeZone } from "./record-calendar-day.ts";
import { Button } from "../components/button.tsx";
import { ChosenFilter } from "../components/chosen-filter.tsx";
import { FilterPill } from "../components/filter-pill.tsx";
import { RecordRow, RecordRunRow, recordRunMemberIds } from "../components/record-row.tsx";
import { RecordRunOpenScope } from "../components/record-run-disclosure.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { newRecordsBadge } from "../components/views/home-copy.ts";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import {
  IcDialog,
  IcDialogBackdrop,
  IcDialogClose,
  IcDialogPopup,
  IcDialogPortal,
  IcDialogTrigger,
  IcInput,
  type ConnectorIconLike,
} from "@pdpp/brand-react";
import {
  type ExplorerConnectionFacet,
  type ExplorerFeedEntry,
  type ExplorerStreamDoor,
  type ExplorerStreamSeeAllLink,
  type ExplorerWarning,
  explorerPeekParam,
  type RecordsExplorerData,
} from "@pdpp/operator-ui/components/views/records-explorer-view";
import { descriptorHasMore, descriptorNextCursor, legalSortOptions } from "@pdpp/operator-ui/explore/set-descriptor";
import Link, { useLinkStatus } from "next/link";
import { useRouter } from "next/navigation";
import {
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  Suspense,
  use,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import { RecordInspector } from "../components/record-inspector.tsx";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { loadExploreBuckets, searchBackStep } from "./actions.ts";
import { type SearchBackState, useSearchBack } from "./use-search-back.ts";
import { ChartLoadNotice, useChartLoadState } from "./use-chart-load-state.tsx";
import {
  activeRangeKey,
  buildCompleteStreamHref,
  buildRecordDetailHref,
  exactRecordMatchHref,
  type ExploreRange,
  resolveRowKeyAction,
  sinceForRange,
  toggleIdSelection,
} from "./explore-control-state.ts";
import {
  ANY_TIME_LABEL,
  customRangeInputs,
  dateChipLabel,
  dateNavFromLift,
  resolveCustomRange,
} from "./explore-date.ts";
import {
  computeSourceGroupedStreamFacets,
  type SourceStreamGroup,
} from "./explore-facet-groups.ts";
import {
  type BurstGroup,
  type DayGroupWithBursts,
  dayItems,
  groupFeedDaysNoBursts,
  groupFeedWithBursts,
} from "./explore-feed-grouping.ts";
import {
  chipTokens,
  hasClientSideTokens,
  liftDateTokens,
  liftFacetTokens,
  type ParsedQuery,
  parseQuery,
  type QueryFacetLift,
  removeToken,
} from "./explore-grammar.ts";
import {
  buildCurrentViewHref,
  buildHref,
  buildNavigateHref,
  type NavigateOpts,
  type SortOrder,
  withOrderSuffix,
} from "./explore-navigation.ts";
import type { PeekRelationships } from "./explore-peek-relationships.ts";
import {
  feedAriaBusy,
  isLoadMorePending,
  loadMoreDisabled,
  loadMoreLabel,
  loadMoreRestingLabel,
  type PendingKind,
} from "./explore-pending.ts";
import {
  appendOperatorToken,
  buildTypeaheadSuggestions,
  detectRecordIdJump,
  type QuerySuggestion,
  trailingFragment,
} from "./explore-query-input.ts";
import {
  activeSavedView,
  addSavedView,
  canSaveCurrentView,
  isAllView,
  parseSavedViews,
  rememberedSavedViewHref,
  removeSavedView,
  savedViewsStorageKey,
  type SavedView,
} from "./explore-saved-views.ts";
import { useOwnerPreferencesScope } from "../components/owner-account-context.ts";
import { OverTimeChart } from "./over-time-chart.tsx";
import {
  exploreSourceName,
  exploreCountLine,
  exploreDataSourceRows,
  exploreKindFacetCount,
  exploreKindLabel,
  EXPLORE_EMPTY_MESSAGE,
  EXPLORE_FAILED_MESSAGE,
  dateFallbackRunLabel,
  exploreResultsLine,
  exploreScopeWords,
  groupDateFallbackRuns,
  isMixedFeedRow,
  oneChosenSourceShown,
  kindLabeler,
  type KindLabeler,
} from "./explore-presentation.ts";
import { useExploreNow } from "./explore-clock.tsx";
import { recordTimeValue } from "./record-calendar-day.ts";
import { NO_DATA_SOURCES_YET } from "../components/source-empty-words.ts";
import { randomId } from "../lib/random-id.ts";
import "./explore-page.css";

const PHONE_FILTERS_QUERY = "(max-width: 860px)";

function subscribeToFilterViewport(onChange: () => void) {
  const media = window.matchMedia(PHONE_FILTERS_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function usesPhoneFilters() {
  return window.matchMedia(PHONE_FILTERS_QUERY).matches;
}

const EXPLORE_PATH_RE = /\/explore\/?$/;
/** Split a query string on whitespace (used by zero-results token removal). */
const QUERY_WHITESPACE_RE = /\s+/;
/**
 * F5: how many already-loaded Upcoming day-groups the expanded section paints
 * before the in-place "Show N more loaded days" toggle. Bounds the 188-budget-month
 * (772-row) wall to a previewed, grouped list without hiding any record — every
 * loaded group is one click away, every unloaded record is reachable via the
 * server load-more beneath it (count==reachability).
 */
const UPCOMING_PREVIEW_DAYS = 10;
/** Strips the trailing whitespace-delimited fragment (keeps the leading separator). */
const TRAILING_FRAGMENT_RE = /(^|\s)\S*$/;

/**
 * Resolve typed `con:` fragments to concrete connection IDs against the known
 * facets (match on id, connectorId, or displayName — case-insensitive substring),
 * so the TYPED operator selects the SAME connection the chip would. Fragments that
 * match no connection are dropped (an honest no-op, never a phantom filter).
 */
function resolveConnectionFragments(
  fragments: readonly string[],
  connections: readonly ExplorerConnectionFacet[]
): string[] {
  const ids = new Set<string>();
  for (const frag of fragments) {
    const f = frag.toLowerCase();
    for (const c of connections) {
      if (
        c.connectionId.toLowerCase() === f ||
        c.connectorId.toLowerCase().includes(f) ||
        c.displayName.toLowerCase().includes(f)
      ) {
        ids.add(c.connectionId);
      }
    }
  }
  return [...ids];
}

/** Union two id lists, preserving order and dropping duplicates. */
function unionIds(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

// `dateNavFromLift` (the typed `after:`/`before:` → canonical (since, until) delta)
// now lives in the pure `explore-date.ts` module beside `resolveCustomRange`, so the
// canonical-date normalization is one importable, unit-tested place — shared by the
// in-app commit path and the URL/SSR/reload normalizer (see `explore-date.test.ts`).

/**
 * The canonical `(since, until)` nav delta for a date-control write. A PRESET
 * ("today"/"7d"/"30d"/"all") is a sliding/open window — `since` from the relative
 * range, `until` cleared. A CUSTOM `{since, until}` is a fixed/anchored window written
 * VERBATIM (already resolved at the edge by `resolveCustomRange`) — it must NOT
 * hard-clear `until`, or the custom range could never be set (the old defect). Pure +
 * module-scope so the one date writer is testable and the component body stays small.
 */
function rangeNav(
  range: ExploreRange | { since: string; until: string },
  timeZone: string
): { since: string; until: string } {
  return typeof range === "string" ? { since: sinceForRange(range, Date.now(), timeZone), until: "" } : range;
}

/** The URL-state a date-operator normalization needs to rebuild the canonical href. */
interface DateNormalizeState {
  excludeConnectionIds: readonly string[];
  excludeStreams: readonly string[];
  newestFirst: boolean;
  order: SortOrder;
  peek?: string;
  query: string;
  selectedConnectionIds: readonly string[];
  selectedStreams: readonly string[];
  since: string;
  /** The viewer's zone: a typed date is a day on its calendar. */
  timeZone: string;
  until: string;
}

/**
 * The canonical href for a URL/SSR/reload load whose `query` still carries a typed date
 * operator (`before:`/`after:`), or `null` when there is none to lift. This is the pure
 * core of the mount-time normalizer: it lifts the date operators OUT of `query` and INTO
 * the canonical `(since, until)` window (via the SAME `dateNavFromLift` the commit path
 * uses), carrying the untyped endpoint forward (last-write-wins). Cursors/anchor are
 * dropped — a normalized window is a fresh feed-defining state — while peek/order/scope
 * survive. Pure + module-scope so the effect body stays a guard + `router.replace`, and
 * the normalization is unit-testable without rendering the canvas (`explore-date.test.ts`
 * covers `dateNavFromLift`; the href assembly is `buildHref`, already tested).
 */
function dateNormalizedHref(explorePath: string, state: DateNormalizeState): string | null {
  const dateLift = liftDateTokens(state.query);
  if (dateLift.after === null && dateLift.before === null) {
    return null;
  }
  const dateNav = dateNavFromLift(dateLift.after, dateLift.before, state.timeZone);
  return withOrderSuffix(
    buildHref(explorePath, {
      connectionIds: state.selectedConnectionIds,
      excludeConnectionIds: state.excludeConnectionIds,
      excludeStreams: state.excludeStreams,
      // Preserve a peeked record from a shared `?q=after:X&peek=Y` link.
      peek: state.peek,
      newestFirst: state.newestFirst,
      query: dateLift.rest,
      // Only the endpoint the URL actually typed overrides the canonical window; the
      // other side is carried forward from the existing window (never stacks/clears).
      since: dateNav.since ?? state.since,
      streams: state.selectedStreams,
      until: dateNav.until ?? state.until,
    }),
    state.order
  );
}

interface FacetSelection {
  connectionIds: string[];
  excludeConnectionIds: string[];
  excludeStreams: string[];
  streams: string[];
}

/** True when a facet lift produced no con/stream tokens (free text / date only). */
function liftHasNoFacets(lift: QueryFacetLift): boolean {
  return (
    lift.includeConnections.length === 0 &&
    lift.excludeConnections.length === 0 &&
    lift.includeStreams.length === 0 &&
    lift.excludeStreams.length === 0
  );
}

/**
 * Compose the next facet selection from the current selection + the lifted facet
 * tokens. Include wins over exclude for the same id/stream (coherent state, matches
 * the toggles). Pure + module-scope so `commitQuery` stays small (and the union/
 * include-wins rule is one tested place).
 */
function composeFacetSelection(
  cur: FacetSelection,
  lift: QueryFacetLift,
  connections: readonly ExplorerConnectionFacet[]
): FacetSelection {
  const liftedInclude = resolveConnectionFragments(lift.includeConnections, connections);
  const liftedExclude = resolveConnectionFragments(lift.excludeConnections, connections);
  const nextInclude = unionIds(cur.connectionIds, liftedInclude);
  const nextStreams = unionIds(cur.streams, lift.includeStreams);
  return {
    connectionIds: nextInclude,
    excludeConnectionIds: unionIds(cur.excludeConnectionIds, liftedExclude).filter((id) => !nextInclude.includes(id)),
    excludeStreams: unionIds(cur.excludeStreams, lift.excludeStreams).filter((s) => !nextStreams.includes(s)),
    streams: nextStreams,
  };
}

/** The operator token a non-facet suggestion appends (facet kinds route via toggle). */
function suggestionToken(kind: Exclude<QuerySuggestion["kind"], "source" | "stream" | "search">): string {
  if (kind === "has-image") {
    return "has:image";
  }
  if (kind === "has-link") {
    return "has:link";
  }
  return "before:";
}

/**
 * De-duplicate warnings by (code, message) so the warning list never renders
 * two elements with the same React key. The assembler already merges fan-in
 * failures into a single summary; this is the last-line guard for any per-stream
 * warning (e.g. `search_meta_warning`, `search_page_limited`) that could repeat.
 */
function dedupeWarnings(warnings: readonly ExplorerWarning[]): ExplorerWarning[] {
  const seen = new Set<string>();
  const out: ExplorerWarning[] = [];
  for (const w of warnings) {
    const sig = `${w.code}:${w.message}`;
    if (!seen.has(sig)) {
      seen.add(sig);
      out.push(w);
    }
  }
  return out;
}

interface ExploreCanvasProps {
  data: RecordsExplorerData;
  demoState?: "results" | "empty" | "failed" | "many-sources" | "untitled";
  /** Demo only: open the date filter or the data sources sheet on first paint, so a picture can show it. */
  demoOpen?: "date" | "data-sources";
  connectorIcons?: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  /**
   * The Explore route base path (e.g. "/explore"). A plain string —
   * NOT the function-bearing `Routes` object — because this is a Client
   * Component and RSC cannot serialize the route helper methods across the
   * server→client boundary. The page passes `dashboardRoutes.section.explore`.
   */
  explorePath: string;
  rememberedViewScope?: string;
  /** How many records the one chosen kind of the one chosen source holds, when the page could read it. */
  /** The chosen kind's record total, read apart from the feed; it may arrive late or be null. */
  kindTotal?: Promise<number | null> | null;
  /** Minutes east of UTC: the viewer's day cut, the same value Home reads from the day cookie. */
  dayOffset?: number;
  /** The zone the server cut days in (the declared zone, else the offset): the first paint uses it, so nothing flashes. */
  dayZone?: ViewerTimeZone;
  /** Display sort order (newest|oldest) read from the URL by the page. */
  order?: SortOrder;
  /**
   * Relationship links for the inspected record, resolved server-side from
   * declared `expand_capabilities` + connector manifests via the proven
   * `records/lib/relationships.ts` helpers. Plain serializable data; `null` when
   * no record is open or no readable metadata was available.
   */
  peekRelationships?: PeekRelationships | null;
  /**
   * The route-map-owned records base path (e.g. "/sources" in the live
   * console). Kept separate from `explorePath` because the console promotes
   * Explore out of the legacy Records subtree, while embeddable dashboard
   * callers retain their own route map.
   */
  recordsBasePath: string;
}

/**
 * Calm placeholder shown in the over-time chart's slot while the DEFERRED bucket
 * band loads post-mount. Decorative (aria-hidden) — the feed below is already
 * rendered and interactive, so there is nothing to announce; it only reserves the
 * chart's height so the feed never jumps when the real band arrives (no layout
 * shift). Mirrors `.rr-x-chart` box model (head row + band) and reuses the EXISTING
 * load-more skeleton tokens (`rr-x-skel-bar` + the brand `fade-in`/shimmer
 * keyframes, already reduced-motion-gated in components.css) — no hardcoded styles,
 * no new keyframe. Only shown when `data.bucketRequest` is non-null (so search /
 * relevance_bounded / no-targets render nothing at all, same as the real chart).
 */
function ChartSkeleton() {
  return (
    <div aria-hidden className="rr-x-chart rr-x-chart-skeleton">
      <div className="rr-x-chart__head">
        <span className="rr-x-skel-bar rr-x-skel-bar--title" />
        <span className="rr-x-skel-bar rr-x-skel-bar--attr" />
      </div>
      <div className="rr-x-chart-skeleton__band">
        <span className="rr-x-skel-bar rr-x-chart-skeleton__bar" />
      </div>
    </div>
  );
}

// buildRecordDetailHref now lives in ./explore-control-state.ts (pure + unit-tested)
// alongside buildCompleteStreamHref, sharing one routeId resolver. See its doc for
// why the detail href is built from path segments, not appended to the stream href.

/**
 * Build the complete stream-records route backing a feed entry. Uses concrete
 * connection identity when present so multi-account connector streams stay
 * distinct; falls back to connectorId only for search rows that do not carry a
 * connection binding yet. THE single complete-stream helper — feed rows, the
 * header link, the inspector escape ramp, and the per-source see-all door all
 * route through it.
 */
function buildStreamRecordsHref(
  recordsBasePath: string,
  entry: { connectorId: string; connectionId: string | null; stream: string },
  exactFilters: readonly { key: string; value: string }[] = [],
  order: "newest" | "oldest" = "newest"
): string {
  return buildCompleteStreamHref(recordsBasePath, entry, { exactFilters, order });
}

function hasUnsupportedFullStreamState(
  clientSide: boolean,
  textTerms: readonly string[],
  since: string,
  until: string
): boolean {
  return clientSide || textTerms.length > 0 || Boolean(since || until);
}

// ─── Client-side feed predicate ───────────────────────────────────
//
// Applies ONLY the operators the server cannot express. A `field:value` over a
// declared exact-filterable field is a server `filter[]` param (the server
// already narrowed the feed), so it is NOT re-applied here; only undeclared
// fields fall back to this honest in-window text match.

// `has:link` is genuinely server-inexpressible (no declared "link" capability),
// so it remains an honest client-side text match over the preview — clearly a
// last-resort fallback, never used for image/blob detection.
const URL_LINK_RE = /^https?:\/\//i;

function entryHaystack(entry: ExplorerFeedEntry): string {
  const p = entry.preview;
  // Honest declared content only: the stream id, the declared-role preview slots, the
  // generic key/value fields, and (for a search hit) the matched snippet. NEVER the old
  // field-name-guessing timeline summary, which is gone.
  const parts = [
    entry.stream,
    entry.snippet,
    p?.title,
    p?.body,
    p?.author,
    p?.amount,
    ...(p?.fields ?? []).flatMap((f) => [f.label, f.value]),
  ];
  return parts
    .filter((x): x is string => typeof x === "string")
    .join(" ")
    .toLowerCase();
}

function entryHasImage(entry: ExplorerFeedEntry): boolean {
  // Declared signal ONLY: the stream declared a `blob`-typed field and the RS
  // decorated it with a usable `fetch_url`. No URL regex, no payload guessing.
  return entry.blobAffordance?.state === "available";
}

function entryHasLink(entry: ExplorerFeedEntry): boolean {
  const candidates = [entry.preview?.body, entry.preview?.title, entry.snippet];
  return candidates.some((c) => typeof c === "string" && URL_LINK_RE.test(c));
}

function passesClientFilter(
  entry: ExplorerFeedEntry,
  parsed: ParsedQuery,
  serverFilterableFields: ReadonlySet<string>
): boolean {
  if (parsed.role) {
    const author = (entry.preview?.actorFilterValue ?? entry.preview?.author)?.toLowerCase() ?? "";
    if (!author.includes(parsed.role)) {
      return false;
    }
  }
  if (parsed.hasImage && !entryHasImage(entry)) {
    return false;
  }
  if (parsed.hasLink && !entryHasLink(entry)) {
    return false;
  }
  // `is:folded` has no real analog (the feed is never folded), so it matches
  // nothing rather than pretending — an honest empty result for an honest token.
  if (parsed.folded) {
    return false;
  }
  // Only undeclared fields are post-filtered here. Declared exact-filterable
  // fields were applied by the server, so re-filtering them client-side would
  // be redundant (and could wrongly drop rows on a fuzzy text mismatch).
  const clientFields = parsed.fields.filter((f) => !serverFilterableFields.has(f.key.toLowerCase()));
  if (clientFields.length > 0) {
    const hay = entryHaystack(entry);
    if (!clientFields.every((f) => hay.includes(f.key.toLowerCase()) || hay.includes(f.value))) {
      return false;
    }
  }
  return true;
}

// ─── Pure derivations (kept out of the component to bound complexity) ──
//
// Source-grouped stream facets (parent source → its streams, with honest
// per-source loaded counts) live in ./explore-facet-groups.ts — a pure module
// node --test exercises directly for the count-honesty/no-misattribution
// guarantees (W4 / RL2 / RL3).

function canShowTimeSort(data: RecordsExplorerData): boolean {
  return data.supportsTimelineDirection && legalSortOptions(data.descriptor).axis === "time";
}

interface FilterChip {
  /** Whether this chip can be toggled between is/is-not. Only connection/stream facets support it. */
  canNegate: boolean;
  clear: () => void;
  id: string;
  /** Full display label (kept for fallback / "clear all" label). */
  label: string;
  /** Toggle negation on this chip (is ↔ is not). */
  negate: () => void;
  /** Whether the current chip is already in negated (exclude) state. */
  negated: boolean;
  /** "is" or "is not" */
  operator: "is" | "is not";
  /** Which "property" the chip filters (e.g. "source", "stream", "date", or a free-text token label). */
  property: string;
  /** The value being filtered (display form). */
  value: string;
}

/**
 * Build the active-filter chip list from selection + parsed query state. Pure so
 * the component body stays small; the chip `clear` handlers close over the
 * toggle/navigate callbacks the caller passes in.
 */
function buildFilterChips(args: {
  selectedConnectionIds: readonly string[];
  selectedStreams: readonly string[];
  excludeConnectionIds: readonly string[];
  excludeStreams: readonly string[];
  connections: readonly ExplorerConnectionFacet[];
  tokens: ReadonlyArray<{ label: string; raw: string }>;
  query: string;
  toggleConnection: (id: string) => void;
  toggleStream: (s: string) => void;
  toggleExcludeConnection: (id: string) => void;
  toggleExcludeStream: (s: string) => void;
  navigate: (opts: NavigateOpts) => void;
}): FilterChip[] {
  const out: FilterChip[] = [];
  const kindOf = kindLabeler(args.connections.filter((c) => !args.selectedConnectionIds.length || args.selectedConnectionIds.includes(c.connectionId)));
  for (const id of args.selectedConnectionIds) {
    const name = args.connections.find((c) => c.connectionId === id)?.displayName ?? id;
    out.push({
      canNegate: true,
      clear: () => args.toggleConnection(id),
      id: `con:${id}`,
      label: name,
      negate: () => {
        // Toggle include → exclude: remove from include, add to exclude
        args.toggleConnection(id);
        args.toggleExcludeConnection(id);
      },
      negated: false,
      operator: "is",
      property: "data source",
      value: name,
    });
  }
  // EXCLUDE chips render the facet/operator exclusion as a visible chip in the SAME
  // active-query row, so the facet "is not", the `-con:` operator, and the chip all
  // round-trip to one canonical query (item #9/#10).
  for (const id of args.excludeConnectionIds) {
    const name = args.connections.find((c) => c.connectionId === id)?.displayName ?? id;
    out.push({
      canNegate: true,
      clear: () => args.toggleExcludeConnection(id),
      id: `xcon:${id}`,
      label: `not ${name}`,
      negate: () => {
        // Toggle exclude → include: remove from exclude, add to include
        args.toggleExcludeConnection(id);
        args.toggleConnection(id);
      },
      negated: true,
      operator: "is not",
      property: "data source",
      value: name,
    });
  }
  for (const s of args.selectedStreams) {
    out.push({
      canNegate: true,
      clear: () => args.toggleStream(s),
      id: `stream:${s}`,
      label: kindOf(s),
      negate: () => {
        args.toggleStream(s);
        args.toggleExcludeStream(s);
      },
      negated: false,
      operator: "is",
      property: "kind",
      value: kindOf(s),
    });
  }
  for (const s of args.excludeStreams) {
    out.push({
      canNegate: true,
      clear: () => args.toggleExcludeStream(s),
      id: `xstream:${s}`,
      label: kindOf(s),
      negate: () => {
        args.toggleExcludeStream(s);
        args.toggleStream(s);
      },
      negated: true,
      operator: "is not",
      property: "kind",
      value: kindOf(s),
    });
  }
  // NB: the active DATE window is NOT pushed here. It is rendered ONCE, by the
  // dedicated Date chip in the command bar (the canonical single representation).
  // The old `rangeLabel`-into-the-chip-strip push produced a SECOND date render
  // beside the highlighted shortcut — a Part-0 double-representation defect — and
  // is intentionally removed (date-controls cell).
  args.tokens.forEach((tk, i) => {
    // Derive the REAL property/operator/value from the token's canonical raw form so the
    // 3-zone chip reads "stream | is | messages", not "filter | is | stream: messages".
    // raw shapes: "stream:messages", "-con:abc", "has:link", "before:2026-01-01", or a
    // bare word (free-text search). A leading "-" is the exclude operator. A bare word
    // (no colon) is a free-text search term → property "search".
    const { raw } = tk;
    const negated = raw.startsWith("-");
    const body = negated ? raw.slice(1) : raw;
    const colon = body.indexOf(":");
    const rawProperty = colon > 0 ? body.slice(0, colon) : "search";
    let property = rawProperty;
    if (rawProperty === "stream") {
      property = "kind";
    } else if (rawProperty === "con") {
      property = "data source";
    }
    const value = colon > 0 ? body.slice(colon + 1) : body;
    out.push({
      canNegate: false,
      clear: () => args.navigate({ query: removeToken(args.query, tk.raw) }),
      id: `tok:${i}`,
      label: tk.label,
      negate: () => {
        // token chips do not support negation toggling (use -operator: in the query)
      },
      negated,
      operator: negated ? "is not" : "is",
      property,
      value,
    });
  });
  return out;
}

function withPresentRef<T>(value: T | null, effect: (value: T) => void): void {
  if (value !== null) {
    effect(value);
  }
}

function CopyViewLinkButton({ href }: { href: string }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      withPresentRef(timerRef.current, clearTimeout);
    },
    []
  );

  const resetSoon = useCallback(() => {
    withPresentRef(timerRef.current, clearTimeout);
    timerRef.current = setTimeout(() => setCopyState("idle"), 1200);
  }, []);

  const copy = useCallback(async () => {
    const absolute = new URL(href, window.location.origin).toString();
    if (!navigator.clipboard?.writeText) {
      setCopyState("failed");
      resetSoon();
      return;
    }
    try {
      await navigator.clipboard.writeText(absolute);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    resetSoon();
  }, [href, resetSoon]);
  const copyLabel = copyState === "copied" ? "copied" : "copy view link";

  return (
    <button className="rr-link rr-x-copyview" onClick={copy} type="button">
      {copyState === "failed" ? "copy failed" : copyLabel}
    </button>
  );
}

// ─── Unified query input (ONE box: text + chips + id-jump) ─────────
//
// design.md §4 / wireframe A: ONE input (Gmail's exemplar) — free text + filter
// chips + an inline "Jump to record" affordance. There is NO second record-id box;
// a pasted/typed exact id is DETECTED and offered as a command-palette-style jump
// suggestion (resolves feedback #4). A typeahead menu offers recognition chips
// (source / stream / has:image / date), each EQUIVALENT to the operator behind it
// (#5). Enter submits (#1); ↑/↓ move the menu cursor; Enter on a highlighted
// suggestion picks it; Escape closes the menu. Operators remain the power path.

interface QueryInputProps {
  /** Per-connection loaded counts (honest: from streamGroups, never fabricated). */
  connectionCounts: ReadonlyMap<string, number>;
  connections: readonly ExplorerConnectionFacet[];
  draft: string;
  /** Where "Jump to record" goes; non-null only when exactly one result is that exact record. */
  exactMatchHref: string | null;
  onCommitQuery: () => void;
  onDraftChange: (value: string) => void;
  onSearchRecordId: (recordId: string) => void;
  onToggleConnection: (id: string) => void;
  onToggleStream: (s: string) => void;
  /** The record-id "jump" feedback line from a prior id search (kept for honesty). */
  recordIdJumpFeedback: string | null;
  recordsBasePath: string;
  /** Concrete connection when exactly one is selected (lets a jump open the record directly). */
  scopedConnection: ExplorerConnectionFacet | null;
  selectedConnectionIds: readonly string[];
  selectedStream: string | null;
  selectedStreams: readonly string[];
  /** Per-stream loaded counts accumulated across all connections. */
  streamCounts: ReadonlyMap<string, number>;
  streamSuggestions: readonly string[];
}

// No suggestion is highlighted. The typeahead opens with NOTHING auto-selected so
// that Enter on free text runs the literal search instead of silently applying the
// first name-matching facet (the Enter-hijack, re-walk F3). A suggestion becomes
// highlighted ONLY when the owner explicitly arrows into the menu. Canonical combobox
// behavior (WAI-ARIA: aria-activedescendant is unset until the user navigates).
const NO_HIGHLIGHT = -1;

function QueryInput(props: QueryInputProps) {
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const [cursor, setCursor] = useState(NO_HIGHLIGHT);

  const parsedDraft = useMemo(() => parseQuery(props.draft), [props.draft]);
  // Detect a pasted/typed exact record id for the inline jump affordance.
  const jumpId = useMemo(() => detectRecordIdJump(props.draft), [props.draft]);

  const suggestions = useMemo<QuerySuggestion[]>(
    () =>
      buildTypeaheadSuggestions({
        connectionCounts: props.connectionCounts,
        connections: props.connections.map((c) => ({ connectionId: c.connectionId, displayName: c.displayName })),
        fragment: trailingFragment(props.draft),
        hasImageActive: parsedDraft.hasImage,
        hasLinkActive: parsedDraft.hasLink,
        kindLabel: (stream) => kindLabeler(props.connections)(stream),
        selectedConnectionIds: new Set(props.selectedConnectionIds),
        selectedStreams: new Set(props.selectedStreams),
        streamCounts: props.streamCounts,
        streams: props.streamSuggestions,
      }),
    [
      props.draft,
      props.connections,
      props.connectionCounts,
      props.streamSuggestions,
      props.streamCounts,
      props.selectedConnectionIds,
      props.selectedStreams,
      parsedDraft.hasImage,
      parsedDraft.hasLink,
    ]
  );

  const jump = useCallback(() => {
    if (!jumpId) {
      return;
    }
    if (props.exactMatchHref) {
      router.push(props.exactMatchHref);
      return;
    }
    // When scoped to exactly one connection+stream, open the record directly;
    // otherwise fall back to the id search over the visible set (kept logic).
    if (props.scopedConnection && props.selectedStream) {
      router.push(
        buildRecordDetailHref(props.recordsBasePath, {
          connectionId: props.scopedConnection.connectionId,
          connectorId: props.scopedConnection.connectorId,
          recordId: jumpId,
          stream: props.selectedStream,
        })
      );
      return;
    }
    props.onSearchRecordId(jumpId);
  }, [jumpId, props, router]);

  // Selecting a suggestion produces the SAME query as typing its operator: source/
  // stream route through the facet toggle (the canonical include state); has:image /
  // has:link / date append the operator token verbatim. The "search" kind commits
  // the fragment as a literal search immediately. Either way chip == operator.
  const pickSuggestion = useCallback(
    (s: QuerySuggestion) => {
      setMenuOpen(false);
      if (s.kind === "source" && s.value) {
        props.onToggleConnection(s.value);
        // Strip the trailing fragment the owner was typing so the box doesn't keep
        // a half-typed source name after the facet captured the intent.
        props.onDraftChange(props.draft.replace(TRAILING_FRAGMENT_RE, "$1").trimEnd());
        return;
      }
      if (s.kind === "stream" && s.value) {
        props.onToggleStream(s.value);
        props.onDraftChange(props.draft.replace(TRAILING_FRAGMENT_RE, "$1").trimEnd());
        return;
      }
      if (s.kind === "search") {
        // The SEARCH-fallback commits the current fragment as a literal text search.
        // The operator field holds the raw fragment (set in buildTypeaheadSuggestions).
        props.onDraftChange(s.operator);
        props.onCommitQuery();
        return;
      }
      // At this point kind is "has-image" | "has-link" | "date" — all handled by suggestionToken.
      const { kind } = s;
      if (kind === "has-image" || kind === "has-link" || kind === "date") {
        props.onDraftChange(appendOperatorToken(props.draft, suggestionToken(kind)));
      }
    },
    [props]
  );

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        return;
      }
      if (menuOpen && suggestions.length > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        setCursor((c) => {
          // From the no-highlight start, ArrowDown lands on the first option and
          // ArrowUp on the last; thereafter it wraps within the list.
          const len = suggestions.length;
          if (c === NO_HIGHLIGHT) {
            return e.key === "ArrowDown" ? 0 : len - 1;
          }
          const next = e.key === "ArrowDown" ? c + 1 : c - 1;
          return ((next % len) + len) % len;
        });
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        // Enter picks a suggestion ONLY when the owner has explicitly arrowed into
        // one (cursor >= 0). On free text with nothing highlighted, Enter submits the
        // literal query — it no longer silently applies the first name-matching facet
        // (the Enter-hijack, re-walk F3). This is the table-stakes Enter-to-submit (#1).
        const picked = menuOpen && cursor >= 0 && cursor < suggestions.length ? suggestions[cursor] : null;
        if (picked) {
          pickSuggestion(picked);
          return;
        }
        if (jumpId) {
          jump();
          return;
        }
        props.onCommitQuery();
      }
    },
    [menuOpen, suggestions, cursor, pickSuggestion, jumpId, jump, props]
  );

  return (
    <div className="rr-x-queryinput">
      <div className="rr-x-searchrow__input">
        <span aria-hidden className="rr-x-queryinput__icon">
          <Search className="rr-g-icon" data-icon="search" />
        </span>
        <IcInput
          aria-activedescendant={
            menuOpen && cursor >= 0 && cursor < suggestions.length ? `rr-x-typeahead-opt-${cursor}` : undefined
          }
          aria-autocomplete="list"
          aria-controls="rr-x-typeahead-listbox"
          aria-expanded={menuOpen && suggestions.length > 0}
          aria-label="Search your records"
          className="rr-x-search"
          onBlur={() => setMenuOpen(false)}
          onChange={(e: ChangeEvent<HTMLInputElement>) => {
            props.onDraftChange(e.target.value);
            setMenuOpen(true);
            // Typing never auto-highlights a suggestion — Enter stays a literal search
            // until the owner explicitly arrows into the menu (Enter-hijack fix, F3).
            setCursor(NO_HIGHLIGHT);
          }}
          onFocus={() => setMenuOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search your records"
          role="combobox"
          type="text"
          value={props.draft}
        />

      </div>

      {/* Inline "Jump to record" affordance — command-palette style, NOT a 2nd box. */}
      {jumpId && props.exactMatchHref ? (
        <button className="rr-x-queryinput__jump" onClick={jump} onMouseDown={(e) => e.preventDefault()} type="button">
          ↵ Jump to record <span className="rr-x-queryinput__jump-id">{jumpId}</span>
        </button>
      ) : null}

      {/* Typeahead menu — recognition chips, each == its operator. The combobox
          input owns keyboard nav (↑/↓/Enter/Escape) and points aria-activedescendant
          at the highlighted option; mousedown picks before the input blur closes it.
          Options are focus-managed by the combobox (tabIndex -1), the canonical
          combobox-listbox pattern. */}
      {menuOpen && suggestions.length > 0 ? (
        <div aria-label="Filter suggestions" className="rr-x-typeahead" id="rr-x-typeahead-listbox" role="listbox">
          {suggestions.map((s, i) => (
            <div className="rr-x-typeahead__item" key={s.id}>
              {s.sectionLabel ? (
                <span aria-hidden="true" className="rr-x-typeahead__section">
                  {s.sectionLabel}
                </span>
              ) : null}
              <div
                aria-selected={i === cursor}
                className={["rr-x-typeahead__btn", i === cursor ? "is-active" : ""].filter(Boolean).join(" ")}
                id={`rr-x-typeahead-opt-${i}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickSuggestion(s);
                }}
                role="option"
                tabIndex={-1}
              >
                <span className="rr-x-typeahead__label">{s.label}</span>
                {s.count === undefined ? null : (
                  <span className="rr-x-typeahead__count">{s.count.toLocaleString()}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {props.recordIdJumpFeedback ? <span className="rr-x-goto__feedback">{props.recordIdJumpFeedback}</span> : null}
    </div>
  );
}

// ─── Route progress bar (in-page navigation feedback) ─────────────
//
// A thin top progress bar (Vercel/Linear signature) shown while a soft
// same-route `router.push` is in flight inside a `useTransition`. The soft push
// never fires `loading.tsx`, so this is the only "the server is re-rendering"
// signal for filters/sort/range/search/Load-more/peek/"N new".
//
// Motion is design-system only (`rr-x-progress` in components.css):
//   - the indeterminate slide is a keyframe gated behind
//     `@media (prefers-reduced-motion: no-preference)`; reduced-motion users get
//     a static, visible bar (no flashing).
//   - the wrapper fades in via the `fade-in` keyframe and enter duration/easing tokens.
// a11y: a polite live region with an sr-only "Loading" label names the state for
// assistive tech; the moving bar itself is decorative (`aria-hidden`).
function RouteProgress({ active }: { active: boolean }) {
  if (!active) {
    return null;
  }
  return (
    <div aria-live="polite" className="rr-x-progress" role="status">
      <span className="sr-only">Loading…</span>
      <span aria-hidden className="rr-x-progress__bar" />
    </div>
  );
}

// ─── Row Link inline pending (Next canonical `useLinkStatus`) ─────
//
// Rendered as a CHILD of a `<Link>`, `useLinkStatus()` reports the pending state
// of that nearest enclosing Link while its navigation is in flight. The mobile
// record-detail row Links (mobile tap, desktop Open) are real `<Link>` navigations
// (a route change, so loading.tsx CAN fire — but a subtle inline shimmer on the
// tapped row is the canonical, immediate Next affordance). Decorative + token-
// based: a thin shimmer line using the design-system `fade-in` keyframe and the
// state duration/easing tokens, reduced-motion-safe (static, no flash) in CSS. The
// parent Link already carries the accessible label, so this overlay is
// `aria-hidden`.
function LinkPending() {
  const { pending } = useLinkStatus();
  if (!pending) {
    return null;
  }
  return <span aria-hidden className="rr-x-row__pending" />;
}

// ─── Load-more skeleton rows (insertion-point pending feedback) ───
//
// W3 / RL4: when a scrolled-down owner clicks Load-more, the top progress bar is
// off-screen above them (see RouteProgress scope note). The pending feedback must
// live AT the point of attention — the foot of the loaded feed, where the new
// page will append (Geist Skeleton: "async data fills a known layout"; BBC GEL
// Load-more: spinner + live region at the load point).
//
// CONTRACT (RL4, non-destructive):
//   - These rows are rendered as SIBLINGS appended BELOW the already-loaded rows
//     (just above the Load-more button). They NEVER replace, remove, hide, or dim
//     the loaded rows — those stay fully present and interactive while the next
//     page fetches (useTransition keeps the current UI live).
//   - Reserved height (a fixed N of row-shaped placeholders) so the appended page
//     does not push content with a layout jump (prior art finding 7).
//   - The shimmer is decorative → the whole block is `aria-hidden`; a sibling
//     polite live region carries the "Loading more records…" announcement.
//   - Reduced-motion: the shimmer keyframe is gated behind
//     `@media (prefers-reduced-motion: no-preference)` in components.css; the
//     base rule is a static, visible placeholder (no flash).
//   - It does NOT steal focus and contains no focusable elements, so keyboard /
//     screen-reader focus stays on the Load-more button the owner just pressed.
//
// `label` lets the Upcoming projection announce its own ("Loading more upcoming
// records…") while the main feed announces records — the placeholder shape is the
// same row anatomy in both.
// Stable keys for the fixed, never-reordered placeholder rows (no array-index key).
const LOAD_MORE_SKELETON_ROW_KEYS = ["skel-a", "skel-b", "skel-c"] as const;
function LoadMoreSkeleton({ label }: { label: string }) {
  return (
    <>
      <span aria-live="polite" className="sr-only" role="status">
        {label}
      </span>
      <div aria-hidden className="rr-x-loadmore-skeleton">
        {LOAD_MORE_SKELETON_ROW_KEYS.map((key) => (
          <div className="rr-x-skel-row" key={key}>
            <span className="rr-x-skel-bar rr-x-skel-bar--attr" />
            <span className="rr-x-skel-bar rr-x-skel-bar--title" />
            <span className="rr-x-skel-bar rr-x-skel-bar--snippet" />
          </div>
        ))}
      </div>
    </>
  );
}

// What the page is narrowed to, in words, as one chip with the control that undoes it; the exact
// count sits beside it when one is known. Nothing is drawn (no empty band) when there is neither.
/** The kind's record total once it has arrived; nothing while it is on its way or when there is none. */
function KindTotalCount({ total }: { total: Promise<number | null> }) {
  const { language } = usePersonDate();
  const count = use(total);
  return count === null ? null : <>{countWords(count, { one: "record", other: "records" }, language)}</>;
}

export function ExploreScopeLine({
  countLine,
  kindTotal = null,
  onClear,
  scopeWords,
}: {
  countLine: string | null;
  /** Shown beside the chosen words when there is no exact count; it never holds the rows back. */
  kindTotal?: Promise<number | null> | null;
  onClear: () => void;
  scopeWords: string | null;
}) {
  if (scopeWords) {
    const count = countLine ?? (kindTotal ? <Suspense fallback={null}><KindTotalCount total={kindTotal} /></Suspense> : null);
    return <ChosenFilter count={count} onClear={onClear} words={scopeWords} />;
  }
  return countLine ? <p className="rr-g-second">{countLine}</p> : null;
}

function ActiveFilterChips({ chips, onClearAll }: { chips: readonly FilterChip[]; onClearAll: () => void }) {
  if (chips.length === 0) {
    return null;
  }
  return (
    <div className="rr-x-active">
      {chips.map((c) => (
        <span className="rr-x-chip" key={c.id}>
          {/* Property zone */}
          <span className="rr-x-chip__property">{c.property}</span>
          {/* Operator zone — use a <button> when clickable (is/is-not toggle) so it
              is a true interactive element with accessible role, not a static span */}
          {c.canNegate ? (
            <button
              aria-label={`Toggle operator (currently ${c.operator})`}
              className={`rr-x-chip__op${c.negated ? "rr-x-chip__op--negated" : ""}`}
              onClick={c.negate}
              type="button"
            >
              {c.operator}
            </button>
          ) : (
            <span className={`rr-x-chip__op${c.negated ? "rr-x-chip__op--negated" : ""}`}>{c.operator}</span>
          )}
          {/* Value zone */}
          <span className="rr-x-chip__value">{c.value}</span>
          {/* Remove × */}
          <button aria-label={`Remove filter: ${c.label}`} className="rr-x-chip__x" onClick={c.clear} type="button">
            ×
          </button>
        </span>
      ))}
      {chips.length >= 2 && (
        <button className="rr-x-clearall" onClick={onClearAll} type="button">
          clear all
        </button>
      )}
    </div>
  );
}

function WarningList({ warnings }: { warnings: readonly ExplorerWarning[] }) {
  return (
    <>
      {dedupeWarnings(warnings).map((w) => (
        <div className="rr-x-warn" key={`${w.code}:${w.message}`}>
          <span className="rr-x-warn__msg">{w.message}</span>
        </div>
      ))}
    </>
  );
}

// ─── The Date chip — the ONE date control (display + editor) ──────────────────
//
// One quiet chip that is BOTH the active-window display AND the editor (the
// Linear/Grafana chip-as-editor model). Clicking it opens a hybrid popover:
//   - PRESETS apply instantly + close (Today · Last 7 days · Last 30 days · All time).
//   - CUSTOM is From/To date inputs + an explicit Apply (Primer's documented lesson:
//     the owner sets two endpoints, THEN commits — never auto-submit).
// Picking a preset reflects into From/To so the resolved range is always visible.
// There is no second representation anywhere else (the rangeLabel chip is removed).

const DATE_PRESETS: { key: ExploreRange; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "7d", label: "Last 7 days" },
  { key: "30d", label: "Last 30 days" },
  { key: "all", label: "All time" },
];

function DateChip({
  label,
  isActive,
  activeRange,
  customInputs,
  onPreset,
  onApplyCustom,
  onClear,
  timeZone,
  initiallyOpen = false,
}: {
  initiallyOpen?: boolean;
  timeZone: string;
  label: string;
  isActive: boolean;
  activeRange: ExploreRange | "custom";
  customInputs: { from: string; to: string };
  onPreset: (preset: ExploreRange) => void;
  onApplyCustom: (range: { since: string; until: string }) => void;
  onClear: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(initiallyOpen);
  // Local draft of the Custom From/To inputs. Re-synced whenever the canonical
  // window changes (a preset / typed operator / reload reflects in here too).
  const [from, setFrom] = useState(customInputs.from);
  const [to, setTo] = useState(customInputs.to);
  useEffect(() => {
    setFrom(customInputs.from);
    setTo(customInputs.to);
  }, [customInputs.from, customInputs.to]);

  // Close on Escape (cancel — no apply) and on a click outside the popover. The
  // chip button itself reopens, so it is excluded from the outside-click target.
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    const onDown = (e: MouseEvent) => {
      withPresentRef(popoverRef.current, (popover) => {
        if (!popover.contains(e.target as Node)) {
          setOpen(false);
        }
      });
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  const applyCustom = () => {
    onApplyCustom(resolveCustomRange(from, to, timeZone));
    setOpen(false);
  };
  // Apply is a no-op when Custom is empty (both endpoints blank); guard so the
  // default action never clears a window the owner did not mean to touch.
  const customEmpty = !(from || to);
  // A well-formed Custom requires From ≤ To when BOTH are present (To<From is also
  // swapped at the edge by resolveCustomRange, but disable to keep the action honest).
  const customInvalid = Boolean(from && to && to < from);

  return (
    <div className="rr-x-datechip" ref={popoverRef}>
      {/* Trigger + clear are SIBLING buttons (not a button-in-a-button): the chip
          phrase opens/closes the popover; the × is its own real <button> that clears
          back to "Any time". One visual chip, two honest controls. */}
      <div className={["rr-x-datechip__chip", isActive ? "is-active" : ""].filter(Boolean).join(" ")}>
        <button
          aria-expanded={open}
          aria-haspopup="dialog"
          className="rr-x-datechip__trigger"
          onClick={() => setOpen((v) => !v)}
          type="button"
        >
          <span className="rr-x-datechip__phrase">{label}</span>
        </button>
        {isActive ? (
          <button aria-label="Clear date filter" className="rr-x-datechip__x" onClick={onClear} type="button">
            ✕
          </button>
        ) : null}
      </div>

      {open ? (
        <div aria-label="Date filter" className="rr-x-datechip__popover" role="dialog">
          {/* Presets — a radio group of mutually-exclusive windows; picking one applies
              instantly + closes (design: "presets are a radio-group"). A native
              <input type=radio> would lose the button affordance + the is-on styling,
              so the ARIA radio role on the buttons is the right pattern here. */}
          <div aria-label="Date presets" className="rr-x-datechip__presets" role="radiogroup">
            {DATE_PRESETS.map((preset) => {
              const selected = activeRange === preset.key;
              return (
                // biome-ignore lint/a11y/useSemanticElements: a button-as-radio keeps the click/keyboard affordance + is-on styling a native radio cannot.
                <button
                  aria-checked={selected}
                  className={["rr-x-datechip__preset", selected ? "is-on" : ""].filter(Boolean).join(" ")}
                  key={preset.key}
                  onClick={() => {
                    onPreset(preset.key);
                    setOpen(false);
                  }}
                  role="radio"
                  type="button"
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          {/* Custom — From/To + an explicit Apply (no auto-submit). A <form> makes
              Apply the DEFAULT action: Enter in either date input commits the range
              (design: "Apply is the default action in Custom"); presets still apply
              instantly above. */}
          <form
            className="rr-x-datechip__custom"
            onSubmit={(e) => {
              e.preventDefault();
              if (!(customEmpty || customInvalid)) {
                applyCustom();
              }
            }}
          >
            <span className="rr-x-datechip__custom-label">Custom range</span>
            <div className="rr-x-datechip__fields">
              <label className="rr-x-datechip__field">
                <span className="rr-x-datechip__field-label">From</span>
                <input
                  className="rr-x-datechip__date"
                  onChange={(e) => setFrom(e.target.value)}
                  type="date"
                  value={from}
                />
              </label>
              <label className="rr-x-datechip__field">
                <span className="rr-x-datechip__field-label">To</span>
                <input
                  className="rr-x-datechip__date"
                  // Guard To < From at the input where the browser supports it.
                  min={from || undefined}
                  onChange={(e) => setTo(e.target.value)}
                  type="date"
                  value={to}
                />
              </label>
            </div>
            <button className="rr-x-datechip__apply" disabled={customEmpty || customInvalid} type="submit">
              Apply
            </button>
          </form>
        </div>
      ) : null}
    </div>
  );
}

// ─── Feed controls (search row, sort/range chips, record-id jump, filters) ──

function FeedControls({
  draft,
  exactMatchHref,
  order,
  activeRange,
  dateLabel,
  dateIsActive,
  customInputs,
  timeZone,
  connectionCounts,
  streamCounts,
  currentViewHref,
  recordIdJumpFeedback,
  recordsBasePath,
  scopedConnection,
  selectedStream,
  connections,
  streamSuggestions,
  selectedConnectionIds,
  selectedStreams,
  chips,
  onDraftChange,
  onCommitQuery,
  onSetOrder,
  onSetRange,
  onClearRange,
  onSearchRecordId,
  onToggleConnection,
  onToggleStream,
  onClearAll,
  dataSourcesControl,
  dateInitiallyOpen,
  showTimeSort,
  warnings,
}: {
  draft: string;
  exactMatchHref: string | null;
  order: SortOrder;
  activeRange: ExploreRange | "custom";
  dateLabel: string;
  dateIsActive: boolean;
  customInputs: { from: string; to: string };
  timeZone: string;
  connectionCounts: ReadonlyMap<string, number>;
  streamCounts: ReadonlyMap<string, number>;
  currentViewHref: string;
  fullListHref: string | null;
  fullListScopeNote: string | null;
  recordIdJumpFeedback: string | null;
  recordsBasePath: string;
  scopedConnection: ExplorerConnectionFacet | null;
  selectedStream: string | null;
  connections: readonly ExplorerConnectionFacet[];
  streamSuggestions: readonly string[];
  selectedConnectionIds: readonly string[];
  selectedStreams: readonly string[];
  chips: readonly FilterChip[];
  onDraftChange: (value: string) => void;
  onCommitQuery: () => void;
  onSetOrder: (next: SortOrder) => void;
  onSetRange: (range: ExploreRange | { since: string; until: string }) => void;
  onClearRange: () => void;
  onSearchRecordId: (recordId: string) => void;
  onToggleConnection: (id: string) => void;
  onToggleStream: (s: string) => void;
  onClearAll: () => void;
  dataSourcesControl: ReactNode;
  dateInitiallyOpen?: boolean;
  /**
   * Whether the inline newest/oldest TIME sort is legal for the active set.
   * Descriptor-gated so an unhonorable sort claim is structurally unreachable.
   */
  showTimeSort: boolean;
  warnings: readonly ExplorerWarning[];
}) {
  const restartedMessage = warnings.find((warning) => warning.code === "explore_restarted")?.message ?? null;
  const undatedMessage = warnings.find((warning) => warning.code === "time_range_undated_kinds")?.message ?? null;
  const unfilterableMessage = warnings.find((warning) => warning.code === "time_range_unfilterable_kinds")?.message ?? null;
  return (
    <div className="rr-x-controls">
      <div className="rr-x-searchrow">
        {/* ONE unified query input (text + chips + id-jump). The old separate
            "search values" + "go to id" boxes are merged here (feedback #4). */}
        <QueryInput
          connectionCounts={connectionCounts}
          connections={connections}
          draft={draft}
          exactMatchHref={exactMatchHref}
          onCommitQuery={onCommitQuery}
          onDraftChange={onDraftChange}
          onSearchRecordId={onSearchRecordId}
          onToggleConnection={onToggleConnection}
          onToggleStream={onToggleStream}
          recordIdJumpFeedback={recordIdJumpFeedback}
          recordsBasePath={recordsBasePath}
          scopedConnection={scopedConnection}
          selectedConnectionIds={selectedConnectionIds}
          selectedStream={selectedStream}
          selectedStreams={selectedStreams}
          streamCounts={streamCounts}
          streamSuggestions={streamSuggestions}
        />
        {/* The redundant "Search" button is removed: the command-bar commits on Enter
            (and selecting a typeahead value applies it). One input, no button — the
            SLVP recomposition (prototype/final: a single command-bar, not a toolbar). */}
        <div className="rr-x-searchrow__controls">
          <DateChip
            activeRange={activeRange}
            customInputs={customInputs}
            initiallyOpen={dateInitiallyOpen}
            isActive={dateIsActive}
            label={dateLabel}
            onApplyCustom={onSetRange}
            onClear={onClearRange}
            onPreset={onSetRange}
            timeZone={timeZone}
          />
          {dataSourcesControl}
        </div>
      </div>

      {warnings.some(warning => ["partial_fan_in", "partial_fan_in_error", "peek_unreachable"].includes(warning.code)) ? <StateMark tone="attention">Some records could not be loaded.</StateMark> : null}
      {undatedMessage ? <StateMark>{undatedMessage}</StateMark> : null}
      {unfilterableMessage ? <StateMark>{unfilterableMessage}</StateMark> : null}
      {/* The page restarted Explore from the top because its old position no longer applied (page.tsx); say so once. */}
      {restartedMessage ? <StateMark>{restartedMessage}</StateMark> : null}

    </div>
  );
}

// ─── Search header ────────────────────────────────────────────────
//
// How many results, worded by the set-descriptor, and the order: best match, or newest first.

export function SearchHeader({
  buildSortHref,
  data,
  shown,
}: {
  buildSortHref: (newestFirst: boolean) => string;
  data: RecordsExplorerData;
  shown: number;
}) {
  const newestFirst = Boolean(data.wordSearch);
  return (
    <div className="rr-g-filters">
      {shown > 0 ? <p className="rr-g-second">{exploreResultsLine(data.descriptor, shown)}</p> : null}
      <FilterPill
        label="Sort"
        options={[
          { href: buildSortHref(false), label: "Best match", selected: !newestFirst },
          { href: buildSortHref(true), label: "Newest first", selected: newestFirst },
        ]}
      />
    </div>
  );
}

/** How far back a "Newest first" search got, and the way to stop it or go on. */
export function SearchBackNotice({
  backTo,
  onResume,
  onStop,
  phase,
}: {
  /** The month, in words. */
  backTo: string;
  onResume: () => void;
  onStop: () => void;
  phase: SearchBackState["phase"];
}) {
  if (phase === "idle") return null;
  if (phase === "searching") {
    return (
      <div className="rr-g-filters">
        <StateMark tone="accent"><span role="status">{backTo ? `Searching back, now at ${backTo}` : "Searching back"}</span></StateMark>
        <Button onClick={onStop} tone="outlined" type="button">Stop</Button>
      </div>
    );
  }
  const reached = backTo ? `Searched back to ${backTo}.` : "";
  return (
    <div className="rr-g-filters">
      <p className="rr-g-second" role={phase === "failed" ? "alert" : "status"}>
        {phase === "failed" ? `The search stopped because of a problem. ${reached}`.trim() : reached || "Search stopped."}
      </p>
      <Button onClick={onResume} tone="outlined" type="button">Search further back</Button>
    </div>
  );
}

// ─── Escape ramps (the no-dead-end contract) ──────────────────────
//
// StreamDoorLink: per-source "See all '<query>' records in <stream>" door for
// single-entity search results. StreamSeeAllLink: per-stream "<source> -
// <stream> - N records - See all" ramp for bounded/truncated recency groups.
// Both route through `buildStreamRecordsHref`, the same complete-stream helper
// the feed rows and inspector use — one escape ramp, never two.

function StreamDoorLink({
  connectorIcons,
  door,
  query,
  recordsBasePath,
}: {
  connectorIcons: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  door: ExplorerStreamDoor;
  query: string;
  recordsBasePath: string;
}) {
  const streamHref = buildStreamRecordsHref(recordsBasePath, {
    connectionId: door.connectionId,
    connectorId: door.connectorId,
    stream: door.stream,
  });
  return (
    <a className="rr-x-stream-door" href={streamHref}>
      See all matching records from <ConnectorMark spacing="around" connectorId={door.connectorId} icon={connectorIcons[door.connectorId]} name={door.displayName} />{door.displayName} →
    </a>
  );
}

function StreamSeeAllLink({
  connectorIcons,
  link,
  recordsBasePath,
}: {
  connectorIcons: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  link: ExplorerStreamSeeAllLink;
  recordsBasePath: string;
}) {
  const { kindOf } = useContext(ExploreRowContext);
  const kind = kindOf(link.stream, link.connectionId);
  const streamHref = buildStreamRecordsHref(recordsBasePath, {
    connectionId: link.connectionId,
    connectorId: link.connectorId,
    stream: link.stream,
  });
  return (
    <a className="rr-x-see-all" href={streamHref} title={kind}>
      <ConnectorMark spacing="after" connectorId={link.connectorId} icon={connectorIcons[link.connectorId]} name={link.displayName} />
      {link.displayName} · {kind} · See all
    </a>
  );
}

// ─── Facet rail ───────────────────────────────────────────────────

// A facet row: an INCLUDE toggle (the row) + an "is not" EXCLUDE toggle (Linear).
// Both compile to the ONE query (include → `connection=`, exclude → `xconnection=`).
// The count is the loaded-window count (item #8): a bare number reads as a total, so
// it stays unqualified; when there are no loaded rows it is HIDDEN (never a "0"
// that reads as "this source is empty"), never a loaded-window count dressed as a total.
/**
 * The number beside the chosen kind: the heading's own exact total once it has arrived (one read,
 * so the two can never differ), a dot-dot-dot while it is on its way, and "N so far" when it is not known.
 */
export function KindFacetCount({ loaded = 0, total }: { loaded?: number; total: number | Promise<number | null> }) {
  const { language } = usePersonDate();
  const text = exploreKindFacetCount({ loaded, total: typeof total === "number" ? total : use(total), language });
  return text === null ? null : <span className="rr-x-facet__n">{text}</span>;
}

export function FacetRow({
  countNode,
  leading,
  label,
  sourceAccount,
  disclosure,
  mono,
  on,
  excluded,
  count,
  onToggle,
  onToggleExclude,
}: {
  /** Replaces the plain number: a count that is read apart from the rows. */
  countNode?: ReactNode;
  leading?: ReactNode;
  label: string;
  sourceAccount?: { name: string; account: string };
  disclosure?: ReactNode;
  mono?: boolean;
  on: boolean;
  excluded: boolean;
  count: number | null;
  onToggle: () => void;
  onToggleExclude: () => void;
}) {
  const exclusion = excluded ? "Excluded" : "Exclude";
  return (
    <div className={["rr-x-facet-row", excluded ? "is-excluded" : ""].filter(Boolean).join(" ")}>
      <button
        aria-pressed={on}
        className={["rr-x-facet", on ? "is-on" : ""].filter(Boolean).join(" ")}
        onClick={onToggle}
        type="button"
      >
        <span
          className={["rr-x-facet__name", mono ? "rr-x-facet__name--mono" : "", leading ? "rr-x-facet__name--source" : ""].filter(Boolean).join(" ")}
          title={label}
        >
          {leading}
          {sourceAccount ? (
            <span className="rr-x-facet__identity">
              <span className="rr-x-facet__title">{sourceAccount.name}</span>
              <span className="rr-x-facet__account">{sourceAccount.account}</span>
            </span>
          ) : <span className="rr-x-facet__label">{label}</span>}
        </span>
        {/* The selected row carries a check as well as a background, so a row
            reads plainly as an on/off toggle (explore brief decision 3). */}
        <span aria-hidden="true" className="rr-x-facet__flag rr-x-facet__check">{on ? "✓" : null}</span>
        {/* Exact-or-hidden. count===null OR 0 → hidden (item #8). */}
        {countNode ?? (count !== null && count > 0 ? (
          <span className="rr-x-facet__n">{count.toLocaleString()}</span>
        ) : null)}
      </button>
      {disclosure}
      <button
        aria-label={`${exclusion} ${label}`}
        aria-pressed={excluded}
        className={["rr-x-facet-not", excluded ? "is-on" : ""].filter(Boolean).join(" ")}
        onClick={onToggleExclude}
        title={excluded ? `Stop excluding ${label}` : `Exclude ${label}`}
        type="button"
      >
        {exclusion}
      </button>
    </div>
  );
}

/**
 * Href for the "More connections" facet pager. Preserves every OTHER current
 * URL param (query, filters, feed cursor trail — repeats included via
 * `URLSearchParams`'s native multi-value handling) — only
 * `connections_page_cursor` changes, since advancing the facet page must
 * never reset or replay the feed's own pagination state, and vice versa.
 * No session/navigation token: see `connector-summary-page.tsx`'s
 * (apps/console) module doc for why this codebase does not track
 * cross-request pagination history for interactive UI surfaces.
 */
function connectionsFacetPageHref(explorePath: string, nextCursor: string): string {
  const current = typeof window === "undefined" ? "" : window.location.search;
  const params = new URLSearchParams(current);
  params.set("connections_page_cursor", nextCursor);
  return `${explorePath}?${params.toString()}`;
}

/**
 * Href for the facet rail's "Restart from page 1" link — drops
 * `connections_page_cursor`, preserving every other current param
 * (repeats included). "Previous" for this rail is the browser's own back
 * button (same bounded-Next + browser-history contract as the
 * Sources/Schedules/Syncs pager); this is the always-present explicit
 * affordance for a bookmarked/shared link with no back history, or for
 * recovering from a rejected continuation (`connectionsPageError`).
 */
function connectionsFacetRestartHref(explorePath: string): string {
  const current = typeof window === "undefined" ? "" : window.location.search;
  const params = new URLSearchParams(current);
  params.delete("connections_page_cursor");
  const qs = params.toString();
  return qs ? `${explorePath}?${qs}` : explorePath;
}

function exploreSourceAccount(label: string) {
  // The shared name joins the service and account with a middle dot. Older labels used a dash.
  const [name, ...account] = label.split(" · ");
  if (name && account.length) return { name, account: account.join(" · ") };
  const match = /^(.+?) — (.+)$|^(.+?) - (\S+@\S+)$/.exec(label);
  return match ? { name: match[1] ?? match[3] ?? label, account: match[2] ?? match[4] ?? "" } : undefined;
}

export function ConnectionFacets({
  connectorIcons,
  connections,
  groups,
  selected,
  excluded,
  sourceTotal,
  onToggle,
  onToggleExclude,
  onToggleStream,
  onToggleExcludeStream,
  kindTotal = null,
}: {
  connectorIcons: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  connections: readonly ExplorerConnectionFacet[];
  /** The chosen kind's total, the one the heading reads; its row shows that number instead of the loaded count. */
  kindTotal?: Promise<number | null> | null;
  groups: readonly SourceStreamGroup[];
  selected: readonly string[];
  excluded: readonly string[];
  sourceTotal?: { connectionId: string; total: number | Promise<number | null> } | undefined;
  onToggle: (connectionId: string) => void;
  onToggleExclude: (connectionId: string) => void;
  onToggleStream: (stream: string) => void;
  onToggleExcludeStream: (stream: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [openConnectionId, setOpenConnectionId] = useState<string | null>(null);
  // Opening or closing a group while searching belongs to that search alone: clearing it brings back the browsing choice.
  const [searchOpen, setSearchOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const query = filter.trim().toLowerCase();
  const rows = exploreDataSourceRows(connections, groups);
  const visibleRows = rows.flatMap((row) => {
    if (!query) {
      return [{ ...row, shown: row.kinds, revealed: false }];
    }
    const nameMatches = row.connection.displayName.toLowerCase().includes(query);
    const matching = row.kinds.filter((kind) => kind.label.toLowerCase().includes(query));
    if (!nameMatches && matching.length === 0) {
      return [];
    }
    // A source found by its name opens to all its types. One found only by a type shows the types that match, already open.
    return [{ ...row, shown: nameMatches ? row.kinds : matching, revealed: !nameMatches }];
  });
  const chooseWhileSearching = (connectionId: string, open: boolean) =>
    setSearchOpen((previous) => new Map(previous).set(connectionId, open));
  const kindCount = rows.reduce((count, row) => count + row.kinds.length, 0);

  return (
    <div className="rr-x-facets" id="explore-data-sources">
      <span className="rr-x-facets__label">Data sources</span>
      {connections.length > 10 || kindCount > 8 ? (
        <IcInput
          aria-label="Filter data sources and types of data"
          className="rr-x-facets__search"
          onChange={(event) => {
            setFilter(event.target.value);
            setSearchOpen(new Map());
          }}
          placeholder="Find a data source or type of data…"
          type="search"
          value={filter}
        />
      ) : null}
      <div className="rr-x-facets__scroll">
        {visibleRows.map(({ connection, kinds, shown, revealed }) => {
          const expanded = query
            ? (searchOpen.get(connection.connectionId) ?? revealed)
            : openConnectionId === connection.connectionId;
          return (
            <div className="rr-x-source-entry" key={connection.connectionId}>
              <FacetRow
                count={null}
                countNode={sourceTotal?.connectionId === connection.connectionId ? (
                  <Suspense fallback={null}><KindFacetCount total={sourceTotal.total} /></Suspense>
                ) : undefined}
                disclosure={kinds.length > 0 ? (
                  <button
                    aria-expanded={expanded}
                    aria-label={`${expanded ? "Hide" : "Show"} types of data for ${connection.displayName}`}
                    className="rr-x-source-disclosure"
                    onClick={() => {
                      if (query) {
                        chooseWhileSearching(connection.connectionId, !expanded);
                      } else {
                        setOpenConnectionId(expanded ? null : connection.connectionId);
                      }
                    }}
                    title={`${expanded ? "Hide" : "Show"} types of data for ${connection.displayName}`}
                    type="button"
                  >
                    {expanded ? <ChevronDown aria-hidden="true" className="rr-x-source-disclosure__chevron" /> : <ChevronRight aria-hidden="true" className="rr-x-source-disclosure__chevron" />}
                  </button>
                ) : undefined}
                excluded={excluded.includes(connection.connectionId)}
                label={connection.displayName}
                leading={<ConnectorMark connectorId={connection.connectorId} icon={connectorIcons[connection.connectorId]} name={connection.displayName} />}
                on={selected.includes(connection.connectionId)}
                onToggle={() => {
                  if (query && kinds.length > 0) {
                    chooseWhileSearching(connection.connectionId, true);
                  }
                  setOpenConnectionId(kinds.length > 0 ? connection.connectionId : null);
                  onToggle(connection.connectionId);
                }}
                onToggleExclude={() => onToggleExclude(connection.connectionId)}
                sourceAccount={connection.sourceAccount ?? exploreSourceAccount(connection.displayName)}
              />
              {expanded && shown.length > 0 ? (
                <div className="rr-x-source-group">
                  <span className="rr-g-second">
                    {shown.length < kinds.length
                      ? `${shown.length} of ${kinds.length} types of data`
                      : kinds.length === 1 ? "1 type of data" : `${kinds.length} types of data`}
                  </span>
                  <div className="rr-x-source-group__body">
                    {shown.map((kind) => (
                      <FacetRow
                        count={kind.count}
                        countNode={
                          kindTotal && kind.selected && selected.length === 1 && selected[0] === connection.connectionId ? (
                            <Suspense fallback={<span aria-label="Counting records" className="rr-x-facet__n">…</span>}>
                              <KindFacetCount loaded={kind.count} total={kindTotal} />
                            </Suspense>
                          ) : undefined
                        }
                        excluded={kind.excluded}
                        key={kind.stream}
                        label={kind.label}
                        on={kind.selected}
                        onToggle={() => onToggleStream(kind.stream)}
                        onToggleExclude={() => onToggleExcludeStream(kind.stream)}
                      />
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
        {connections.length > 0 ? (
          // Always on the page while there are sources, so the line is announced when a search empties the list.
          <span className={visibleRows.length === 0 ? "rr-x-facets__note" : "sr-only"} role="status">
            {visibleRows.length === 0 ? "No matching data sources or types of data. Try a different search." : null}
          </span>
        ) : null}
        {connections.length === 0 ? <span className="rr-x-facets__note">{NO_DATA_SOURCES_YET}</span> : null}
      </div>
    </div>
  );
}

// ─── Feed row ─────────────────────────────────────────────────────

/** The visible filters and time settings shared by the feed's rows. */
const ExploreRowContext = createContext<{ kindChosen: boolean; kindOf: KindLabeler; language: string; singleSource: boolean; zone: ViewerTimeZone }>({
  kindChosen: false,
  kindOf: (stream) => exploreKindLabel(stream),
  language: DEFAULT_LANGUAGE,
  singleSource: false,
  zone: 0,
});

function FeedRow({
  connectorIcons,
  entry,
  recordsBasePath,
  selected,
  onSelect,
  onOpenFull,
  onClearSelection,
  onArrow,
  underDayHeading = true,
}: {
  connectorIcons: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  entry: ExplorerFeedEntry;
  recordsBasePath: string;
  selected: boolean;
  onSelect: () => void;
  onOpenFull: () => void;
  onClearSelection: () => void;
  onArrow: (direction: -1 | 1) => void;
  underDayHeading?: boolean;
}) {
  const { kindChosen, singleSource, zone } = useContext(ExploreRowContext);
  const { language } = usePersonDate();
  return <RecordRow account={exploreSourceName(entry)} entry={entry} hideKind={kindChosen} hideSource={singleSource} language={language} now={useExploreNow()} underDayHeading={underDayHeading} zone={zone} />;
}

/** A run of records that would all read the same date fallback, drawn as one row. */
function FeedRunRow({ run, label, selectedPeekParam, children }: { run: readonly ExplorerFeedEntry[]; label: string; selectedPeekParam: string | null; children: ReactNode }) {
  const { kindOf, singleSource, zone } = useContext(ExploreRowContext);
  const { language } = usePersonDate();
  const now = useExploreNow();
  const [first] = run;
  if (!first) return null;
  return (
    <RecordRunRow memberIds={recordRunMemberIds(run)} at={recordTimeValue(first)} connectorId={first.connectorId} hideMark={singleSource} label={singleSource ? dateFallbackRunLabel(run, language, null, kindOf) : label} language={language} now={now} zone={zone} underDayHeading open={selectedPeekParam !== null && run.some((member) => explorerPeekParam(member) === selectedPeekParam) ? true : undefined} source={exploreSourceName(first)}>
      {children}
    </RecordRunRow>
  );
}

// ─── Day feed with burst collapse ─────────────────────────────────

function BurstRow({
  connectorIcons,
  burst,
  expanded,
  onToggle,
  onMoveSelection,
  onSelectRecord,
  onOpenRecord,
  onClearSelection,
  recordsBasePath,
  selectedPeekParam,
}: {
  connectorIcons: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  burst: BurstGroup;
  expanded: boolean;
  onToggle: () => void;
  onMoveSelection: (fromParam: string, direction: -1 | 1) => void;
  onSelectRecord: (entry: ExplorerFeedEntry) => void;
  onOpenRecord: (entry: ExplorerFeedEntry) => void;
  onClearSelection: () => void;
  recordsBasePath: string;
  selectedPeekParam: string | null;
}) {
  const [rep] = burst.entries;
  const entryCount = burst.entries.length;
  const { kindOf, language, singleSource } = useContext(ExploreRowContext);
  // Keep each record directly reachable while limiting the initial page to its
  // preview rows. The toggle has no count because the server does not return a
  // complete day total for this group.
  const kindLabel = rep?.stream ? kindOf(rep.stream, rep.connectionId) : "Records";
  const sourceName = rep ? exploreSourceName(rep) : "Data source";
  const visibleEntries = expanded ? burst.entries : burst.preview;
  const hiddenCount = entryCount - burst.preview.length;
  const hasMore = hiddenCount > 0;
  const renderEntry = (entry: ExplorerFeedEntry) => {
    const param = explorerPeekParam(entry);
    return (
      <FeedRow
        connectorIcons={connectorIcons}
        entry={entry}
        key={param}
        onArrow={(direction) => onMoveSelection(param, direction)}
        onClearSelection={onClearSelection}
        onOpenFull={() => onOpenRecord(entry)}
        onSelect={() => onSelectRecord(entry)}
        recordsBasePath={recordsBasePath}
        selected={param === selectedPeekParam}
      />
    );
  };
  return (
    <div className="rr-x-burst">
      <ExploreBurstHeading entry={rep} hideSource={singleSource} kindOf={kindOf} />
      {/* Rows ALWAYS mount (preview or full) — the feed never shows zero content.
          The single reveal container (rr-x-burst__rows) plays the design-system
          reveal motion once on expand; preview rows render statically. */}
      <div className="rr-x-burst__rows">
        {groupDateFallbackRuns(visibleEntries, undefined, language, undefined, kindOf).map((item) => {
          if ("run" in item) {
            return (
              <FeedRunRow key={`run:${item.run.map(explorerPeekParam).join("|")}`} label={item.label} run={item.run} selectedPeekParam={selectedPeekParam}>
                {item.run.map(renderEntry)}
              </FeedRunRow>
            );
          }
          return renderEntry(item.entry);
        })}
      </div>
      {hasMore ? (
        <button
          aria-label={
            expanded
              ? `Show fewer ${kindLabel} records`
              : `Show more ${kindLabel} records${singleSource ? "" : ` from ${sourceName}`}`
          }
          className="rr-x-burst__toggle"
          onClick={onToggle}
          type="button"
        >
          <span className="rr-x-burst__action">
            {expanded ? "Show fewer records ↑" : "Show more records ↓"}
          </span>
        </button>
      ) : null}
    </div>
  );
}

// ─── Zero-results routing ─────────────────────────────────────────
//
// Replaces the dead-end empty state with a routing component that gives an
// honest explanation + 2-4 escape actions. Honesty constraint (non-negotiable):
// count==reachability — the heading and description must not contradict each
// other. We never claim "N records matched" while showing 0 unless the explanation
// makes clear why the 0 occurred (client-side filter narrowed the server's N).

interface ZeroResultsEscapeAction {
  count: string;
  description: string;
  href: string;
  key: string;
  title: string;
}

interface ZeroResultsExploreState {
  newestFirst?: boolean;
  connectionIds: readonly string[];
  excludeConnectionIds: readonly string[];
  excludeStreams: readonly string[];
  query: string;
  since: string;
  streams: readonly string[];
  until: string;
}

/** Build the "remove last chip" escape action. Returns null when not applicable. */
function buildRemoveLastChipAction(
  lastChip: FilterChip,
  chipCount: string,
  explorePath: string,
  s: ZeroResultsExploreState
): ZeroResultsEscapeAction | null {
  let href = "";
  let title = "";
  if (lastChip.property === "data source" && !lastChip.negated) {
    // The chip's id is `con:<connectionId>` — strip the prefix to get the REAL
    // connection id and remove it by EXACT equality. (The previous substring match on
    // `lastChip.value`, the DISPLAY NAME, was an honesty bug: a name that is not a
    // substring of its id — e.g. "Chase - Personal" vs `cin_chase` — would leave the
    // filter applied while the action claims to remove it. end-review HOLD.)
    const removedId = lastChip.id.startsWith("con:") ? lastChip.id.slice("con:".length) : null;
    href = buildHref(explorePath, {
      connectionIds: removedId ? s.connectionIds.filter((id) => id !== removedId) : s.connectionIds,
      excludeConnectionIds: s.excludeConnectionIds,
      excludeStreams: s.excludeStreams,
      newestFirst: s.newestFirst ?? false,
      query: s.query,
      since: s.since,
      streams: s.streams,
      until: s.until,
    });
    title = `Remove data source filter: ${lastChip.value}`;
  } else if (lastChip.property === "kind" && !lastChip.negated) {
    href = buildHref(explorePath, {
      connectionIds: s.connectionIds,
      excludeConnectionIds: s.excludeConnectionIds,
      excludeStreams: s.excludeStreams,
      newestFirst: s.newestFirst ?? false,
      query: s.query,
      since: s.since,
      streams: s.streams.filter((v) => v !== lastChip.value),
      until: s.until,
    });
    title = `Remove type filter: ${lastChip.value}`;
  } else if (lastChip.property === "date") {
    href = buildHref(explorePath, {
      connectionIds: s.connectionIds,
      excludeConnectionIds: s.excludeConnectionIds,
      excludeStreams: s.excludeStreams,
      newestFirst: s.newestFirst ?? false,
      query: s.query,
      streams: s.streams,
    });
    title = "Remove date filter — search all time";
  } else if (lastChip.property === "filter") {
    const tokenKey = lastChip.id.replace("tok:", "");
    href = buildHref(explorePath, {
      connectionIds: s.connectionIds,
      excludeConnectionIds: s.excludeConnectionIds,
      excludeStreams: s.excludeStreams,
      newestFirst: s.newestFirst ?? false,
      query: s.query
        .split(QUERY_WHITESPACE_RE)
        .filter((t) => t !== tokenKey)
        .join(" ")
        .trim(),
      since: s.since,
      streams: s.streams,
      until: s.until,
    });
    title = `Remove filter: ${lastChip.value}`;
  }
  if (!(href && title)) {
    return null;
  }
  return {
    count: chipCount,
    description: "Show results without this filter",
    href,
    key: `remove-last:${lastChip.id}`,
    title,
  };
}

/**
 * Build zero-results escape actions. Pure (no hooks) so cognitive complexity stays bounded.
 * Returns up to 4 deduplicated actions ordered by specificity.
 */
function buildZeroEscapeActions(
  chips: readonly FilterChip[],
  loadedCount: number,
  explorePath: string,
  s: ZeroResultsExploreState,
  hasFilters: boolean
): ZeroResultsEscapeAction[] {
  const actions: ZeroResultsEscapeAction[] = [];
  const lastChip = chips.at(-1) ?? null;
  if (lastChip) {
    const chipCount = loadedCount > 0 ? `${loadedCount.toLocaleString()} records` : "all records";
    const act = buildRemoveLastChipAction(lastChip, chipCount, explorePath, s);
    if (act) {
      actions.push(act);
    }
  }
  if (s.since || s.until) {
    actions.push({
      count: "all time",
      description: "Remove the date window — search the full history",
      href: buildHref(explorePath, {
        connectionIds: s.connectionIds,
        excludeConnectionIds: s.excludeConnectionIds,
        excludeStreams: s.excludeStreams,
        newestFirst: s.newestFirst ?? false,
        query: s.query,
        streams: s.streams,
      }),
      key: "all-time",
      title: "Search all time",
    });
  }
  if (s.streams.length > 0) {
    actions.push({
      count: "all streams",
      description: "Remove type filter — search across all types of data",
      href: buildHref(explorePath, {
        connectionIds: s.connectionIds,
        excludeConnectionIds: s.excludeConnectionIds,
        excludeStreams: s.excludeStreams,
        newestFirst: s.newestFirst ?? false,
        query: s.query,
        since: s.since,
        streams: [],
        until: s.until,
      }),
      key: "all-streams",
      title: "Search all types of data",
    });
  }
  if (hasFilters) {
    actions.push({
      count: "all records",
      description: "Return to the full unfiltered feed",
      href: buildHref(explorePath, {}),
      key: "clear-all",
      title: "Clear all filters",
    });
  }
  const seen = new Set<string>();
  return actions.filter((a) => {
    if (seen.has(a.href)) {
      return false;
    }
    seen.add(a.href);
    return true;
  });
}

function FeedDays({
  connectorIcons,
  dayGroups,
  chipsPresent,
  chips,
  expandedBursts,
  onClearAll,
  onToggleBurst,
  onMoveSelection,
  onSelectRecord,
  onOpenRecord,
  onClearSelection,
  recordsBasePath,
  selectedPeekParam,
  rankedEntries,
  zeroResultsProps,
}: {
  connectorIcons: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  chipsPresent: boolean;
  chips: readonly FilterChip[];
  dayGroups: readonly DayGroupWithBursts[];
  expandedBursts: ReadonlySet<string>;
  onClearAll: () => void;
  onToggleBurst: (key: string) => void;
  onMoveSelection: (fromParam: string, direction: -1 | 1) => void;
  onSelectRecord: (entry: ExplorerFeedEntry) => void;
  onOpenRecord: (entry: ExplorerFeedEntry) => void;
  onClearSelection: () => void;
  recordsBasePath: string;
  selectedPeekParam: string | null;
  rankedEntries?: readonly ExplorerFeedEntry[] | undefined;
  zeroResultsProps?: {
    loadedCount: number;
    explorePath: string;
    rememberedViewScope?: string;
    /** Set when the date window or the search did not cover everything: an empty list then says so, never "no records". */
    emptyMessage: string | null;
    exploreState: {
      query: string;
      connectionIds: readonly string[];
      excludeConnectionIds: readonly string[];
      newestFirst?: boolean;
      streams: readonly string[];
      excludeStreams: readonly string[];
      since: string;
      until: string;
    };
  };
}) {
  const { kindChosen, kindOf, language } = useContext(ExploreRowContext);
  const renderEntry = (entry: ExplorerFeedEntry) => {
    const param = explorerPeekParam(entry);
    return (
      <FeedRow
        connectorIcons={connectorIcons}
        entry={entry}
        key={param}
        onArrow={(direction) => onMoveSelection(param, direction)}
        onClearSelection={onClearSelection}
        onOpenFull={() => onOpenRecord(entry)}
        onSelect={() => onSelectRecord(entry)}
        recordsBasePath={recordsBasePath}
        selected={param === selectedPeekParam}
        underDayHeading={rankedEntries === undefined}
      />
    );
  };
  if (rankedEntries?.length) return <>{rankedEntries.map(renderEntry)}</>;
  if (dayGroups.length === 0) {
    const state = zeroResultsProps?.exploreState;
    const hasFilters = Boolean(
      chipsPresent || state?.query.trim() || state?.connectionIds.length || state?.excludeConnectionIds.length ||
        state?.streams.length || state?.excludeStreams.length || state?.since || state?.until
    );
    const escapeAction = state && zeroResultsProps
      ? buildZeroEscapeActions(chips, zeroResultsProps.loadedCount, zeroResultsProps.explorePath, state, hasFilters)[0]
      : undefined;
    const searched = state?.query.trim() ?? "";
    const onlySearched = Boolean(
      searched && !(state?.connectionIds.length || state?.excludeConnectionIds.length || state?.streams.length || state?.excludeStreams.length || state?.since || state?.until)
    );
    let emptyAction: ReactNode;
    if (onlySearched) {
      emptyAction = <Button onClick={onClearAll} tone="outlined">Clear search</Button>;
    } else if (escapeAction) {
      emptyAction = (
        <Link className="rr-link" href={rememberedSavedViewHref(escapeAction.href, zeroResultsProps?.rememberedViewScope)}>
          {escapeAction.title} →
        </Link>
      );
    } else if (hasFilters) {
      emptyAction = <button className="rr-link" onClick={onClearAll} type="button">Clear filters</button>;
    } else {
      const addSourceHref = zeroResultsProps?.explorePath.replace(EXPLORE_PATH_RE, "/data-sources/add") ?? "/data-sources/add";
      emptyAction = <a className="rr-link" href={addSourceHref}>Add a data source</a>;
    }
    return (
      <div className="rr-x-empty">
        <p className="rr-x-empty__line">
          {zeroResultsProps?.emptyMessage ?? (searched ? `Nothing matched “${searched}”.` : EXPLORE_EMPTY_MESSAGE)}
        </p>
        {emptyAction}
      </div>
    );
  }
  return (
    <RecordRunOpenScope>
      {dayGroups.map((g) => {
        return (
          <div className="rr-x-day" key={g.day || "undated"}>
            <div className="rr-x-day__head">
              <span className="rr-x-day__label">{g.label}</span>
            </div>
            {/* Render the day's units in DISPLAY order (newest-first across bursts
                AND singles). `g.units` is the single source of truth produced by the
                grouping layer; rendering separate bursts-then-singles arrays here is
                what produced the live across-burst misorder (23m→19m→31m), so the
                JSX never re-derives the order — it switches on the unit kind. */}
            {dayItems(g.units, !kindChosen, { kindOf, language }).map((dayItem) => {
              if (dayItem.kind === "burst") {
                const { burst } = dayItem;
                return (
                  <BurstRow
                    connectorIcons={connectorIcons}
                    burst={burst}
                    expanded={expandedBursts.has(burst.key)}
                    key={burst.key}
                    onClearSelection={onClearSelection}
                    onMoveSelection={onMoveSelection}
                    onOpenRecord={onOpenRecord}
                    onSelectRecord={onSelectRecord}
                    onToggle={() => onToggleBurst(burst.key)}
                    recordsBasePath={recordsBasePath}
                    selectedPeekParam={selectedPeekParam}
                  />
                );
              }
              if ("run" in dayItem.item) {
                const { label, run } = dayItem.item;
                return (
                  <FeedRunRow key={`run:${run.map(explorerPeekParam).join("|")}`} label={label} run={run} selectedPeekParam={selectedPeekParam}>
                    {run.map(renderEntry)}
                  </FeedRunRow>
                );
              }
              return renderEntry(dayItem.item.entry);
            })}
          </div>
        );
      })}
    </RecordRunOpenScope>
  );
}

// ─── Upcoming (future-dated) section ──────────────────────────────
//
// Scheduled/future-dated records (e.g. YNAB future budget months) must NOT sit
// above today's activity in a newest-first feed. They collapse into a labeled
// "Upcoming" section at the TOP, collapsed by default with a count; expanding
// reveals a FORWARD-chronological (soonest-first) day-bucketed sub-list. Prior
// art: docs/research/explore-future-dated-records-prior-art-2026-06-21.md
// (YNAB "Pending", Stripe/Gmail "Scheduled", Things/Todoist "Upcoming").

function useSlowLoadMore(active: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setSlow(true), 5_000);
    // Each new load starts fresh: the old one's slow flag clears when it ends.
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [active]);
  return active && slow;
}

function UpcomingSection({
  connectorIcons,
  upcoming,
  upcomingCount,
  loadedCount,
  hasMore,
  isPending,
  pendingKind,
  onLoadMore,
  expandedBursts,
  onToggleBurst,
  onMoveSelection,
  onSelectRecord,
  onOpenRecord,
  onClearSelection,
  recordsBasePath,
  selectedPeekParam,
}: {
  connectorIcons: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  upcoming: readonly DayGroupWithBursts[];
  /** Null when the total is not known: no number is shown then. */
  upcomingCount: number | null;
  /** How many of the N upcoming records are loaded into `upcoming` so far. */
  loadedCount: number;
  /** True when more future records are reachable via load-more. */
  hasMore: boolean;
  isPending: boolean;
  pendingKind: PendingKind;
  /** Walk the future projection one page further (count==reachability). */
  onLoadMore: () => void;
  expandedBursts: ReadonlySet<string>;
  onToggleBurst: (key: string) => void;
  onMoveSelection: (fromParam: string, direction: -1 | 1) => void;
  onSelectRecord: (entry: ExplorerFeedEntry) => void;
  onOpenRecord: (entry: ExplorerFeedEntry) => void;
  onClearSelection: () => void;
  recordsBasePath: string;
  selectedPeekParam: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  // F5: even once the Upcoming disclosure is open, its loaded records (188 YNAB
  // budget months → a 772-row wall) must NOT all dump at once. Apply the same
  // preview-by-default treatment as bursts: render the first
  // UPCOMING_PREVIEW_DAYS day-groups (each future budget month is its own day),
  // then an explicit "Show N more loaded" toggle. The server load-more pager
  // ("Showing X of N") still walks to exhaustion underneath — this only bounds how
  // many of the ALREADY-LOADED groups paint, so the section is grouped + previewed,
  // never a wall. count==reachability holds: every loaded record is reachable via
  // this client toggle, and every remaining record via the server load-more.
  const [showAllDays, setShowAllDays] = useState(false);
  const label = upcomingCount === null ? "Upcoming" : `${upcomingCount.toLocaleString()} upcoming`;
  // count==reachability: the pill shows the TRUE total N. When more than the loaded
  // window remains, the expanded body offers a load-more that walks to exhaustion —
  // so every one of the N records is reachable, never a capped head.
  const loadMorePending = isPending && pendingKind === "loadmore";
  const slow = useSlowLoadMore(loadMorePending);
  const visibleDays = showAllDays ? upcoming : upcoming.slice(0, UPCOMING_PREVIEW_DAYS);
  const hiddenDayCount = upcoming.length - visibleDays.length;
  return (
    <section aria-label={`${label} records`} className="rr-x-upcoming">
      <button
        aria-expanded={expanded}
        className="rr-x-upcoming__toggle"
        onClick={() => setExpanded((v) => !v)}
        type="button"
      >
        {expanded ? <ChevronDown aria-hidden="true" className="rr-x-upcoming__chevron" /> : <ChevronRight aria-hidden="true" className="rr-x-upcoming__chevron" />}
        <span className="rr-x-upcoming__count">{label}</span>
      </button>
      {expanded ? (
        <div className="rr-x-upcoming__body">
          {/* A search can have read part of the upcoming records without a match: then only the pager shows. */}
          {visibleDays.length > 0 ? (
            <FeedDays
              chips={[]}
              chipsPresent={false}
              connectorIcons={connectorIcons}
              dayGroups={visibleDays}
              expandedBursts={expandedBursts}
              onClearAll={() => {
                // no-op: the Upcoming section never owns the empty/clear-filters state
              }}
              onClearSelection={onClearSelection}
              onMoveSelection={onMoveSelection}
              onOpenRecord={onOpenRecord}
              onSelectRecord={onSelectRecord}
              onToggleBurst={onToggleBurst}
              recordsBasePath={recordsBasePath}
              selectedPeekParam={selectedPeekParam}
            />
          ) : null}
          {/* F5: reveal the rest of the ALREADY-LOADED upcoming day-groups in place
              (mirrors the burst "Show all" toggle). Distinct from the server
              load-more below, which fetches MORE future records. */}
          {hiddenDayCount > 0 ? (
            <button className="rr-x-burst__toggle" onClick={() => setShowAllDays((v) => !v)} type="button">
              <span className="rr-x-burst__action">
                {showAllDays
                  ? `Collapse to first ${UPCOMING_PREVIEW_DAYS} days ↑`
                  : `Show ${hiddenDayCount.toLocaleString()} more loaded days ↓`}
              </span>
            </button>
          ) : null}
          {hasMore ? (
            <div className="rr-x-upcoming__more">
              {upcomingCount === null ? null : (
                <p className="rr-x-upcoming__more-note">
                  Showing {loadedCount.toLocaleString()} of {upcomingCount.toLocaleString()} upcoming records
                </p>
              )}
              {/* W3 insertion-point skeleton for the Upcoming projection: same
                  non-destructive, reduced-motion-gated placeholder block, at the
                  button under the thumb on mobile (RL4). */}
              {loadMorePending ? <LoadMoreSkeleton label="Loading more upcoming records…" /> : null}
              <button
                aria-busy={loadMorePending}
                className="rr-x-loadmore"
                disabled={loadMorePending}
                onClick={onLoadMore}
                type="button"
              >
                {loadMoreLabel("Load more upcoming ↓", isPending, pendingKind, slow)}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

// ─── Feed body (day groups + escape ramps + descriptor Load-more) ──

function FeedBody({
  connectorIcons,
  data,
  dayZone,
  demoState,
  visibleFeed,
  chips,
  chipsPresent,
  expandedBursts,
  explorePath,
  rememberedViewScope,
  recordsBasePath,
  selectedPeekParam,
  isPending,
  pendingKind,
  onClearAll,
  onToggleBurst,
  onMoveSelection,
  onSelectRecord,
  onOpenRecord,
  onClearSelection,
  onLoadMore,
  onLoadMoreUpcoming,
  searchBackPhase,
}: {
  /** While a "Newest first" search goes on, stopped or failed, its own notice takes the place of "Load more". */
  searchBackPhase: SearchBackState["phase"];
  connectorIcons: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
  data: RecordsExplorerData;
  /** Minutes east of UTC; the day cut Home uses. */
  dayOffset: number;
  /** The zone the server cut days in; the first paint uses it. */
  dayZone: ViewerTimeZone;
  demoState?: ExploreCanvasProps["demoState"];
  /** The CLIENT-FILTERED feed (server slice narrowed by Explore-only operators). */
  visibleFeed: readonly ExplorerFeedEntry[];
  chips: readonly FilterChip[];
  chipsPresent: boolean;
  expandedBursts: ReadonlySet<string>;
  explorePath: string;
  rememberedViewScope?: string;
  recordsBasePath: string;
  selectedPeekParam: string | null;
  /** True while ANY in-page navigation transition is in flight. */
  isPending: boolean;
  /** Which action started the in-flight transition (Load-more vs other). */
  pendingKind: PendingKind;
  onClearAll: () => void;
  onToggleBurst: (key: string) => void;
  onMoveSelection: (fromParam: string, direction: -1 | 1) => void;
  onSelectRecord: (entry: ExplorerFeedEntry) => void;
  /** Open ESCALATION — navigate a row to its full record-detail route (#12). */
  onOpenRecord: (entry: ExplorerFeedEntry) => void;
  /** Escape from a focused/selected row — clear the peek + selection. */
  onClearSelection: () => void;
  onLoadMore: (cursor: string | null) => void;
  /** Walk the Upcoming (future) projection one page further (count==reachability). */
  onLoadMoreUpcoming: (cursor: string | null) => void;
}) {
  const slowLoadMore = useSlowLoadMore(isLoadMorePending(isPending, pendingKind));
  // The SERVER owns the past/future split: it excludes future-dated records from
  // the main feed (visibleFeed) and returns them as a separate Upcoming projection
  // (data.upcoming) with a true total (data.upcomingTotal). The client renders what
  // the server declares — it does NOT re-derive the boundary client-side (a
  // recompute-per-page boundary would skip records crossing it mid-traversal; see
  // docs/research/explore-now-boundary-pinning-prior-art-2026-06-21.md). The future
  // groups are already forward-chronological (soonest first) from the server.
  // With a kind chosen every row is that kind: no collapsed groups, no group heading, just the days.
  const kindChosen = data.selectedStreams.length > 0;
  const readFailed = data.warnings.some(warning => warning.code === "partial_fan_in" || warning.code === "partial_fan_in_error");
  const windowCutMessage = data.warnings.find((warning) => warning.code === "time_range_cut")?.message ?? null;
  const now = useExploreNow();
  const zone = useViewerTimeZone(dayZone);
  const { language } = usePersonDate();
  // Grouping by date would move a lower-ranked result ahead of a better match.
  const rankedResults = data.fromSearch && !data.wordSearch;
  // A run of matches is never folded away: each one is a result.
  const everyRow = kindChosen || Boolean(data.wordSearch);
  const past = useMemo(() => {
    if (rankedResults) return [];
    const group = everyRow ? groupFeedDaysNoBursts : groupFeedWithBursts;
    return group(visibleFeed, now, zone, language);
  }, [everyRow, now, visibleFeed, zone, language, rankedResults]);
  const rowContext = useMemo(() => ({
    kindChosen,
    kindOf: kindLabeler(data.connections),
    language,
    singleSource: oneChosenSourceShown(data.selectedConnectionIds, [...data.feed, ...data.upcoming]),
    zone,
  }), [data.connections, data.feed, data.selectedConnectionIds, data.upcoming, kindChosen, language, zone]);
  // Upcoming is ALREADY a collapsed disclosure — render its loaded records as a flat
  // day-bucketed list, NOT a second burst-collapse layer (the double-"expand" clunk).
  const upcoming = useMemo(() => groupFeedDaysNoBursts([...data.upcoming], now, zone, language, "soonest"), [data.upcoming, now, zone, language]);
  const upcomingCount = data.upcomingTotal;
  const loadMoreCursor =
    searchBackPhase === "idle" && descriptorHasMore(data.descriptor) && descriptorNextCursor(data.descriptor)
      ? descriptorNextCursor(data.descriptor)
      : null;
  // After the hooks above, so they run in the same order on every render.
  if (demoState === "failed") {
    return (
      <div className="rr-x-empty">
        <p className="rr-x-empty__line">{EXPLORE_FAILED_MESSAGE}</p>
        <a className="rr-x-loadmore" href={`${explorePath}?demo=atlas`}>Try again</a>
      </div>
    );
  }
  if (demoState === "empty") {
    return (
      <div className="rr-x-empty">
        <p className="rr-x-empty__line">{EXPLORE_EMPTY_MESSAGE}</p>
        <a className="rr-link" href={explorePath.replace(EXPLORE_PATH_RE, "/data-sources/add")}>Add a data source</a>
      </div>
    );
  }
  return (
    <ExploreRowContext.Provider value={rowContext}>
    <div className="rr-x-days">
      {upcomingCount !== 0 ? (
        <UpcomingSection
          connectorIcons={connectorIcons}
          expandedBursts={expandedBursts}
          hasMore={data.upcomingHasMore && data.upcomingNextCursor !== null}
          isPending={isPending}
          loadedCount={data.upcoming.length}
          onClearSelection={onClearSelection}
          onLoadMore={() => onLoadMoreUpcoming(data.upcomingNextCursor)}
          onMoveSelection={onMoveSelection}
          onOpenRecord={onOpenRecord}
          onSelectRecord={onSelectRecord}
          onToggleBurst={onToggleBurst}
          pendingKind={pendingKind}
          recordsBasePath={recordsBasePath}
          selectedPeekParam={selectedPeekParam}
          upcoming={upcoming}
          upcomingCount={upcomingCount}
        />
      ) : null}
      <FeedDays
        chips={chips}
        chipsPresent={chipsPresent}
        connectorIcons={connectorIcons}
        dayGroups={past}
        rankedEntries={rankedResults ? visibleFeed : undefined}
        expandedBursts={expandedBursts}
        onClearAll={onClearAll}
        onClearSelection={onClearSelection}
        onMoveSelection={onMoveSelection}
        onOpenRecord={onOpenRecord}
        onSelectRecord={onSelectRecord}
        onToggleBurst={onToggleBurst}
        recordsBasePath={recordsBasePath}
        selectedPeekParam={selectedPeekParam}
        zeroResultsProps={{
          explorePath,
          rememberedViewScope,
          exploreState: {
            connectionIds: data.selectedConnectionIds,
            excludeConnectionIds: data.excludeConnectionIds,
            excludeStreams: data.excludeStreams,
            newestFirst: Boolean(data.wordSearch),
            query: data.query,
            since: data.since,
            streams: data.selectedStreams,
            until: data.until,
          },
          loadedCount: data.feed.length,
          emptyMessage: readFailed ? EXPLORE_FAILED_MESSAGE : windowCutMessage ?? (data.wordSearch?.searchedBackTo ? "Nothing found yet." : null) ?? data.warnings.find((warning) => warning.code === "search_empty_unproven")?.message ?? null,
        }}
      />

      {/* A window the page could not read to its end: the list above is a part of it. */}
      {windowCutMessage && data.feed.length > 0 ? <StateMark tone="attention">{windowCutMessage}</StateMark> : null}

      {/* ── Per-stream escape ramps: "See all N records" for bounded groups ── */}
      {!data.fromSearch && data.streamSeeAllLinks.length > 0 ? (
        <div className="rr-x-see-all-links">
          {data.streamSeeAllLinks.map((link) => (
            <StreamSeeAllLink
              connectorIcons={connectorIcons}
              key={`${link.connectionId}:${link.stream}`}
              link={link}
              recordsBasePath={recordsBasePath}
            />
          ))}
        </div>
      ) : null}

      {/* ── Insertion-point skeleton (W3) ──
          Reserved-height row-shaped placeholders appended at the FOOT of the
          loaded feed (above the Load-more button) while a Load-more push is in
          flight. RL4: additive siblings — they never replace/hide the loaded
          rows above, never dim the feed, never take focus. Renders ONLY for a
          Load-more push (isLoadMorePending), so an unrelated filter/sort
          navigation does not paint phantom rows. */}
      {loadMoreCursor && isLoadMorePending(isPending, pendingKind) ? (
        <LoadMoreSkeleton label="Loading more records…" />
      ) : null}

      {/* ── Descriptor-constrained Load-more ──
          Renders ONLY when the descriptor says has_more AND carries a cursor.
          relevance_bounded: descriptorHasMore is always false (structural) — no
          Load-more is possible. The descriptor is the sole authority. */}
      {loadMoreCursor ? (
        <button
          aria-busy={isLoadMorePending(isPending, pendingKind) ? "true" : undefined}
          className="rr-x-loadmore"
          disabled={loadMoreDisabled(isPending)}
          onClick={() => onLoadMore(loadMoreCursor)}
          type="button"
        >
          {/* Spinner reuses the design-system `spin` keyframe (base.css); decorative,
              so hidden from assistive tech — the button's busy label carries the
              accessible signal. Shown only for a Load-more push specifically. */}
          {isLoadMorePending(isPending, pendingKind) ? <span aria-hidden className="rr-x-loadmore__spinner" /> : null}
          {loadMoreLabel(loadMoreRestingLabel(data.descriptor.kind), isPending, pendingKind, slowLoadMore)}
        </button>
      ) : null}
    </div>
    </ExploreRowContext.Provider>
  );
}

// ─── Saved-view tabs (R5) ─────────────────────────────────────────
//
// A horizontal tab row below the command-bar: [All] [<user-saved views>] [+ Save].
// HONESTY (08-saved-views-design.md): the saved tabs are USER-AUTHORED named queries
// — the user builds a filter, names it, and that named view becomes a tab. NO guessed
// "Money"/"Messages" presets ship (deciding which streams are money/messages by NAME is
// the meaning-guessing the redesign forbids). "All" is the only built-in tab. Storage is
// localStorage-only (no server). The COUNT shows ONLY on the active tab (visibleFeed.length,
// the same reachable count the VIEWS sidebar uses); inactive tabs show NO count — we never
// fabricate a number for a view we have not loaded. A tab click navigates to its href via
// the same soft transition as every other Explore navigation, so loading states still work.

// The trailing "+ Save view" affordance: a quiet button that swaps to an inline
// name input. Extracted from SavedViewTabs so the save-name STATE and its commit
// branch live in one small unit (keeps the tab list's complexity in check and the
// save/cancel keyboard handling testable in isolation). Renders nothing when the
// current view isn't saveable (All, or already-saved) — the parent passes onSave.
function SaveViewAction({ onSave }: { onSave: (name: string) => void }) {
  const [naming, setNaming] = useState(false);
  const [draftName, setDraftName] = useState("");

  const commit = useCallback(() => {
    const name = draftName.trim();
    if (name.length > 0) {
      onSave(name);
    }
    setDraftName("");
    setNaming(false);
  }, [draftName, onSave]);

  if (!naming) {
    return (
      <button className="rr-x-views-tab rr-x-views-tab--save" onClick={() => setNaming(true)} type="button">
        + Save view
      </button>
    );
  }
  return (
    <span className="rr-x-views-tab-wrap">
      <input
        aria-label="Name this view"
        autoFocus
        className="rr-x-views-tab__input"
        onBlur={commit}
        onChange={(e) => setDraftName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            setDraftName("");
            setNaming(false);
          }
        }}
        placeholder="View name…"
        value={draftName}
      />
    </span>
  );
}

// One saved-view tab (or the built-in "All" tab). Count rides ONLY when this tab is
// the active view — never a fabricated number for an unloaded view. The delete × is
// rendered only for real saved views (not "All"), revealed on hover/focus via CSS.
type SavedViewTabsProps = {
  allHref: string;
  currentHref: string;
  onNavigate: (href: string) => void;
};

export function SavedViewTabs({ demo = false, ...props }: SavedViewTabsProps & { demo?: boolean }) {
  const preferencesScope = useOwnerPreferencesScope();
  if (!demo && !preferencesScope) return null;
  const storageKey = !demo && preferencesScope ? savedViewsStorageKey(preferencesScope) : null;
  function navigateSavedView(href: string) {
    const remembered = storageKey && preferencesScope && href !== props.allHref;
    props.onNavigate(remembered ? rememberedSavedViewHref(href, preferencesScope) : href);
  }
  return <SavedViewTabsState key={storageKey ?? "demo"} {...props} storageKey={storageKey} onNavigate={navigateSavedView} />;
}

const savedViewListeners = new Set<() => void>();

function subscribeSavedViews(listener: () => void) {
  savedViewListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    savedViewListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function subscribeNever() {
  return () => {};
}

function SavedViewTabsState({ allHref, currentHref, onNavigate, storageKey }: SavedViewTabsProps & { storageKey: string | null }) {
  // The views live in this browser's storage, which the server cannot read: the server render and the first
  // client render see nothing, then the stored list appears.
  const stored = useSyncExternalStore(
    subscribeSavedViews,
    () => (storageKey ? window.localStorage.getItem(storageKey) : null),
    () => null
  );
  const mounted = useSyncExternalStore(subscribeNever, () => true, () => false);
  // The demo page has no storage key: its views live only in this component.
  const [demoViews, setDemoViews] = useState<SavedView[]>([]);
  const storedViews = useMemo(() => parseSavedViews(stored), [stored]);
  const views = storageKey ? storedViews : demoViews;
  // Delete is a destructive action, so it asks once before it removes the view.
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const persist = useCallback((next: SavedView[]) => {
    if (!storageKey) {
      setDemoViews(next);
      return;
    }
    window.localStorage.setItem(storageKey, JSON.stringify(next));
    for (const listener of savedViewListeners) listener();
  }, [storageKey]);
  const onSave = useCallback(
    (name: string) => persist(addSavedView(views, { href: currentHref, id: randomId(), name })),
    [persist, views, currentHref]
  );
  const active = activeSavedView(views, currentHref);
  const selectedHref = isAllView(currentHref) ? allHref : (active?.href ?? allHref);

  return (
    <div className="rr-x-saved-views">
      {mounted && views.length > 0 ? (
        <label className="rr-x-view-select">
          <span>View</span>
          <select
            aria-label="View"
            onChange={(event) => onNavigate(event.currentTarget.value)}
            value={selectedHref}
          >
            <option value={allHref}>All records</option>
            {views.map((view) => <option key={view.id} value={view.href}>{view.name}</option>)}
          </select>
          {active && !confirmingDelete ? (
            <button aria-label={`Delete saved view ${active.name}`} onClick={() => setConfirmingDelete(true)} type="button">
              Delete
            </button>
          ) : null}
        </label>
      ) : null}
      {mounted && active && confirmingDelete ? (
        <div className="rr-x-view-confirm">
          <span>{`This removes the saved view “${active.name}” from this browser.`}</span>
          <button
            onClick={() => {
              setConfirmingDelete(false);
              persist(removeSavedView(views, active.id));
            }}
            type="button"
          >
            Delete view
          </button>
          <button onClick={() => setConfirmingDelete(false)} type="button">
            Cancel
          </button>
        </div>
      ) : null}
      {mounted && canSaveCurrentView(views, currentHref) ? <SaveViewAction onSave={onSave} /> : null}
    </div>
  );
}

// ─── ExploreCanvas ────────────────────────────────────────────────

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ExploreCanvas orchestrates the full workbench state; this cell only swaps the shared record identity renderer.
export function ExploreCanvas({
  connectorIcons = {},
  data,
  demoOpen,
  demoState,
  dayOffset = 0,
  dayZone = dayOffset,
  explorePath,
  kindTotal = null,
  order = "newest",
  peekRelationships = null,
  rememberedViewScope,
  recordsBasePath,
}: ExploreCanvasProps) {
  const router = useRouter();

  // ── In-page navigation loading state ──
  // Every server-backed Explore interaction is a soft same-route `router.push`,
  // which does NOT trigger `loading.tsx`. Wrapping the push in `useTransition`
  // gives us `isPending` (true while the server re-renders) to drive the top
  // progress bar, the feed busy/dim, and the Load-more spinner. `pendingKind`
  // records WHICH action started the transition so only the Load-more push spins
  // the Load-more button; everything else only shows the progress bar + dim.
  const [isPending, startTransition] = useTransition();
  const [pendingKind, setPendingKind] = useState<PendingKind>(null);

  // ── Deferred over-time chart band (the ~7s-Explore fix) ──
  // The assembler returns `data.bucketRequest` (the selected source and date scope,
  // or null when suppressed: no source / search / relevance_bounded / no targets) WITHOUT
  // awaiting the call, and we load the band here post-mount (Linear/Vercel "list
  // instant, chart fills in"). Chart loading does not dim or block the feed.
  // The bars are counted in the viewer's zone, so the zone is part of the request and of its key:
  // a changed zone loads a new series instead of showing one cut on another calendar.
  const zone = useViewerTimeZone(dayZone);
  const exploreNow = useExploreNow();
  const { language } = usePersonDate();
  const timeZone = zoneName(zone);
  const bucketRequest = useMemo(
    () => (data.bucketRequest ? { ...data.bucketRequest, timeZone } : null),
    [data.bucketRequest, timeZone]
  );
  const bucketRequestKey = bucketRequest ? JSON.stringify(bucketRequest) : null;
  const chartLoad = useChartLoadState(bucketRequestKey, bucketRequest, loadExploreBuckets);
  const bucketSeries = demoState !== undefined ? data.bucketSeries : chartLoad.status === "loaded" ? chartLoad.series : null;
  const bucketBandPending = demoState === undefined && (chartLoad.status === "pending" || chartLoad.status === "slow");

  const [sourcesSheetOpen, setSourcesSheetOpen] = useState(demoOpen === "data-sources");
  const phoneFilters = useSyncExternalStore(subscribeToFilterViewport, usesPhoneFilters, () => false);

  // The search input holds local text; server tokens commit on Enter, while
  // client-only operators filter live as you type.
  const [draft, setDraft] = useState(data.query);
  const [lastRecordIdSearch, setLastRecordIdSearch] = useState<string | null>(null);
  useEffect(() => setDraft(data.query), [data.query]);

  const [optimisticSelection, setOptimisticSelectionState] = useState({
    connectionIds: data.selectedConnectionIds,
    excludeConnectionIds: data.excludeConnectionIds,
    excludeStreams: data.excludeStreams,
    streams: data.selectedStreams,
  });
  const optimisticSelectionRef = useRef(optimisticSelection);
  useEffect(() => {
    const next = {
      connectionIds: data.selectedConnectionIds,
      excludeConnectionIds: data.excludeConnectionIds,
      excludeStreams: data.excludeStreams,
      streams: data.selectedStreams,
    };
    optimisticSelectionRef.current = next;
    setOptimisticSelectionState(next);
  }, [data.selectedConnectionIds, data.selectedStreams, data.excludeConnectionIds, data.excludeStreams]);
  const setOptimisticSelection = useCallback(
    (next: {
      connectionIds: string[];
      streams: string[];
      excludeConnectionIds: string[];
      excludeStreams: string[];
    }) => {
      optimisticSelectionRef.current = next;
      setOptimisticSelectionState(next);
    },
    []
  );
  const selectedConnectionIds = optimisticSelection.connectionIds;
  const selectedStreams = optimisticSelection.streams;
  const { excludeConnectionIds } = optimisticSelection;
  const { excludeStreams } = optimisticSelection;

  const parsed = useMemo(() => parseQuery(draft), [draft]);
  const committedParsed = useMemo(() => parseQuery(data.query), [data.query]);

  // ── Canonical-date normalization on the URL/SSR/reload path ──
  // The in-app commit path lifts `before:`/`after:` into the canonical (since, until)
  // window before navigating. But a URL-direct `?q=after:2026-01-01`, a shared link, or
  // a reload arrives with the operator still living in `data.query` — and the SSR
  // assembler derives since/until ONLY from `params.since`/`params.until`, so the typed
  // window would NOT apply and the date would lie ("Any time" Date chip beside the raw
  // query). Normalize on mount: lift the date operators OUT of `data.query` and INTO the
  // canonical window, then `router.replace` to the normalized URL (replace, not push, so
  // no un-normalized entry traps the back button). After the replace `data.query` carries
  // no date operator, so this effect no-ops — no loop. (The chip strip already excludes
  // date operators via `chipTokens`, so the single render before this settles is honest.)
  useEffect(() => {
    const href = dateNormalizedHref(explorePath, {
      excludeConnectionIds: data.excludeConnectionIds,
      excludeStreams: data.excludeStreams,
      newestFirst: Boolean(data.wordSearch),
      order,
      peek: data.peek ? explorerPeekParam(data.peek) : undefined,
      query: data.query,
      selectedConnectionIds: data.selectedConnectionIds,
      selectedStreams: data.selectedStreams,
      since: data.since,
      timeZone,
      until: data.until,
    });
    if (href !== null) {
      // Replace (not push) so the un-normalized URL never traps the back button.
      router.replace(rememberedSavedViewHref(href, rememberedViewScope));
    }
  }, [
    data.query,
    data.selectedConnectionIds,
    data.excludeConnectionIds,
    data.selectedStreams,
    data.excludeStreams,
    data.since,
    data.until,
    data.peek,
    data.wordSearch,
    explorePath,
    order,
    rememberedViewScope,
    router,
    timeZone,
  ]);

  // Server exact-filterable field names (declared `field_capabilities`). A
  // `field:value` over one of these was applied by the server, so it is excluded
  // from the client-side post-filter and rendered as a real param in the
  // compiled line.
  const serverFilterableFields = useMemo(
    () => new Set(data.serverFilterableFields.map((f) => f.toLowerCase())),
    [data.serverFilterableFields]
  );

  // Server-backed slice of the feed is already scoped by the SSR fetch
  // (selected connections, streams, since/until, free-text q, and declared
  // exact-match filters). Only server-inexpressible operators narrow further.
  // `data.feed` is already in the requested server order. "Oldest" must be a
  // server ascending keyset page, not a client reversal of the loaded window.
  const visibleFeed = useMemo(
    () => data.feed.filter((e) => isMixedFeedRow(e, selectedStreams) && passesClientFilter(e, parsed, serverFilterableFields)),
    [data.feed, parsed, serverFilterableFields, selectedStreams]
  );

  const showTimeSort = canShowTimeSort(data);

  // Stream facet: instance-true when exactly one connection is selected. Still
  // used by the record-id jump (open directly when scoped to one connection).
  const scopedConnection = useMemo(() => {
    if (selectedConnectionIds.length !== 1) {
      return null;
    }
    return data.connections.find((c) => c.connectionId === selectedConnectionIds[0]) ?? null;
  }, [data.connections, selectedConnectionIds]);

  // Source-grouped stream facets with honest per-source loaded counts (W4). The
  // client predicate is passed in so the pure helper stays React-free; every
  // count is "loaded rows for THIS source", never a global stream tally.
  const streamGroups = useMemo(
    () =>
      computeSourceGroupedStreamFacets({
        connections: data.connections,
        excludeStreams,
        feed: data.feed,
        passes: (e) => passesClientFilter(e, parsed, serverFilterableFields),
        selectedConnectionIds,
        selectedStreams,
      }),
    [
      data.feed,
      data.connections,
      parsed,
      serverFilterableFields,
      selectedConnectionIds,
      selectedStreams,
      excludeStreams,
    ]
  );

  // Stream typeahead suggestions: the distinct stream names present in the loaded
  // window (deduped across sources), so typing `stream:` still autocompletes.
  const streamSuggestions = useMemo(() => {
    const seen = new Set<string>();
    for (const g of streamGroups) {
      for (const s of g.streams) {
        seen.add(s.stream);
      }
    }
    return [...seen];
  }, [streamGroups]);

  const streamCountsMap = useMemo<ReadonlyMap<string, number>>(() => {
    const m = new Map<string, number>();
    for (const g of streamGroups) {
      for (const s of g.streams) {
        // Accumulate across sources — a stream named "transactions" shared
        // across two connections contributes both counts to the total.
        m.set(s.stream, (m.get(s.stream) ?? 0) + s.loadedCount);
      }
    }
    return m;
  }, [streamGroups]);

  // ── Navigation (server-backed state lives in the URL) ──
  // The current URL state passed to the pure href builder. Selection comes from
  // the optimistic ref so rapid facet toggles compose before the SSR round-trip.
  const navigate = useCallback(
    // `kind` records which action this navigation is (Load-more vs everything
    // else) so the Load-more spinner shows only for a Load-more push. The
    // optimistic selection ref is read synchronously BEFORE startTransition so
    // rapid facet toggles still compose exactly as before (unchanged behavior).
    (opts: NavigateOpts, kind: PendingKind = "navigation") => {
      const href = buildNavigateHref(
        explorePath,
        {
          connectionIds: optimisticSelectionRef.current.connectionIds,
          cursorTrail: data.cursorTrail,
          excludeConnectionIds: optimisticSelectionRef.current.excludeConnectionIds,
          excludeStreams: optimisticSelectionRef.current.excludeStreams,
          newestFirst: Boolean(data.wordSearch),
          order,
          query: data.query,
          since: data.since,
          snapshotAnchor: data.snapshotAnchor,
          streams: optimisticSelectionRef.current.streams,
          until: data.until,
          upcomingTrail: data.upcomingTrail,
        },
        opts
      );
      setPendingKind(kind);
      // A soft same-route push does not fire loading.tsx; the transition gives us
      // `isPending` for the in-page loading affordances while the server re-renders.
      // More results on the same screen are the same place in the history.
      const go = opts.replaceCursor ? router.replace : router.push;
      startTransition(() => go(rememberedSavedViewHref(href, rememberedViewScope), { scroll: !opts.replaceCursor }));
    },
    [
      router,
      explorePath,
      data.query,
      data.since,
      data.until,
      data.snapshotAnchor,
      data.cursorTrail,
      data.upcomingTrail,
      data.wordSearch,
      order,
      rememberedViewScope,
    ]
  );

  const searchingBack = useSearchBack({
    onFound: (cursor, screen) => navigate(screen === "new" ? { appendCursor: cursor } : { replaceCursor: cursor }, "loadmore"),
    step: (cursor, read) =>
      searchBackStep({
        connectionIds: data.selectedConnectionIds,
        cursor,
        excludeConnectionIds: data.excludeConnectionIds,
        excludeStreams: data.excludeStreams,
        read,
        streams: data.selectedStreams,
        words: data.query,
      }),
    words: data.wordSearch ?? null,
  });
  const searchedBackTo = searchingBack.backTo ?? data.wordSearch?.searchedBackTo;

  const toggleConnection = useCallback(
    (connectionId: string) => {
      const cur = optimisticSelectionRef.current;
      const next = {
        connectionIds: toggleIdSelection(cur.connectionIds, connectionId),
        // Including a connection clears any exclusion of the same id (a connection
        // can't be both "only this" and "not this") and clears stream exclusions
        // since the stream facet rescopes when the connection set changes.
        excludeConnectionIds: cur.excludeConnectionIds.filter((id) => id !== connectionId),
        excludeStreams: [],
        streams: [],
      };
      setOptimisticSelection(next);
      navigate({
        connectionIds: next.connectionIds,
        excludeConnectionIds: next.excludeConnectionIds,
        excludeStreams: next.excludeStreams,
        streams: next.streams,
      });
    },
    [navigate, setOptimisticSelection]
  );

  const toggleExcludeConnection = useCallback(
    (connectionId: string) => {
      const cur = optimisticSelectionRef.current;
      const next = {
        // Excluding a connection clears its inclusion (mutually exclusive per id).
        connectionIds: cur.connectionIds.filter((id) => id !== connectionId),
        excludeConnectionIds: toggleIdSelection(cur.excludeConnectionIds, connectionId),
        excludeStreams: cur.excludeStreams,
        streams: cur.streams,
      };
      setOptimisticSelection(next);
      navigate({
        connectionIds: next.connectionIds,
        excludeConnectionIds: next.excludeConnectionIds,
      });
    },
    [navigate, setOptimisticSelection]
  );

  const toggleStream = useCallback(
    (stream: string) => {
      const cur = optimisticSelectionRef.current;
      const next = {
        connectionIds: cur.connectionIds,
        excludeConnectionIds: cur.excludeConnectionIds,
        excludeStreams: cur.excludeStreams.filter((s) => s !== stream),
        streams: toggleIdSelection(cur.streams, stream),
      };
      setOptimisticSelection(next);
      navigate({ excludeStreams: next.excludeStreams, streams: next.streams });
    },
    [navigate, setOptimisticSelection]
  );

  const toggleExcludeStream = useCallback(
    (stream: string) => {
      const cur = optimisticSelectionRef.current;
      const next = {
        connectionIds: cur.connectionIds,
        excludeConnectionIds: cur.excludeConnectionIds,
        excludeStreams: toggleIdSelection(cur.excludeStreams, stream),
        streams: cur.streams.filter((s) => s !== stream),
      };
      setOptimisticSelection(next);
      navigate({ excludeStreams: next.excludeStreams, streams: next.streams });
    },
    [navigate, setOptimisticSelection]
  );

  const commitQuery = useCallback(() => {
    // Lift typed date operators (after:/before:) OUT of the free text and INTO the ONE
    // canonical date window FIRST, so a typed `after:2026-01-01` IMMEDIATELY becomes the
    // single Date chip — never a separate token chip beside it (the canonical-date-object
    // guarantee). Last-write-wins: a typed endpoint REPLACES the current since/until.
    const dateLift = liftDateTokens(draft);
    // Resolve the typed date endpoints into the canonical (since, until) nav delta
    // (one tested module-scope helper; only typed endpoints override, last-write-wins).
    const dateNav = dateNavFromLift(dateLift.after, dateLift.before, timeZone);
    // Then lift con:/-con:/stream:/-stream: operators OUT of the (date-stripped) free text
    // and INTO the facet include/exclude state, so the TYPED operator produces the SAME
    // canonical query as the chip (the recent-lens feed scopes by facet params, not by a
    // literal `q` string). Other operators / free text stay in the query.
    const lift = liftFacetTokens(dateLift.rest);
    if (liftHasNoFacets(lift)) {
      setDraft(lift.rest);
      navigate({ query: lift.rest, ...dateNav });
      return;
    }
    const next = composeFacetSelection(optimisticSelectionRef.current, lift, data.connections);
    setOptimisticSelection(next);
    setDraft(lift.rest);
    navigate({
      connectionIds: next.connectionIds,
      excludeConnectionIds: next.excludeConnectionIds,
      excludeStreams: next.excludeStreams,
      query: lift.rest,
      streams: next.streams,
      ...dateNav,
    });
  }, [draft, navigate, data.connections, setOptimisticSelection]);

  // The ONE date-window writer (shared by the Date popover's Custom Apply AND the
  // over-time chart's brush — no new param, no parallel range state). A PRESET
  // ("today"/"7d"/"30d"/"all") is a sliding/open window: `since` from the relative
  // range, `until` cleared. A CUSTOM `{since, until}` is a fixed/anchored window:
  // it writes both endpoints VERBATIM (resolved at the edge by `resolveCustomRange`
  // into honest local-day ISO boundaries) — it must NOT hard-clear `until`, or the
  // custom range could never be set (the old bug).
  const setRange = useCallback(
    (range: ExploreRange | { since: string; until: string }) => navigate(rangeNav(range, timeZone)),
    [navigate, timeZone]
  );

  // The Date chip's × — clear the window back to "Any time" (drop since + until).
  const clearRange = useCallback(() => navigate({ since: "", until: "" }), [navigate]);

  const setOrder = useCallback((next: SortOrder) => navigate({ order: next }), [navigate]);

  const selectRecord = useCallback(
    (entry: ExplorerFeedEntry) => navigate({ peek: explorerPeekParam(entry) }),
    [navigate]
  );

  // Open ESCALATION (desktop): the explicit Open action / Cmd-Ctrl-Enter routes
  // to the FULL record-detail page — a real route change (loading.tsx can fire),
  // DISTINCT from selectRecord's in-place peek (design.md §6, feedback #12). Wrap
  // the push in the transition so the top progress bar reports it like every other
  // in-page navigation.
  const openRecord = useCallback(
    (entry: ExplorerFeedEntry) => {
      setPendingKind("navigation");
      startTransition(() => router.push(buildRecordDetailHref(recordsBasePath, entry)));
    },
    [router, recordsBasePath]
  );

  // Escape from a focused/selected row: drop the peek param (clears selection +
  // closes the inspector) without disturbing the rest of the query state.
  const clearSelection = useCallback(() => navigate({ peek: undefined }), [navigate]);

  // The scope line's control: drop the chosen kinds and sources (and exclusions); keep the search and the dates.
  const clearScope = useCallback(() => {
    const none = { connectionIds: [], excludeConnectionIds: [], excludeStreams: [], streams: [] };
    setOptimisticSelection(none);
    navigate(none);
  }, [navigate, setOptimisticSelection]);

  const clearAll = useCallback(() => {
    setDraft("");
    setPendingKind("navigation");
    startTransition(() => router.push(explorePath));
  }, [router, explorePath]);

  const searchRecordId = useCallback(
    (recordId: string) => {
      setLastRecordIdSearch(recordId);
      setDraft(recordId);
      navigate({ query: recordId, peek: undefined });
    },
    [navigate]
  );

  // ── Keyboard row navigation (↑/↓ from a focused row move the selection) ──
  const moveSelection = useCallback(
    (fromParam: string, direction: -1 | 1) => {
      const fromIndex = visibleFeed.findIndex((entry) => explorerPeekParam(entry) === fromParam);
      const nextIndex = Math.max(0, Math.min(visibleFeed.length - 1, fromIndex + direction));
      const next = visibleFeed[nextIndex];
      if (next) {
        selectRecord(next);
      }
    },
    [visibleFeed, selectRecord]
  );

  // ── Active filter chips ──
  // The active DATE window is rendered by the dedicated Date chip (see `dateLabel`
  // below), NOT as a chip here — one canonical representation, no double render. The
  // token list is passed through `chipTokens`, which DROPS any `before:`/`after:`
  // operator, so a URL-direct `?q=after:X` / shared link / reload can NEVER surface a
  // date as a separate token chip beside the Date chip — even in the single render
  // before the mount-time normalizer redirects to the canonical (since, until) URL.
  const chips = useMemo(
    () =>
      buildFilterChips({
        connections: data.connections,
        excludeConnectionIds,
        excludeStreams,
        navigate,
        query: data.query,
        selectedConnectionIds,
        selectedStreams,
        toggleConnection,
        toggleExcludeConnection,
        toggleExcludeStream,
        toggleStream,
        tokens: chipTokens(committedParsed.tokens),
      }),
    [
      selectedConnectionIds,
      selectedStreams,
      excludeConnectionIds,
      excludeStreams,
      data.connections,
      data.query,
      committedParsed.tokens,
      toggleConnection,
      toggleStream,
      toggleExcludeConnection,
      toggleExcludeStream,
      navigate,
    ]
  );

  // The ONE honest Date-chip phrase, derived purely from the canonical (since, until).
  const dateLabel = useMemo(
    () => dateChipLabel(data.since, data.until, exploreNow, timeZone, language),
    [data.since, data.until, exploreNow, timeZone, language]
  );
  // Reflect the canonical window back into the Custom From/To inputs (resolved range
  // always visible; survives reload) — Primer's "never hide the resolved range" lesson.
  const customInputs = useMemo(
    () => customRangeInputs(data.since, data.until, timeZone),
    [data.since, data.until, timeZone]
  );
  // A window is active iff the chip is not the resting "Any time" — one source of truth
  // for both the phrase and the active treatment / × affordance.
  const dateIsActive = dateLabel !== ANY_TIME_LABEL;

  // Per-burst expand state. Starts collapsed; each burst toggles independently.
  const [expandedBursts, setExpandedBursts] = useState<ReadonlySet<string>>(new Set());
  const toggleBurst = useCallback(
    (key: string) =>
      setExpandedBursts((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      }),
    []
  );

  const selectedPeekParam = data.peek ? explorerPeekParam(data.peek) : null;
  const clientSide =
    hasClientSideTokens(committedParsed, serverFilterableFields) || hasClientSideTokens(parsed, serverFilterableFields);
  const unsupportedFullStreamState = hasUnsupportedFullStreamState(
    clientSide,
    committedParsed.text,
    data.since,
    data.until
  );

  // Active facet-filter count powers the collapsed mobile "Filters (N)" label.
  // Includes BOTH include and exclude selections (both are active scope).
  const activeRange = activeRangeKey({ since: data.since, until: data.until }, exploreNow, timeZone);
  const buildSortHref = (newestFirst: boolean) =>
    rememberedSavedViewHref(
      buildHref(explorePath, {
        connectionIds: selectedConnectionIds,
        excludeConnectionIds,
        excludeStreams,
        newestFirst,
        query: data.query,
        since: data.since,
        streams: selectedStreams,
        until: data.until,
      }),
      rememberedViewScope
    );

  const currentViewHref = useMemo(
    () =>
      buildCurrentViewHref(explorePath, order, {
        connectionIds: selectedConnectionIds,
        excludeConnectionIds,
        excludeStreams,
        newestFirst: Boolean(data.wordSearch),
        peek: data.peek ? explorerPeekParam(data.peek) : undefined,
        query: data.query,
        since: data.since,
        streams: selectedStreams,
        until: data.until,
      }),
    [
      data.peek,
      data.query,
      data.since,
      data.until,
      data.wordSearch,
      explorePath,
      order,
      selectedConnectionIds,
      selectedStreams,
      excludeConnectionIds,
      excludeStreams,
    ]
  );
  // The no-filter "All" saved-view tab target. buildHref with empty opts is the clean
  // base path — the same thing `clearAll`/clearing navigates to, minus cursors/peek.
  const allViewHref = useMemo(() => buildHref(explorePath, {}), [explorePath]);
  // A saved-view tab click navigates to its stored href through the SAME soft transition
  // every other Explore navigation uses, so the in-page loading affordances still fire.
  const navigateToHref = useCallback(
    (href: string) => {
      setPendingKind("navigation");
      startTransition(() => router.push(href));
    },
    [router]
  );
  // Exact total comes ONLY from an exact_window activity summary (a server-true
  // whole-window aggregate). A bounded/search sample never carries it.
  const exactTotal =
    data.activitySummary?.source === "exact_window" && typeof data.activitySummary.total === "number"
      ? data.activitySummary.total
      : null;
  // A server count covers the committed date window. Client-only predicates can narrow
  // the rows as the person types, so neither exact source of counts covers that slice.
  const scopeCount = clientSide ? null : exactTotal;
  const scopeKindTotal = clientSide || data.query.trim() ? null : kindTotal;
  const committedSource = data.selectedConnectionIds.length === 1 ? data.selectedConnectionIds[0] : undefined;
  const sourceTotal = !isPending && committedSource && selectedConnectionIds.length === 1 &&
    selectedConnectionIds[0] === committedSource
    ? scopeCount ?? scopeKindTotal : null;
  const connectionCounts = useMemo<ReadonlyMap<string, number>>(() =>
    committedSource && typeof sourceTotal === "number" ? new Map([[committedSource, sourceTotal]]) : new Map(),
  [committedSource, sourceTotal]);
  const serverExactFilters = useMemo(
    () => committedParsed.fields.filter((field) => serverFilterableFields.has(field.key.toLowerCase())),
    [committedParsed.fields, serverFilterableFields]
  );
  const fullListHref =
    scopedConnection && selectedStreams.length === 1
      ? buildCompleteStreamHref(
          recordsBasePath,
          {
            connectionId: scopedConnection.connectionId,
            connectorId: scopedConnection.connectorId,
            stream: selectedStreams[0] ?? "",
          },
          { exactFilters: serverExactFilters, order }
        )
      : null;
  const fullListScopeNote = unsupportedFullStreamState
    ? "The full list opens every record of this type; text search, date range, and local filters stay in Explore."
    : null;
  const recordIdJumpFeedback = useMemo(() => {
    const needle = lastRecordIdSearch?.trim();
    if (!needle || data.query.trim() !== needle) {
      return null;
    }
    if (visibleFeed.some((entry) => entry.recordId === needle)) {
      return "Exact record ID is in these results.";
    }
    if (visibleFeed.length === 0) {
      return "No exact record ID match. Check the ID or clear a filter.";
    }
    return "No exact ID match in this page; showing text matches for that value.";
  }, [data.query, lastRecordIdSearch, visibleFeed]);

  // "Jump to record" is offered only for a single exact match: the committed search is an id and
  // exactly one record of the whole result set (loaded and upcoming) is that record. A record not
  // loaded yet is reached by the id search on Enter.
  const exactMatchHref = useMemo(() => {
    const id = detectRecordIdJump(draft);
    if (!id || data.query.trim() !== id) {
      return null;
    }
    return exactRecordMatchHref(recordsBasePath, id, [...data.feed, ...data.upcoming]);
  }, [draft, data.query, data.feed, data.upcoming, recordsBasePath]);

  // D2 (review-gated 2026-06-22): the inspector is a 3rd column ONLY when a
  // record is selected/peeked. With no selection the grid is 2-col (rail | feed)
  // and the feed claims the freed width — no reserved-empty 420px inspector (the
  // dead-canvas + query-bar/inspector-overlap root cause). `data.peek != null` is
  // the single source of selection truth (selectedPeekParam derives from it).
  // Empty and failed feed states have no selected record or inspector.
  const feedStateOnly = demoState === "empty" || demoState === "failed" || (visibleFeed.length === 0 && data.upcomingTotal === 0 && !data.peek);
  const hasSelection = !feedStateOnly && data.peek !== null && data.peek !== undefined;
  const filters = (
    <div className="rr-x-rail__body">
      {!feedStateOnly && data.fromSearch && data.query && data.streamDoor ? (
        <StreamDoorLink connectorIcons={connectorIcons} door={data.streamDoor} query={data.query} recordsBasePath={recordsBasePath} />
      ) : null}
      <SavedViewTabs
        allHref={allViewHref}
        currentHref={currentViewHref}
        demo={demoState !== undefined}
        onNavigate={navigateToHref}
      />
      {data.connectionsPageError ? (
        <div className="rr-s-toast" data-tone="error" role="alert">
          <p>{EXPLORE_FAILED_MESSAGE}</p>
          <StateMark tone="attention">{data.connectionsPageError}</StateMark>
          <a href={connectionsFacetRestartHref(explorePath)}>Restart list</a>
        </div>
      ) : (
        <>
          <ConnectionFacets
            connectorIcons={connectorIcons}
            connections={data.connections}
            groups={streamGroups}
            kindTotal={scopeKindTotal}
            sourceTotal={committedSource && sourceTotal !== null ? { connectionId: committedSource, total: sourceTotal } : undefined}
            excluded={excludeConnectionIds}
            onToggle={toggleConnection}
            onToggleExclude={toggleExcludeConnection}
            onToggleStream={toggleStream}
            onToggleExcludeStream={toggleExcludeStream}
            selected={selectedConnectionIds}
          />
          <div className="rr-x-facets__pager">
            {data.connectionsPageIsPaged ? (
              <a className="rr-x-facets__restart" href={connectionsFacetRestartHref(explorePath)}>
                Restart
              </a>
            ) : null}
            {data.connectionsPageHasMore && data.connectionsPageNextCursor ? (
              <a
                className="rr-x-facets__more"
                href={connectionsFacetPageHref(explorePath, data.connectionsPageNextCursor)}
              >
                More data sources →
              </a>
            ) : null}
          </div>
        </>
      )}
    </div>
  );

  const dataSourcesControl = phoneFilters ? (
    <IcDialogTrigger className="rr-x-toolbar-button" type="button">Data sources</IcDialogTrigger>
  ) : (
    // Stands in until the browser has said how wide it is; the style sheet does not draw it where the list is showing.
    <button aria-controls="explore-data-sources" className="rr-x-toolbar-button rr-x-sources-button" type="button">
      Data sources
    </button>
  );

  const canvas = (
    <div className={hasSelection ? "rr-x explore-page has-selection" : "rr-x explore-page"}>
      {/* ── In-page route progress bar ──
          A thin top bar shown while a soft same-route push is in flight (the
          soft push never fires loading.tsx). Token-based, reduced-motion-safe.

          W3/RL4: the top bar is pinned at the canvas top (y:0). For a Load-more
          push the user has scrolled the feed DOWN inside `.rr-content`, so a
          top-y:0 bar is off-screen above them — the documented NProgress
          top-bar anti-pattern (prior art finding 6). The Load-more case carries
          its OWN feedback at the point of attention instead — the button
          spinner + reserved-height skeleton rows at the insertion point — so we
          scope the top bar to NON-Load-more navigations (full-route filter /
          sort / range / search / peek that reset scroll to the top, where the
          top remains visible). `pendingKind !== "loadmore"` is the explicit gate. */}
      <RouteProgress active={isPending && pendingKind !== "loadmore"} />

      {phoneFilters ? (
        <IcDialogPortal keepMounted>
          <IcDialogBackdrop className="rr-x-filter-backdrop" />
          <IcDialogPopup aria-label="Data sources" aria-modal="true" className="explore-page rr-x-filter-sheet">
            {filters}
            {/* P1: sticky close affordance so users aren't trapped in the mobile rail */}
            <div className="rr-x-rail__close">
              <IcDialogClose className="rr-lens" type="button">Close filters ✕</IcDialogClose>
            </div>
          </IcDialogPopup>
        </IcDialogPortal>
      ) : (
        <div className="rr-x-rail">{filters}</div>
      )}

      {/* ── Feed ──
          While any navigation is in flight the region carries aria-busy (so
          assistive tech hears "updating"), but the already-rendered records stay
          at FULL opacity and FULL interactivity — useTransition keeps the current
          UI live, so the owner can keep clicking / peeking / opening records while
          more load. The loading signal is the top progress bar + the Load-more
          control, never a dim/disable on the interactive content. */}
      <div aria-busy={feedAriaBusy(isPending)} className="rr-x-main">
        {/* The rail's "Explore" span (rr-x-views__name) is a view-selector label,
            not a page title — it never renders as an h1. The page's real, visible
            title (the single h1) is the ListPage head around this canvas (page.tsx). */}
        {feedStateOnly ? null : (
          <ExploreScopeLine
            countLine={scopeCount !== null ? exploreCountLine({ exactTotal: scopeCount, pageCount: visibleFeed.length, language }) : null}
            kindTotal={scopeKindTotal}
            onClear={clearScope}
            scopeWords={exploreScopeWords({
              connections: data.connections,
              excludeConnectionIds,
              excludeStreams,
              selectedConnectionIds,
              selectedStreams,
            })}
          />
        )}
        <FeedControls
          activeRange={activeRange}
          chips={chips}
          connectionCounts={connectionCounts}
          connections={data.connections}
          currentViewHref={currentViewHref}
          fullListHref={fullListHref}
          fullListScopeNote={fullListScopeNote}
          customInputs={customInputs}
          timeZone={timeZone}
          dateIsActive={dateIsActive}
          dateLabel={dateLabel}
          draft={draft}
          exactMatchHref={exactMatchHref}
          onClearAll={clearAll}
          onClearRange={clearRange}
          onCommitQuery={commitQuery}
          onDraftChange={setDraft}
          onSearchRecordId={searchRecordId}
          onSetOrder={setOrder}
          onSetRange={setRange}
          onToggleConnection={toggleConnection}
          onToggleStream={toggleStream}
          order={order}
          recordIdJumpFeedback={recordIdJumpFeedback}
          recordsBasePath={recordsBasePath}
          scopedConnection={scopedConnection}
          selectedConnectionIds={selectedConnectionIds}
          selectedStream={selectedStreams.length === 1 ? (selectedStreams[0] ?? null) : null}
          selectedStreams={selectedStreams}
          dataSourcesControl={dataSourcesControl}
          dateInitiallyOpen={demoOpen === "date"}
          showTimeSort={showTimeSort}
          streamCounts={streamCountsMap}
          streamSuggestions={streamSuggestions}
          // An empty view still explains a restart or kinds omitted by a date range.
          warnings={feedStateOnly ? data.warnings.filter((warning) => ["explore_restarted", "time_range_undated_kinds", "time_range_unfilterable_kinds"].includes(warning.code)) : data.warnings}
        />

        {/* ── Descriptor-driven search header ── */}
        {!feedStateOnly && data.fromSearch && data.query && (visibleFeed.length > 0 || data.wordSearch) ? (
          <SearchHeader buildSortHref={buildSortHref} data={data} shown={visibleFeed.length} />
        ) : null}

        {/* The redundant feed-level read-request disclosure was REMOVED (feedback
            #3): "copy view link" (the single share affordance, in FeedControls)
            already lets the owner reproduce this exact scoped view, and the
            per-record request stays in the record inspector. Two controls
            surfacing the same read is noise; one share path is the contract
            (design.md §6, wireframe A). */}

        {/* ── "N new" pill ──
            Only on the non-search feed when the assembler detected records that
            arrived after the current snapshot anchor. Clicking refreshes to the
            live head (drops anchor + cursor). We do NOT auto-insert rows. */}
        {!(feedStateOnly || data.fromSearch) && data.newSinceAnchor !== null && data.newSinceAnchor > 0 ? (
          <button className="rr-x-new-pill" onClick={() => navigate({ clearCursor: true })} type="button">
            {newRecordsBadge(data.newSinceAnchor)} new
          </button>
        ) : null}

        {/* ── Over-time volume band (brush → the ONE canonical (since,until)) ──
            Rendered above the day-grouped feed, only when the set-descriptor has
            an honest exhaustive time-distribution (suppressed over a
            relevance_bounded search). Bars are TRUE per-bucket totals from the
            server aggregate; the brush writes the same widened setRange the Date
            controls use, and the shaded overlay derives purely from since/until.

            The band is now loaded post-mount (deferred off first paint — the 3.6s
            aggregate no longer blocks the feed). While it loads we hold a calm
            height-matched skeleton so the feed never jumps; when `bucketRequest`
            is null (search / relevance_bounded / no targets) we render nothing,
            exactly the prior suppression contract. */}
        {!feedStateOnly && bucketSeries ? (
          <OverTimeChart
            descriptorKind={data.descriptor.kind}
            onSelectRange={setRange}
            series={bucketSeries}
            since={data.since}
            timeZone={timeZone}
            until={data.until}
          />
        ) : null}
        {/* Keep the band height while the current scope loads. */}
        {!feedStateOnly && bucketBandPending ? <ChartSkeleton /> : null}
        {!feedStateOnly && demoState === undefined ? <ChartLoadNotice status={chartLoad.status} retry={chartLoad.retry} /> : null}

        <FeedBody
          chips={chips}
          chipsPresent={chips.length > 0}
          connectorIcons={connectorIcons}
          dayOffset={dayOffset}
          dayZone={zone}
          data={data}
          demoState={demoState}
          rememberedViewScope={rememberedViewScope}
          expandedBursts={expandedBursts}
          explorePath={explorePath}
          isPending={isPending}
          onClearAll={clearAll}
          onClearSelection={clearSelection}
          onLoadMore={(cursor) => {
            // Recent merged-timeline lens ACCUMULATES: append the next_cursor to
            // the trail so prior pages stay visible (the "records above disappear"
            // fix). The lexical search lens (keyword_pageable) is an honest pager,
            // so it keeps single-cursor paging. Tagged "loadmore" so only the
            // Load-more button shows its inline spinner while this push is in flight.
            if (data.wordSearch) {
              searchingBack.next();
            } else if (data.descriptor.kind === "complete_chronological") {
              navigate(cursor ? { appendCursor: cursor } : {}, "loadmore");
            } else {
              navigate({ cursor: cursor ?? undefined }, "loadmore");
            }
          }}
          onLoadMoreUpcoming={(cursor) => {
            // Walk the Upcoming (future) projection one page further: append the
            // upcoming_next_cursor to the `ucursors` trail so revealed future records
            // stay visible (count==reachability). Tagged "loadmore" for the spinner.
            if (cursor) {
              navigate({ appendUpcomingCursor: cursor }, "loadmore");
            }
          }}
          onMoveSelection={moveSelection}
          onOpenRecord={openRecord}
          onSelectRecord={selectRecord}
          onToggleBurst={toggleBurst}
          pendingKind={pendingKind}
          recordsBasePath={recordsBasePath}
          searchBackPhase={searchingBack.phase}
          selectedPeekParam={selectedPeekParam}
          visibleFeed={visibleFeed}
        />
        {!feedStateOnly && data.wordSearch ? (
          <SearchBackNotice
            backTo={searchedBackTo ? personMonth(searchedBackTo, timeZone, language) : ""}
            onResume={searchingBack.resume}
            onStop={searchingBack.stop}
            phase={searchingBack.phase}
          />
        ) : null}
        {!feedStateOnly && data.wordSearch && !data.wordSearch.hasMore ? (
          <p className="rr-g-second">Records without a date are only in Best match.</p>
        ) : null}
      </div>

      {/* ── Record inspector (shared) ── */}
      <RecordInspector
        language={language}
        record={feedStateOnly ? null : data.peek}
        recordHref={!feedStateOnly && data.peek?.readUrl ? buildRecordDetailHref(recordsBasePath, data.peek) : null}
        relationships={peekRelationships}
        streamRecordsHref={!feedStateOnly && data.peek?.readUrl ? buildStreamRecordsHref(recordsBasePath, data.peek) : null}
      />
    </div>
  );

  return (
    <IcDialog modal open={phoneFilters && sourcesSheetOpen} onOpenChange={setSourcesSheetOpen}>
      {canvas}
    </IcDialog>
  );
}
