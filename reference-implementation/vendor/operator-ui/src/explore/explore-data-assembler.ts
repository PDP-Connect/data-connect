// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { storedTimeSortKey } from "@pdpp/display/date-words";
import { attachmentFields, type DeclaredAttachment, isArchivedSource, judgedRecordTextFields } from "@pdpp/display";
import { dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import { type ChildTitleSource, streamBelongsTo, streamFeedRole, streamTitleFromChild, type FeedRole } from "@pdpp/connector-protocol";

import {
  actorRelationTarget,
  buildRecordPreview,
  classifyRecordKind,
  declaredActorValues,
  type DeclaredFieldRoles,
  type DeclaredFieldTypes,
  EMPTY_DECLARED_FIELD_ROLES,
  type FieldRole,
  fieldForRole,
  connectionPresentationNames,
  sourceAccountLabels,
  sourceConnectionDisplayName,
  formatConnectionDisplayName,
  humanizeFieldLabel,
  humanRecordTitle,
  nullableTimeField,
  parseFieldRole,
  parseTimestampValue,
  streamSingularLabel,
  type StreamManifestEntry,
  type SourcePresentationName,
} from "@pdpp/display";
import { validateListEnvelope } from "@pdpp/list-envelope";
/**
 * Shared Explorer data assembly, parameterized by a DashboardDataSource adapter.
 *
 * Both the live /explore route (liveDashboardDataSource) and /sandbox/explore
 * (mock-owner, sandboxDashboardDataSource) call assembleExplorerData. The live
 * page additionally handles auth and ReferenceServerUnreachableError boundaries;
 * the sandbox page supplies SANDBOX_RS_EXAMPLE_BASE as the rsBaseUrl config.
 *
 * No protocol semantics live here — this module only drives the read methods
 * already declared on DashboardDataSource.
 */
import {
  buildBlobAffordance,
  buildPeekFields,
  type ExploreBucketRequest,
  type ExplorerConnectionFacet,
  type ExplorerFeedEntry,
  type ExplorerFieldCapability,
  type ExplorerLens,
  type ExplorerPeekData,
  type ExplorerStreamDoor,
  type ExplorerStreamSeeAllLink,
  type ExplorerWarning,
  exactWindowSummaryText,
  parseExplorerPeekParam,
  type RecordsExplorerData,
} from "../components/views/records-explorer-view.tsx";
import { type ExplorerWordSearch, hasFieldCapabilities, isFieldGranted, omitWithheldFields } from "../components/views/explorer-utils.ts";
import type { DashboardDataSource } from "../lib/data-source.ts";
import { readRelatedActorNames } from "../lib/related-actor-names.ts";
import type { ExploreTimelinePage, RefConnectorIdentitySummary } from "../lib/ref-client.ts";
import type {
  RecordsPage,
  RecordsWindowMeta,
  SearchRecallMeta,
  SearchResultPage,
  SearchScope,
  StreamMetadata,
} from "../lib/rs-client.ts";
import {
  declaredEventTimeField,
  lookupSearchTimestampMetadata,
  pickSearchDisplayTimestamp,
  recordEventTime,
  type SearchTimestampMetadata,
  searchTimestampMetadataKey,
} from "../lib/search-record-timestamps.ts";
import { chartIsVisible } from "./over-time-chart.ts";
import { buildPeekReadUrl, RECORD_ADDRESS_UNAVAILABLE } from "./peek-read-url.ts";
import { attributeSearchHit, shouldIncludeSearchHit } from "./search-hit-attribution.ts";
import type { SetDescriptor } from "./set-descriptor.ts";
import { firstDayStartingAtOrAfter, isRealCalendarDay, startOfZoneDayMs, zoneRangeBoundMs } from "./zone-day.ts";
import { compareNames } from "@pdpp/display/plain-words";

// Recent-lens bound. The empty-query feed is a single merged-timeline endpoint
// call (listExploreTimeline) capped at FEED_TOTAL_CAP for a cheap first paint;
// the old per-stream fan-out caps were removed with that fan-out.
export const FEED_TOTAL_CAP = 32;
// The Upcoming (future) set is BOUNDED — its count is exact precisely because it is
// cheap to count, so it is cheap to fetch. "Load more upcoming" therefore loads a
// LARGE page (the operation's max) so ONE click reveals the whole set in the common
// case (e.g. 188 YNAB future month_categories), instead of dripping 32 at a time.
// Only a truly huge future set (> this) needs a second click.
const UPCOMING_PAGE_LIMIT = 500;
const TIME_RANGE_RECORDS_PER_STREAM = 50;
const TIME_RANGE_TOTAL_CAP = 500;
/** Pages of a date window read from one source before the page says the window was cut short. */
const TIME_RANGE_MAX_PAGES_PER_STREAM = 10;
/**
 * What one date-window request may spend across all its sources: how many sources are read at once, and one deadline
 * for the whole request. A source not finished by then is reported as cut; the sources that finished are kept.
 * Exported so a test can shrink them.
 */
export const TIME_RANGE_LIMITS = { concurrency: 4, deadlineMs: 10_000 };
const SEARCH_PAGE_LIMIT = 25;
/** Shared empty set: the no-op default for the optional exclusion filter. */
const EMPTY_SET: ReadonlySet<string> = new Set<string>();

// ─── Composite fan-out cursor (P3 merged-timeline integration point) ──────────
//
// The merged-timeline endpoint's `next_cursor` is OPAQUE: the assembler and canvas
// pass it back verbatim and never parse it. (The reference returns a short
// server-side handle backing a composite per-partition payload; the assembler does
// not depend on that form.) The canvas URL contract (`cursor` param) and the "N new"
// pill semantics are unchanged regardless of the cursor's internal encoding.

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== "string" || v.length === 0 || seen.has(v)) {
      continue;
    }
    seen.add(v);
    out.push(v);
  }
  return out;
}

// Lexical search hits carry `<mark>…</mark>` highlight markup in snippet.text.
// The feed renders the snippet as plain React text (no dangerouslySetInnerHTML —
// guarded), so raw markup would surface as literal "<mark>…</mark>" in the row.
// Strip the highlight tags and decode the handful of entities the markup wrapper
// can introduce, leaving clean human text. (A semantic highlight model can be
// reintroduced later; this just stops the raw-tag leak.)
export function plainSnippetText(text: string): string {
  return text
    .replace(/<\/?mark>/gi, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** One run of a search snippet: `marked` runs are the matched terms (rendered bold). */
export interface SnippetSegment {
  marked: boolean;
  text: string;
}

// Decode the handful of entities the highlight wrapper can introduce. Same set as
// plainSnippetText; kept inline so this stays a self-contained pure helper.
function decodeSnippetEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Parse a lexical-search snippet (`…<mark>term</mark>…`) into ordered segments, so the
 * matched terms can be rendered BOLD as real React elements — NEVER via
 * dangerouslySetInnerHTML (XSS-safe). The marks are the server's honest match highlight;
 * decoding happens per segment. Non-marked text and marked text interleave in order.
 * Returns a single non-marked segment when there is no <mark> markup.
 */
export function snippetSegments(text: string): readonly SnippetSegment[] {
  const segments: SnippetSegment[] = [];
  const re = /<mark>([\s\S]*?)<\/mark>/gi;
  let lastIndex = 0;
  let m: RegExpExecArray | null = re.exec(text);
  while (m !== null) {
    if (m.index > lastIndex) {
      segments.push({ marked: false, text: decodeSnippetEntities(text.slice(lastIndex, m.index)) });
    }
    segments.push({ marked: true, text: decodeSnippetEntities(m[1] ?? "") });
    lastIndex = m.index + m[0].length;
    m = re.exec(text);
  }
  if (lastIndex < text.length) {
    segments.push({ marked: false, text: decodeSnippetEntities(text.slice(lastIndex)) });
  }
  return segments.filter((s) => s.text.length > 0);
}

function asStringArray(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string" && v.length > 0);
  }
  if (typeof value === "string" && value.length > 0) {
    return [value];
  }
  return [];
}

/**
 * Parse the recent-lens accumulating cursor TRAIL from the `cursors` param. Each
 * value is comma-joined (mirroring the per-stream pager), so split and drop empties.
 * Empty result = first page.
 */
function parseCursorTrail(value: string | string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of asStringArray(value)) {
    for (const cursor of raw.split(",")) {
      if (cursor.length > 0) {
        out.push(cursor);
      }
    }
  }
  return out;
}

/**
 * Explore's whole connector-summary consumption is the `identity_inventory`
 * profile's pinned field set (Fable ruling §8, R8.1/R8.4: the facet pager,
 * exact-selection lookup, and peek path all read only identity + `streams`,
 * never a health/evidence/run/schedule/runtime field — see the sweep gate
 * grep in the OpenSpec scenario delta). `toConnectionFacet(identityRow)`
 * is therefore already provably equal to what it would compute from a full
 * `ConnectorSummary`/`RefConnectorSummary` row for the same connection: both
 * carry identical values for every field this function reads.
 */
function toConnectionFacet(summary: RefConnectorIdentitySummary, name: SourcePresentationName | undefined): ExplorerConnectionFacet {
  return {
    connectionId: summary.connection_id,
    connectorId: summary.connector_id,
    displayName: name?.line ?? "Data source",
    ...(name?.listLabel ? { sourceAccount: { name: name.title, account: name.listLabel } } : {}),
    // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
    streams: [...(summary.streams ?? [])].sort(),
  };
}

function connectorSummaryDisplayName(summary: TimelineSource): string {
  return sourceConnectionDisplayName(summary);
}

function summaryByConnectionId(
  summaries: readonly RefConnectorIdentitySummary[]
): Map<string, RefConnectorIdentitySummary> {
  const map = new Map<string, RefConnectorIdentitySummary>();
  for (const s of summaries) {
    map.set(s.connection_id, s);
  }
  return map;
}

/**
 * Fetch the EXACT summary for every `?connection=` selection via the scoped
 * `connectionRouteId` lookup (a 0-or-1 list per id), independent of whatever
 * facet page the rail happens to be showing. The one bounded facet page
 * (`summaries`) is paged for the SIDEBAR's list of pageable options — it is
 * not a reliable source for "does this selected connection still exist,"
 * because paging the rail forward/back is unrelated navigation that must
 * never change which records a `?connection=` filter matches. Without this,
 * a selected connection living on facet page 2 while the rail shows page 1
 * (or vice versa) makes `filteredSummaries` empty and silently drops every
 * record for a connection that genuinely exists.
 */
/** The one read that returns a connection's exact facts by its id (a 0-or-1 list). */
type ExactConnectionReader = {
  listConnectorSummaries: (options: { connectionRouteId: string; profile: "identity_inventory" }) => Promise<{ data: readonly RefConnectorIdentitySummary[] }>;
};

async function resolveExactSelectedSummaries(
  selectedConnectionIds: readonly string[],
  dataSource: ExactConnectionReader
): Promise<RefConnectorIdentitySummary[]> {
  if (selectedConnectionIds.length === 0) {
    return [];
  }
  const pages = await Promise.all(
    selectedConnectionIds.map((connectionRouteId) =>
      dataSource.listConnectorSummaries({ connectionRouteId, profile: "identity_inventory" })
    )
  );
  return pages.flatMap((page) => page.data);
}

/**
 * Envelope validation for the facet rail's ONE bounded connector-summary
 * page — `@pdpp/list-envelope`'s shared validator (the same one the console
 * pager, CLI, and live-audit script use) enforces the strict envelope shape
 * (`object: "list"`, array `data`, boolean `has_more`, coherent trimmed
 * continuation).
 *
 * IMMEDIATE SELF-LOOP REJECTION ONLY: a `next_cursor` equal to the cursor
 * that produced it is rejected. This module does NOT track cross-request
 * cycle history (no session store, no `nav` token) — see
 * `connector-summary-page.tsx`'s module doc (apps/console) for the full
 * boundary rationale: this is an interactive UI talking to our own
 * authenticated backend over a signed, monotonic keyset cursor contract, not
 * an untrusted channel that needs a client-held cryptographic session to
 * defend. A prior revision's `explore-facet-navigation-session.ts`
 * (a `globalThis` map keyed by a caller-supplied `nav` token) was rejected
 * by an independent gate review: it accepted any token with no
 * format/signature/expiry/owner binding, so it was both unbounded (an
 * attacker or just many bookmarked links could grow the map forever) and
 * defeated by a forged fresh token per request (which reintroduces the very
 * non-adjacent-cycle blind spot it existed to close). It has been deleted,
 * not hardened — hardening it into an HMAC-signed session token would solve
 * a forgery problem this surface doesn't have, at the cost of exactly the
 * unbounded-memory/forgery surface the gate found.
 *
 * Either rejection surfaces as an explicit restart affordance via
 * `connectionsPageError` — never silently treated as "no more pages."
 */
function validateFacetPageEnvelope<T>(
  requestedCursor: string | undefined,
  response: { data: unknown; has_more: unknown; next_cursor?: unknown; object: unknown }
): { error: string | null; hasMore: boolean; items: T[]; nextCursor: string | undefined } {
  const validation = validateListEnvelope<T>(response);
  if (validation.kind === "invalid") {
    return {
      error: `The server returned a malformed connections page (${validation.reason}). Please restart from page 1.`,
      hasMore: false,
      items: [],
      nextCursor: undefined,
    };
  }
  if (validation.nextCursor && validation.nextCursor === requestedCursor) {
    return {
      error:
        "The server returned a continuation that loops back to this same connections page. Please restart from page 1.",
      hasMore: false,
      items: [],
      nextCursor: undefined,
    };
  }
  return { error: null, hasMore: validation.hasMore, items: [...validation.data], nextCursor: validation.nextCursor };
}

const BARE_CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
  if (!value) {
    return false;
  }
  // A bare day must exist: Date.parse rolls "2026-02-30" into March, which would silently move the window.
  if (BARE_CALENDAR_DAY.test(value) && !isRealCalendarDay(value)) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * Owner-facing source label for a peek-read failure. Falls back to a generic
 * "this source" when the connection's display name is unknown, so the warning
 * copy never reaches the owner empty or with an internal id.
 */
function peekSourceLabel(connectionDisplayName: string | null): string {
  return connectionDisplayName ?? "this source";
}

// ─── Fan-in failure classification ────────────────────────────────
//
// A per-stream read can fail for two very different reasons:
//
//   • EXPECTED-PERMANENT — the connection is revoked/inactive, the grant
//     doesn't cover the stream, or the stream was dropped from the manifest
//     (404). A revoked connection simply has no live records to read; this is
//     a normal steady state, not an error the owner must act on. These are
//     summarized into ONE humane "partial view" warning — never spilled as
//     raw RS envelopes into the reading room.
//
//   • UNEXPECTED — a real server fault (5xx) or anything we can't recognize.
//     These keep a terse diagnostic so a genuine outage stays visible, but
//     still never dump the raw JSON envelope.
//
// Classification is duck-typed off the error MESSAGE so this package stays
// decoupled from the console's ResourceServerHttpError class. The live RS
// error message embeds the JSON envelope (`{"error":{"code":...}}`) plus an
// HTTP status (`failed (4xx)`), which is the honest signal we match on.

export interface FanInFailure {
  connectionName: string;
  /** True for revoked/inactive/not-granted/manifest-dropped reads. */
  expected: boolean;
  /** Short, owner-safe reason ("revoked", "no longer granted", …). */
  reason: string;
  stream: string;
}

const ENVELOPE_CODE_RE = /"code"\s*:\s*"([^"]+)"/;
const HTTP_STATUS_RE = /failed \((\d{3})\)/;

/** Parse an `error.code` out of an embedded RS JSON envelope, if present. */
function envelopeErrorCode(message: string): string | null {
  const match = message.match(ENVELOPE_CODE_RE);
  return match?.[1] ?? null;
}

/** Parse the HTTP status out of a `… failed (404): …` message, if present. */
function httpStatusFromMessage(message: string): number | null {
  const match = message.match(HTTP_STATUS_RE);
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

const EXPECTED_PERMANENT_CODES = new Set([
  "connector_instance_inactive",
  "connection_revoked",
  "grant_not_found",
  "stream_not_granted",
  "not_granted",
  "stream_not_found",
]);

/**
 * Classify a per-stream read failure as expected-permanent (revoked / inactive
 * / not-granted / manifest-dropped) vs unexpected, and derive an owner-safe
 * reason. Never returns the raw envelope.
 */
export function classifyFanInFailure(err: unknown): { expected: boolean; reason: string } {
  const message = describeError(err);
  const code = envelopeErrorCode(message);
  const status = httpStatusFromMessage(message);
  const lower = message.toLowerCase();

  if (code === "connector_instance_inactive" || lower.includes("not active") || lower.includes("is 'revoked'")) {
    return { expected: true, reason: "revoked or inactive" };
  }
  if (code === "stream_not_found" || (status === 404 && !code)) {
    return { expected: true, reason: "no longer available" };
  }
  if (
    (code && EXPECTED_PERMANENT_CODES.has(code)) ||
    status === 403 ||
    lower.includes("not granted") ||
    lower.includes("forbidden")
  ) {
    return { expected: true, reason: "not granted" };
  }
  // Unexpected: keep a terse, envelope-free diagnostic.
  let codePart = "read failed";
  if (code) {
    codePart = code;
  } else if (status) {
    codePart = `HTTP ${status}`;
  }
  return { expected: false, reason: codePart };
}

/**
 * Fold per-stream fan-in failures into at most two warnings — one humane
 * "partial view" summary for expected-permanent failures (revoked/inactive/
 * not-granted) and one terse diagnostic for unexpected faults — instead of one
 * raw-envelope row per failed stream. Stable, deduped `partial_fan_in` codes
 * keep the renderer free of duplicate React keys.
 */
export function summarizeFanInFailures(failures: readonly FanInFailure[]): ExplorerWarning[] {
  if (failures.length === 0) {
    return [];
  }
  const warnings: ExplorerWarning[] = [];
  const expected = failures.filter((f) => f.expected);
  const unexpected = failures.filter((f) => !f.expected);

  if (expected.length > 0) {
    const connections = uniqueStrings(expected.map((f) => f.connectionName));
    const streamWord = expected.length === 1 ? "stream" : "streams";
    const connWord = connections.length === 1 ? "source" : "sources";
    warnings.push({
      code: "partial_fan_in",
      message: `Partial view — ${expected.length} ${streamWord} from ${connections.length} revoked or inactive ${connWord} can't be read (${connections.join(", ")}). Manage them in Sources.`,
    });
  }

  if (unexpected.length > 0) {
    const connections = uniqueStrings(unexpected.map((f) => f.connectionName));
    const streamWord = unexpected.length === 1 ? "stream" : "streams";
    warnings.push({
      code: "partial_fan_in_error",
      message: `Partial view — ${unexpected.length} ${streamWord} from ${connections.join(", ")} didn't answer (${uniqueStrings(unexpected.map((f) => f.reason)).join(", ")}).`,
    });
  }

  return warnings;
}

function parseRecordTimestamp(raw: unknown, timeZone: string): number | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === "number") {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw !== "string") {
    return null;
  }
  const ms = isRealCalendarDay(raw) ? startOfZoneDayMs(raw, timeZone) : Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function isWithinWindow(ms: number, sinceMs: number | null, untilMs: number | null): boolean {
  if (sinceMs !== null && ms < sinceMs) {
    return false;
  }
  return !(untilMs !== null && ms >= untilMs);
}

function recordData(data: unknown): Record<string, unknown> {
  return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
}

interface FeedLoadResult {
  /** Set for a search by words, newest first. */
  wordSearch?: ExplorerWordSearch;
  /**
   * SET-DESCRIPTOR: typed discriminated union declaring the completeness and ordering of
   * this result set. The canvas switches on descriptor.kind to decide what it may claim.
   * A relevance_bounded descriptor structurally prevents a "newest first" or "complete"
   * claim; a complete_chronological descriptor enables both. No ad-hoc flags override this.
   */
  descriptor: SetDescriptor;
  entries: ExplorerFeedEntry[];
  exactWindowComplete: boolean;
  exactWindows: RecordsWindowMeta[];
  fromSearch: boolean;
  hybridUsed: boolean;
  /**
   * Count of records not yet in the feed whose emitted_at > snapshotAnchor.
   * Null on the first page load (no prior anchor to compare).
   */
  newSinceAnchor: number | null;
  /**
   * Composite cursor for the next page of the fan-out feed (recent/time-range lenses).
   * Null for search feeds (use searchNextCursor) or when all partitions are exhausted.
   * INTEGRATION POINT: replace with /v1/explore/records next_cursor when that ships.
   */
  nextCursor: string | null;
  /** True when there are more search results reachable via cursor (lexical mode only). */
  searchHasMore: boolean;
  /** Opaque cursor for the next page of lexical search results; null when not applicable. */
  searchNextCursor: string | null;
  /**
   * ISO timestamp of the snapshot anchor for point-in-time stability.
   * Forwarded unchanged across pages so scroll position stays stable.
   */
  snapshotAnchor: string | null;
  /** Per-source escape door, populated when all hits come from one connection+stream. */
  streamDoor: ExplorerStreamDoor | null;
  /**
   * Escape ramps for streams that are bounded/truncated. For each stream with has_more=true
   * or whose entries are cut by the merge cap, carries the identity + exact total (when known)
   * so the UI can render "Amazon - Orders - 1,183 records - See all" linking to the per-stream
   * page. Empty for search-driven feeds.
   */
  streamSeeAllLinks: ExplorerStreamSeeAllLink[];
  truncated: boolean;
  /**
   * Future-dated records (server's separate Upcoming projection), FORWARD-
   * chronological. Only the recent merged-timeline lens populates this; search/
   * time-range lenses leave it empty (no future/past boundary there). The server
   * OWNS the split — the client renders these as the collapsed "Upcoming" section
   * and never re-derives the boundary.
   */
  upcoming?: ExplorerFeedEntry[];
  /** True when more future records exist beyond the loaded `upcoming` head. */
  upcomingHasMore?: boolean;
  /**
   * Opaque cursor for the NEXT page of Upcoming (future) records (count==
   * reachability: walk the future set to exhaustion, not just a capped head).
   * Null when the future set is fully loaded. From page 1's `upcoming_next_cursor`.
   */
  upcomingNextCursor?: string | null;
  /** True server-side count of ALL future records, for the "N upcoming" pill; null when it is not known. */
  upcomingTotal?: number | null;
  warnings: ExplorerWarning[];
}

interface StreamUiMetadata {
  // Built directly from streamUiMetadataFromManifest's / loadStreamUiMetadata's
  // own `| undefined`-typed parameters (already-optional caller inputs, no
  // re-defaulting), and read only by forwarding into classifyRecordKind's
  // optional parameters (which tolerate `undefined` the same as omission) --
  // never a presence check on this object itself.
  declaredFieldTypes?: DeclaredFieldTypes | undefined;
  fieldCapabilities: ExplorerFieldCapability[];
  fieldNames?: readonly string[] | undefined;
  fieldSchema?: Readonly<Record<string, unknown>>;
}

export function fieldCapabilitiesFromMetadata(metadata: StreamMetadata | null): ExplorerFieldCapability[] {
  const raw = metadata?.field_capabilities;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return [];
  }
  return Object.entries(raw).map(([name, cap]) => {
    const type = typeof cap?.type === "string" && cap.type.length > 0 ? cap.type : undefined;
    // Declared presentation ROLE (field_capabilities[].role), additive + optional.
    const rawRole = (cap as { role?: unknown } | null | undefined)?.role;
    const role = typeof rawRole === "string" && rawRole.length > 0 ? rawRole : undefined;
    const granted = isFieldGranted(cap);
    return {
      granted,
      name,
      ...(type ? { type } : {}),
      ...(role ? { role } : {}),
      ...((cap as {currency?: string})?.currency ? {currency: (cap as {currency: string}).currency} : {}),
      ...((cap as {currency_field?: string})?.currency_field ? {currency_field: (cap as {currency_field: string}).currency_field} : {}),
    };
  });
}

function declaredTypesFromCapabilities(
  capabilities: readonly ExplorerFieldCapability[]
): DeclaredFieldTypes | undefined {
  const entries = capabilities.flatMap((cap) => (cap.type ? [[cap.name, cap.currency || cap.currency_field ? {type: cap.type, currency: cap.currency, currencyField: cap.currency_field} : cap.type] as const] : []));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function metadataFieldNames(capabilities: readonly ExplorerFieldCapability[]): readonly string[] | undefined {
  return capabilities.length > 0 ? capabilities.map((cap) => cap.name) : undefined;
}

/**
 * Declared presentation-ROLE map for a stream (the seam for design.md §5.2/§5.3).
 *
 * This is the parallel of `declaredTypesFromCapabilities`, but for ROLE (which
 * field is the title vs body vs actor vs amount) rather than TYPE. The
 * `x_pdpp_role` vocabulary is LIVE (review-approved 2026-06-21): this is the
 * SINGLE place that reads declared roles off the stream's capabilities
 * (`field_capabilities[].role`, sourced from the manifest) into a
 * `DeclaredFieldRoles` map; `buildRecordPreview` consumes it, so typed cards
 * render from declarations with ZERO further client change. A stream that
 * declares no roles resolves to the empty map, so its records take the honest
 * generic card.
 */
export function declaredRolesFromCapabilities(capabilities: readonly ExplorerFieldCapability[]): DeclaredFieldRoles {
  // Read the declared ROLE off each field's capability (field_capabilities[].role,
  // sourced from the manifest's `x_pdpp_role`). Unknown roles are dropped by
  // parseFieldRole so they degrade to the honest generic fallback (review #2), never
  // a field-name guess. Empty when no field declares a role → undeclared records
  // take the generic key/value card. This is the SINGLE manifest→role seam.
  const entries: [string, FieldRole][] = [];
  for (const cap of capabilities) {
    const role = parseFieldRole(cap.role);
    if (role) {
      entries.push([cap.name, role]);
    }
  }
  return entries.length > 0 ? (Object.fromEntries(entries) as DeclaredFieldRoles) : EMPTY_DECLARED_FIELD_ROLES;
}

// The default recent feed is an owner-console overview. It can use manifest
// declarations for presentation hints without blocking first paint on
// grant-aware per-stream metadata; deep paths (time-window and peek) still load
// actual stream metadata before rendering withheld fields.
function manifestFieldCapabilities(
  declaredFieldTypes: DeclaredFieldTypes | undefined,
  fieldNames: readonly string[] | undefined
): ExplorerFieldCapability[] {
  if (!(declaredFieldTypes || fieldNames)) {
    return [];
  }
  const names = new Set<string>(fieldNames ?? Object.keys(declaredFieldTypes ?? {}));
  for (const name of Object.keys(declaredFieldTypes ?? {})) {
    names.add(name);
  }
  return [...names].map((name) => {
    const type = declaredFieldTypes?.[name];
    return {
      granted: true,
      name,
      ...(type ? { type: typeof type === "string" ? type : type.type } : {}),
      ...(type && typeof type !== "string" && type.currency ? {currency: type.currency} : {}),
      ...(type && typeof type !== "string" && type.currencyField ? {currency_field: type.currencyField} : {}),
    };
  });
}

function streamUiMetadataFromManifest(
  declaredFieldTypes: DeclaredFieldTypes | undefined,
  fieldNames: readonly string[] | undefined
): StreamUiMetadata {
  return {
    declaredFieldTypes,
    fieldCapabilities: manifestFieldCapabilities(declaredFieldTypes, fieldNames),
    fieldNames,
  };
}

async function loadStreamUiMetadata(
  dataSource: DashboardDataSource,
  summary: RefConnectorIdentitySummary,
  streamName: string,
  fallbackDeclaredTypes: DeclaredFieldTypes | undefined,
  fallbackFieldNames: readonly string[] | undefined,
  signal?: AbortSignal
): Promise<{ metadata: StreamUiMetadata; warning: ExplorerWarning | null }> {
  try {
    const metadata = await dataSource.getStreamMetadata(summary.connector_id, streamName, {
      connectorInstanceId: summary.connector_instance_id,
      ...(signal ? { signal } : {}),
    });
    const fieldCapabilities = fieldCapabilitiesFromMetadata(metadata);
    return {
      metadata: {
        declaredFieldTypes: declaredTypesFromCapabilities(fieldCapabilities) ?? fallbackDeclaredTypes,
        fieldCapabilities,
        fieldNames: metadataFieldNames(fieldCapabilities) ?? fallbackFieldNames,
        fieldSchema: Object.fromEntries(Object.entries(metadata?.field_capabilities ?? {}).map(([name, field]) => [name, field?.schema])),
      },
      warning: null,
    };
  } catch (err) {
    if (signal?.aborted) {
      // Told to stop: the caller is no longer waiting, so this is not a metadata fault to report.
      throw err;
    }
    // Owner-facing copy carries no engine/implementation vocabulary and no raw
    // error detail. The source/stream name is genuinely useful and stays; the
    // raw error and impl-nouns ("grant projection", "blob affordances") are
    // debug evidence — logged server-side, never rendered to the owner.
    console.warn(
      `[explore] search metadata unavailable for ${connectorSummaryDisplayName(summary)} · ${streamName}: ${describeError(err)}`
    );
    return {
      metadata: {
        declaredFieldTypes: fallbackDeclaredTypes,
        fieldCapabilities: [],
        fieldNames: fallbackFieldNames,
      },
      warning: {
        code: "search_meta_warning",
        message: `${connectorSummaryDisplayName(summary)} · ${streamName}: some details for this source may be incomplete right now.`,
      },
    };
  }
}

function exactWindowFromPage(page: { meta?: { window?: RecordsWindowMeta } }): RecordsWindowMeta | null {
  const w = page.meta?.window;
  return typeof w?.total === "number" ? w : null;
}

function mergedExactWindow(
  windows: readonly RecordsWindowMeta[]
): { earliestAt: string | null; latestAt: string | null; total: number } | null {
  if (windows.length === 0) {
    return null;
  }
  const earliest =
    windows
      .map((w) => w.earliest_at)
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .sort()[0] ?? null;
  const latest =
    windows
      .map((w) => w.latest_at)
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .sort()
      .at(-1) ?? null;
  return {
    earliestAt: earliest,
    latestAt: latest,
    total: windows.reduce((sum, w) => sum + w.total, 0),
  };
}

function activitySummaryForFeed(feed: FeedLoadResult): RecordsExplorerData["activitySummary"] {
  if (feed.exactWindowComplete) {
    const merged = mergedExactWindow(feed.exactWindows);
    if (merged) {
      // `total` is the load-bearing exact denominator: the canvas reads it as
      // `exactTotal` to render "Showing N of M records in this stream". Only an
      // exact whole-window aggregate may carry it.
      return {
        source: "exact_window",
        text: exactWindowSummaryText(merged),
        total: merged.total,
      };
    }
  }
  if (feed.fromSearch) {
    // A lexical candidate window is a bounded sample, not a corpus count. When
    // the search page is page-limited (searchHasMore), say so plainly and point
    // to the per-stream escape; never imply a complete result set.
    if (feed.truncated || feed.searchHasMore) {
      return {
        source: "bounded_sample",
        text: `first ${feed.entries.length.toLocaleString()} search results; narrow the query or open a result's stream for full records`,
      };
    }
    return {
      source: "bounded_sample",
      text: `${feed.entries.length.toLocaleString()} search results returned`,
    };
  }
  if (feed.truncated) {
    return {
      source: "bounded_sample",
      text: "recent sample; select a row to open that stream's full records",
    };
  }
  return {
    source: "bounded_sample",
    text: `from the most recent ${feed.entries.length.toLocaleString()} records`,
  };
}

/**
 * Map one ExploreTimelineRecord from the real /_ref/explore/records endpoint
 * into an ExplorerFeedEntry using manifest metadata for kind/preview hints.
 */
type TimelineSource = Pick<RefConnectorIdentitySummary, "connection_id" | "connector_id"> & Partial<RefConnectorIdentitySummary>;

function timelineParentFacts(record: ExploreTimelinePage["data"][number]): ExplorerFeedEntry["parentFacts"] {
  if (!("parent_facts" in record)) return undefined;
  const facts = record.parent_facts;
  if (!facts || typeof facts !== "object") return undefined;
  const value = facts as Record<string, unknown>;
  if (typeof value.record_key !== "string" || !value.record_key || typeof value.stream !== "string" || !value.stream) return undefined;
  return { recordKey: value.record_key, stream: value.stream, ...(typeof value.title === "string" ? { title: value.title } : {}) };
}

/** Consume the bounded server projection without displaying it twice or replacing the parent's own text. */
function timelinePreviewWithChildLine(
  preview: ExplorerFeedEntry["preview"],
  childLine: unknown,
): { preview: ExplorerFeedEntry["preview"]; hasChildLine: boolean } {
  const line = titleText(childLine);
  if (!line || titleText(preview?.title) === line || titleText(preview?.body) === line) {
    return { preview, hasChildLine: false };
  }
  const title = titleText(preview?.title);
  const body = preview?.body?.trim();
  if (body) return { preview, hasChildLine: false };
  return {
    preview: { ...(preview ?? { kind: "titled" }), ...(title ? { body: line } : { title: line }) },
    hasChildLine: true,
  };
}

// The exact actor value is used only for a server-side lookup. It is removed before returning feed rows.
const ACTOR_VALUE = Symbol("actor value");

function actorValue(data: Record<string, unknown>, roles: DeclaredFieldRoles | undefined): { [ACTOR_VALUE]?: string } {
  const field = fieldForRole(roles ?? EMPTY_DECLARED_FIELD_ROLES, "actor");
  const value = field && Object.hasOwn(data, field) ? data[field] : undefined;
  return typeof value === "string" ? { [ACTOR_VALUE]: value } : {};
}

function timelineRecordToEntry(
  rec: ExploreTimelinePage["data"][number],
  filteredSummaries: readonly TimelineSource[],
  declaredFieldTypes: ReadonlyMap<string, DeclaredFieldTypes>,
  declaredFieldRoles: ReadonlyMap<string, DeclaredFieldRoles>,
  manifestFieldNames: ReadonlyMap<string, readonly string[]>,
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>,
  attachments: ReadonlyMap<string, readonly DeclaredAttachment[]>,
  fieldSchemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
): ExplorerFeedEntry {
  const metaKey = searchTimestampMetadataKey(rec.connector_id, rec.stream);
  const data =
    rec.data && typeof rec.data === "object" && !Array.isArray(rec.data) ? (rec.data as Record<string, unknown>) : {};
  const dtypes = declaredFieldTypes.get(metaKey);
  const fnames = manifestFieldNames.get(metaKey);
  const fieldCapabilities = manifestFieldCapabilities(dtypes, fnames);
  // Declared presentation ROLES for this stream — read STRAIGHT from the manifest
  // role cache (keyed by connector::stream), exactly like declaredFieldTypes above.
  // (Previously this re-derived roles from manifestFieldCapabilities, which carries
  // TYPES only — so every feed row dropped its declared roles and fell to the
  // generic "Id:" card. The role no longer round-trips through capabilities.)
  // Undeclared streams resolve to EMPTY_DECLARED_FIELD_ROLES → the honest generic card.
  const droles = declaredFieldRoles.get(metaKey) ?? EMPTY_DECLARED_FIELD_ROLES;
  const { kind } = classifyRecordKind(rec.stream, data, dtypes, undefined, droles);
  // Prefer the server's authoritative SEMANTIC time — the exact value the timeline
  // is ORDERED by — so display == sort by construction. Re-deriving from manifest
  // metadata is the seam that silently showed emitted_at when the per-connector
  // metadata lookup missed (the canonical-connector-key bug). Fall back to the local
  // derivation only when an older server omits semantic_time.
  // The server's semantic_time is authoritative. When an older server omits it,
  // the local manifest-derived timestamp determines whether the fallback is
  // semantic or merely the ingestion timestamp.
  const localDisplay = rec.placement === undefined ? pickSearchDisplayTimestamp({
    data,
    emittedAt: rec.emitted_at,
    metadata: lookupSearchTimestampMetadata(timestampMetadata, rec.connector_id, rec.stream),
  }) : null;
  const serverSemanticTime =
    typeof rec.semantic_time === "string" && rec.semantic_time.length > 0 ? rec.semantic_time : null;
  const displayValue = rec.placement === undefined
    ? serverSemanticTime ?? localDisplay?.value ?? rec.emitted_at
    : rec.placement?.at ?? "";
  const eventAt = rec.placement === undefined ? recordEventTime(displayValue, data, droles) : displayValue;
  const listPresentation = listRecordPresentation(data, timestampMetadata.get(metaKey) as ListTimestampMetadata | undefined);
  // Resolve connection identity from the known summaries (best-effort).
  // F3 fix: match by connector_instance_id (connection INSTANCE) so a record whose connector_id (type) is "amazon"
  // resolves to the specific Amazon connection, not just any connection of the same type. A record that names its
  // connection keeps that id even when the connection is not among these summaries (the rail shows one page of
  // them; the timeline is not limited to it): its facts are looked up by that id, never borrowed from another
  // connection of the same service. Only a record with no connection id at all (older RS builds) falls back to the
  // connector type.
  const summary = rec.connector_instance_id
    ? filteredSummaries.find(
        (s) => s.connection_id === rec.connector_instance_id || s.connector_instance_id === rec.connector_instance_id
      ) ?? null
    : filteredSummaries.find((s) => s.connector_id === rec.connector_id) ?? null;
  // connectionId must be the INSTANCE id for per-connection API reads and URLs.
  const connectionId = summary?.connection_id ?? rec.connector_instance_id;
  const connectionDisplayName = summary
    ? connectorSummaryDisplayName(summary)
    : formatConnectionDisplayName(null, null, rec.connector_id);
  const connectionKnown = filteredSummaries.some(
    (s) => s.connection_id === rec.connector_instance_id || s.connector_instance_id === rec.connector_instance_id
  );
  const { preview, hasChildLine } = timelinePreviewWithChildLine(
    buildRecordPreview(kind, data, dtypes, droles, attachments.get(metaKey), undefined, fieldSchemas.get(metaKey)) ?? undefined,
    rec.child_line,
  );
  return {
    ...(rec.snippet && { snippet: plainSnippetText(rec.snippet.text), snippetSegments: snippetSegments(rec.snippet.text) }),
    blobAffordance: buildBlobAffordance(data, fieldCapabilities, connectionId) ?? undefined,
    connectionKnown,
    presentFields: Object.entries(data).filter(([, value]) => hasValue(value)).map(([name]) => name),
    connectionDisplayName,
    connectionId,
    connectorId: rec.connector_id,
    displayAt: displayValue,
    displayIsSemantic: rec.placement === undefined
      ? serverSemanticTime !== null || localDisplay?.isSemantic === true
      : rec.placement?.kind === "event",
    eventAt: eventAt === displayValue ? undefined : eventAt,
    ...listPresentation,
    ...actorValue(data, droles),
    ...(rec.placement !== undefined && { placement: rec.placement }),
    emittedAt: rec.emitted_at,
    // No `summary`: a body-backed timeline row renders from declared-role `preview`
    // slots (rowPrimary/rowSecondary), never the old field-name-guessing summarize().
    kind,
    preview,
    ...(hasChildLine ? { hasOwnContent: true } : {}),
    hasNameOrAmountRole: Object.entries(droles).some(([field, role]) =>
      ["primary-title", "secondary", "actor", "amount"].includes(role) && !/(id|uuid|guid)$/i.test(field)),
    recordId: rec.record_key,
    parentFacts: timelineParentFacts(rec),
    timelineInstanceId: rec.connector_instance_id,
    stream: rec.stream,
  };
}

/**
 * Map one merged-timeline page's records to ExplorerFeedEntry list, applying the
 * defence-in-depth connection/stream scope filter. The endpoint already scopes by
 * connection/stream, so this filter only catches a misconfigured/older endpoint
 * that ignored the request scope.
 */
function mergedTimelinePageEntries(
  page: ExploreTimelinePage,
  filteredSummaries: RefConnectorIdentitySummary[],
  declaredFieldTypes: ReadonlyMap<string, DeclaredFieldTypes>,
  declaredFieldRoles: ReadonlyMap<string, DeclaredFieldRoles>,
  manifestFieldNames: ReadonlyMap<string, readonly string[]>,
  filterStreams: ReadonlySet<string>,
  filterConnections: ReadonlySet<string>,
  allowedInstanceIds: ReadonlySet<string>,
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>,
  attachments: ReadonlyMap<string, readonly DeclaredAttachment[]>,
  fieldSchemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  // EXCLUSION (facet "is not" / `-con:`/`-stream:`). The PRIMARY mechanism is now
  // SERVER-SIDE (the endpoint excludes excluded partitions at enumeration, so counts
  // stay exact). This client-side drop is DEFENCE-IN-DEPTH — the same belt-and-braces
  // pattern as the `allowedInstanceIds` include filter — and is a no-op in practice
  // because excluded rows never arrive. Empty sets exclude nothing.
  exclude: { instanceIds: ReadonlySet<string>; streams: ReadonlySet<string> } = {
    instanceIds: EMPTY_SET,
    streams: EMPTY_SET,
  }
): ExplorerFeedEntry[] {
  return page.data
    .filter((rec) => {
      // Apply connection filter when the user has narrowed to specific connections.
      // Match on connector_instance_id (connection INSTANCE) — never on connector_id
      // (connector TYPE) alone, as multiple connections of the same type would leak.
      if (filterConnections.size > 0 && !allowedInstanceIds.has(rec.connector_instance_id)) {
        return false;
      }
      // Apply stream filter when the user has narrowed to specific streams.
      if (filterStreams.size > 0 && !filterStreams.has(rec.stream)) {
        return false;
      }
      // EXCLUDE: drop records from an excluded connection instance or stream
      // ("everything except X"). Same INSTANCE identity the inclusion filter uses.
      if (exclude.instanceIds.size > 0 && exclude.instanceIds.has(rec.connector_instance_id)) {
        return false;
      }
      if (exclude.streams.size > 0 && exclude.streams.has(rec.stream)) {
        return false;
      }
      return true;
    })
    .map((rec) =>
      timelineRecordToEntry(
        rec,
        filteredSummaries,
        declaredFieldTypes,
        declaredFieldRoles,
        manifestFieldNames,
        timestampMetadata,
        attachments,
        fieldSchemas
      )
    );
}

/**
 * The connector_instance_ids that records may belong to, given the selected
 * connections. Empty when no connection filter is active (everything allowed).
 */
function buildAllowedInstanceIds(
  filterConnections: ReadonlySet<string>,
  filteredSummaries: readonly RefConnectorIdentitySummary[]
): Set<string> {
  const allowed = new Set<string>();
  if (filterConnections.size === 0) {
    return allowed;
  }
  for (const s of filteredSummaries) {
    allowed.add(s.connection_id);
    if (s.connector_instance_id) {
      allowed.add(s.connector_instance_id);
    }
  }
  return allowed;
}

/**
 * The connector_instance_ids to EXCLUDE, resolved from the excluded connection
 * ids over ALL summaries (an excluded connection is absent from `filteredSummaries`
 * whenever an include filter is also active, so exclusion resolves against the full
 * summary list). Empty when nothing is excluded (drop nothing).
 */
function buildExcludedInstanceIds(
  excludeConnections: ReadonlySet<string>,
  allSummaries: readonly RefConnectorIdentitySummary[]
): Set<string> {
  const excluded = new Set<string>();
  if (excludeConnections.size === 0) {
    return excluded;
  }
  for (const s of allSummaries) {
    if (!excludeConnections.has(s.connection_id)) {
      continue;
    }
    excluded.add(s.connection_id);
    if (s.connector_instance_id) {
      excluded.add(s.connector_instance_id);
    }
  }
  return excluded;
}

/**
 * Append one page's mapped entries to the cumulative feed, deduping by identity.
 * Mutates `accumulated` and `seenKeys`.
 *
 * Snapshot membership is now enforced SERVER-SIDE (by snapshotSeq): page 1 is
 * fetched with `rewindToFirstPage` so it is pinned to the SAME original snapshot
 * as pages 2..N. There is no client-side emitted_at proxy here — an after-snapshot
 * backfill is excluded by the endpoint (`id > snapshotSeq`), never by timestamp.
 */
function appendMergedEntries(
  entries: readonly ExplorerFeedEntry[],
  accumulated: ExplorerFeedEntry[],
  seenKeys: Set<string>
): void {
  for (const entry of entries) {
    const key = mergedEntryKey(entry);
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    accumulated.push(entry);
  }
}

/** Stable identity key for a merged-timeline entry: (connection instance, stream, record). */
function mergedEntryKey(entry: ExplorerFeedEntry): string {
  // Three values, not one joined text: a stream or key may itself contain any separator.
  return JSON.stringify([entry.connectionId, entry.stream, entry.recordId]);
}

/**
 * Load the non-search, no-time-range feed using the REAL /_ref/explore/records
 * merged-timeline endpoint (Phase 3) as a TRUE "Load more" that ACCUMULATES.
 *
 * Accumulation model (Option A — server-side cursor trail):
 *   The URL carries the trail of `next_cursor` values produced so far
 *   (`cursors=c1,c2,...`). To render the cumulative feed we fetch page 1
 *   (cursor=null) followed by each trail cursor IN ORDER and CONCATENATE the
 *   mapped entries: page1 ++ page2 ++ … . Because each page is strictly older
 *   than the previous one (the endpoint pages emitted_at DESC and pages are
 *   conformance-proven non-overlapping), the concatenation is already in
 *   non-increasing emitted_at order; we never re-sort across pages. The returned
 *   `nextCursor` is the LAST fetched page's `next_cursor` (null when exhausted),
 *   so "Load more" appends it to the trail and advances to still-older records.
 *
 * Snapshot consistency (the crux — the CORRECTED fix after review HOLD):
 *   Every cursor in the trail encodes the ORIGINAL snapshot anchor (`snapshotSeq`,
 *   the ingest sequence) captured at first-page time, so pages 2..N are all pinned
 *   to that one snapshot and never shift. Page 1 must share that SAME snapshot.
 *
 *   The page-1 → page-2 cursor (`trail[0]`, the first trail element) already encodes
 *   the original `snapshotSeq`. We re-render page 1 by calling the endpoint with
 *   `cursor: trail[0]` AND `rewindToFirstPage: true` — the server keeps that cursor's
 *   snapshot but discards its partition positions and re-enumerates from the start,
 *   returning page 1 of the ORIGINAL snapshot (membership `id <= snapshotSeq`).
 *
 *   This is correct where the prior `emitted_at <= anchor` proxy was WRONG: an
 *   after-snapshot BACKFILL (ingested after the snapshot, but with an old emitted_at
 *   that lands inside page 1's window) would PASS a timestamp filter and DISPLACE an
 *   original page-1 row — hiding a record that was visible before "Load more". The
 *   snapshotSeq pin excludes such a backfill (its `id > snapshotSeq`) so no original
 *   page-1 row is ever displaced.
 *
 *   On the very FIRST load (empty trail) there is no prior snapshot to pin to: fetch
 *   page 1 with `cursor: null` and no rewind, capturing a fresh snapshot — exactly as
 *   before. After-snapshot records are surfaced via `new_since_snapshot` (the "N new"
 *   pill), never injected into the pinned view.
 *
 * A defensive dedupe by (connection instance, stream, record) guards the single
 * possible page1/page2 boundary overlap; the endpoint guarantees non-overlap so it
 * is belt-and-suspenders.
 */
interface UpcomingPresentationCtx {
  allowedInstanceIds: ReadonlySet<string>;
  attachments: ReadonlyMap<string, readonly DeclaredAttachment[]>;
  fieldSchemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  /** Declared presentation ROLES per connector::stream (parallel to declaredFieldTypes). */
  declaredFieldRoles: ReadonlyMap<string, DeclaredFieldRoles>;
  declaredFieldTypes: ReadonlyMap<string, DeclaredFieldTypes>;
  /** EXCLUDED instance ids / streams (facet "is not"); future records are excluded too. */
  exclude: { instanceIds: ReadonlySet<string>; streams: ReadonlySet<string> };
  filterConnections: ReadonlySet<string>;
  filteredSummaries: RefConnectorIdentitySummary[];
  filterStreams: ReadonlySet<string>;
  manifestFieldNames: ReadonlyMap<string, readonly string[]>;
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>;
}

/**
 * Capture the Upcoming (future) head + reachability handle from page 1. The cursor
 * and has_more come from page 1 regardless of whether the head is non-empty; the
 * head entries + true total only when the head has rows.
 */
function capturePage1Upcoming(
  page: ExploreTimelinePage,
  ctx: UpcomingPresentationCtx
): { entries: ExplorerFeedEntry[]; total: number | null; nextCursor: string | null; hasMore: boolean } {
  const nextCursor = typeof page.upcoming_next_cursor === "string" ? page.upcoming_next_cursor : null;
  const hasMore = page.upcoming_has_more === true;
  // A search by words gives no total when it did not read every upcoming record; then only a full read can be counted.
  const unknown = typeof page.upcoming_total !== "number" && hasMore;
  if (!(Array.isArray(page.upcoming) && page.upcoming.length > 0)) {
    return { entries: [], hasMore, nextCursor, total: unknown ? null : 0 };
  }
  const entries = mergedTimelinePageEntries(
    { ...page, data: page.upcoming },
    ctx.filteredSummaries,
    ctx.declaredFieldTypes,
    ctx.declaredFieldRoles,
    ctx.manifestFieldNames,
    ctx.filterStreams,
    ctx.filterConnections,
    ctx.allowedInstanceIds,
    ctx.timestampMetadata,
    ctx.attachments,
    ctx.fieldSchemas,
    ctx.exclude
  );
  // The server's upcoming_total is EXACT and already excludes the excluded partitions
  // (exclusion is applied server-side at partition enumeration), so it is used as-is —
  // count==reachability holds at any scale, with no client-side shrinking.
  const total = unknown ? null : (page.upcoming_total ?? page.upcoming.length);
  return { entries, hasMore, nextCursor, total };
}

/** A total that was not given is the number loaded once nothing is left to read, and unknown until then. */
function settledUpcomingTotal(total: number | null, loaded: number, hasMore: boolean): number | null {
  return total ?? (hasMore ? null : loaded);
}

/** A search by words never shows a total below what it loaded. */
function atLeastLoaded(total: number | null, loaded: number): number | null {
  return total === null ? null : Math.max(total, loaded);
}

/**
 * Walk the upcoming (future) cursor trail and CONCATENATE each page onto the
 * page-1 head (`upcomingEntries`, mutated in place, deduped by partition-qualified
 * identity). Each upcoming cursor is self-contained (pinned snapshot + per-partition
 * positions), so the pages fetch in parallel. Returns the LAST page's reachability
 * handle so the caller can offer a further "Load more upcoming".
 */
async function loadUpcomingTrailPages(
  upcomingTrail: readonly string[],
  upcomingEntries: ExplorerFeedEntry[],
  ctx: UpcomingPresentationCtx & { dataSource: DashboardDataSource; timeZone: string; words?: string | undefined }
): Promise<{ nextCursor: string | null; hasMore: boolean }> {
  const pages = await Promise.all(
    upcomingTrail.map((upcomingCursor) =>
      ctx.dataSource.listExploreTimeline({ limit: UPCOMING_PAGE_LIMIT, upcomingCursor, ...(ctx.words ? { words: ctx.words } : { timeZone: ctx.timeZone }) })
    )
  );
  // record_key is unique only WITHIN a connection+stream partition, never globally.
  // JSON.stringify the tuple so connector-authored stream/record-key strings that
  // contain spaces (or other delimiters) can never collide into one another.
  const identity = (e: ExplorerFeedEntry) => JSON.stringify([e.connectionId ?? e.connectorId, e.stream, e.recordId]);
  const seen = new Set(upcomingEntries.map(identity));
  for (const page of pages) {
    if (!(Array.isArray(page.upcoming) && page.upcoming.length > 0)) {
      continue;
    }
    const entries = mergedTimelinePageEntries(
      { ...page, data: page.upcoming },
      ctx.filteredSummaries,
      ctx.declaredFieldTypes,
      ctx.declaredFieldRoles,
      ctx.manifestFieldNames,
      ctx.filterStreams,
      ctx.filterConnections,
      ctx.allowedInstanceIds,
      ctx.timestampMetadata,
      ctx.attachments,
      ctx.fieldSchemas,
      ctx.exclude
    );
    for (const entry of entries) {
      const id = identity(entry);
      if (!seen.has(id)) {
        seen.add(id);
        upcomingEntries.push(entry);
      }
    }
  }
  const last = pages.at(-1);
  return {
    hasMore: last?.upcoming_has_more === true,
    nextCursor: typeof last?.upcoming_next_cursor === "string" ? last.upcoming_next_cursor : null,
  };
}

/** What a search says when part of the data is missing from its index. */
function searchIncompleteWarning(empty: boolean, oneSource: boolean): ExplorerWarning {
  const missing = `Part of ${oneSource ? "this data source" : "your data"} could not be searched. Try again later.`;
  return empty
    ? { code: "search_empty_unproven", message: `Nothing found yet. ${missing}` }
    : { code: "search_coverage_reduced", message: missing };
}

async function loadMergedTimelineFeed(
  cursorTrail: readonly string[],
  upcomingTrail: readonly string[],
  snapshotAnchorParam: string | null,
  filteredSummaries: RefConnectorIdentitySummary[],
  declaredFieldTypes: ReadonlyMap<string, DeclaredFieldTypes>,
  declaredFieldRoles: ReadonlyMap<string, DeclaredFieldRoles>,
  manifestFieldNames: ReadonlyMap<string, readonly string[]>,
  filterStreams: ReadonlySet<string>,
  filterConnections: ReadonlySet<string>,
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>,
  attachments: ReadonlyMap<string, readonly DeclaredAttachment[]>,
  fieldSchemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  // EXCLUSION (facet "is not" / `-con:`/`-stream:`): instance ids + streams to drop
  // from BOTH the past feed and the Upcoming projection, applied client-side over the
  // loaded window. Empty sets drop nothing.
  exclude: { instanceIds: ReadonlySet<string>; streams: ReadonlySet<string> },
  // Feed direction: "desc" (newest-first browse) or "asc" (the order=oldest
  // re-page — pages the keyset ascending from the earliest record). Passed to
  // EVERY page request (page 1 + each trail cursor) so an oldest-first walk stays
  // ascending; the server also pins it inside the cursor for defence-in-depth.
  direction: "asc" | "desc",
  dataSource: DashboardDataSource,
  timeZone: string,
  // A search by words: the same feed with only the matches. Each cursor of the trail is a screen of results, and holds
  // which records it shows, so every screen is read again as it was and only a view without a trail searches.
  words?: string
): Promise<FeedLoadResult> {
  // Records may be rejected if they belong to unselected connections (defence in
  // depth — the endpoint already scopes by connection/stream). Empty = allow all.
  const allowedInstanceIds = buildAllowedInstanceIds(filterConnections, filteredSummaries);

  // The fetch plan, in display order:
  //   - Empty trail (first load): [{ cursor: null }] — fresh page 1 + snapshot.
  //   - Non-empty trail: page 1 = REWIND(trail[0]) (re-render page 1 pinned to the
  //     original snapshot), then trail[0] (page 2), trail[1] (page 3), … . Every
  //     page shares the original snapshotSeq, so the accumulated view is stable.
  // The merged-timeline endpoint is the single source of truth for the recent lens;
  // every DashboardDataSource implements it, so an error here is a real failure that
  // must surface honestly rather than silently degrade to a capped feed.
  const trailHead = cursorTrail[0] ?? null;
  const laterScreens = words ? cursorTrail.slice(1) : cursorTrail;
  const fetchPlan: Array<{ cursor: string | null; rewindToFirstPage: boolean }> =
    cursorTrail.length === 0
      ? [{ cursor: null, rewindToFirstPage: false }]
      : [
          // Page 1: rewind the page-1 → page-2 cursor to the original snapshot.
          { cursor: trailHead, rewindToFirstPage: true },
          // Pages 2..N: each trail cursor verbatim (already snapshot-pinned).
          ...laterScreens.map((cursor) => ({ cursor, rewindToFirstPage: Boolean(words) })),
        ];

  const accumulated: ExplorerFeedEntry[] = [];
  const seenKeys = new Set<string>();
  // The original-snapshot DISPLAY anchor (snapshot_at): the URL anchor when present
  // (carried unchanged across pages for the "N new" pill / copy-link stability),
  // else the first fetched page's snapshot_at (first load). This is display-only;
  // membership is enforced server-side by snapshotSeq inside the cursor.
  let snapshotAnchor: string | null = snapshotAnchorParam;
  let newSinceSnapshot = 0;
  let lastHasMore = false;
  let lastNextCursor: string | null = null;

  // Fetch every page in the plan CONCURRENTLY. Each cursor is self-contained and
  // snapshot-pinned (rewind(trail[0]) for page 1, each trail cursor for pages 2..N),
  // so the requests have no inter-dependency — only the merge/dedup below is order-
  // sensitive. Serial fetching here made a deep Load-more cost N sequential 150-way
  // merges (it got slower the further you paged); Promise.all makes wall-clock the
  // single slowest page instead of their sum. Results preserve fetchPlan order, so
  // the in-order append/dedup that follows is byte-identical to the serial version.
  // EXCLUDE scope is applied SERVER-SIDE (re-passed on every page like the include
  // scope) so the feed, the Upcoming projection, the counts, and the cursor all omit
  // excluded partitions — counts stay exact, never client-side shrunk.
  const excludeConnectionIds = [...exclude.instanceIds];
  const excludeStreams = [...exclude.streams];
  const startedAt = performance.now();
  const pages: ExploreTimelinePage[] = await Promise.all(
    fetchPlan.map((step, stepIndex) =>
      dataSource.listExploreTimeline({
        ...(words ? { words } : { timeZone }),
        connectionIds: [...filterConnections],
        cursor: step.cursor,
        limit: FEED_TOTAL_CAP,
        // Only page 1 carries the Upcoming head; give it the larger upcoming limit so
        // the bounded future set is revealed on first expand (the others discard it).
        ...(stepIndex === 0 ? { upcomingLimit: UPCOMING_PAGE_LIMIT } : {}),
        // The head is shown with the Upcoming trail's later pages: bind it to the trail's ordering, so a change of
        // order between these requests is refused (and the page restarts) instead of mixing two orders. Needed most
        // when there is no feed trail, because page 1 is then a fresh read with no cursor of its own.
        ...(stepIndex === 0 && upcomingTrail[0] ? { upcomingTrailHead: upcomingTrail[0] } : {}),
        ...(step.rewindToFirstPage ? { rewindToFirstPage: true } : {}),
        excludeConnectionIds,
        excludeStreams,
        streams: [...filterStreams],
        // Direction defines the feed (newest-first vs the order=oldest re-page).
        // Re-passed on every page so an oldest-first walk stays ascending; "desc"
        // is omitted so the default newest-first request URL stays clean.
        ...(direction === "asc" ? { direction } : {}),
      })
    )
  );
  const tookMs = performance.now() - startedAt;

  // The Upcoming (future) projection comes from the FIRST page (page 1 carries it,
  // scoped + snapshot-bound to the same view). The server OWNS the past/future split
  // — the client renders what it declares, never re-derives the boundary.
  let upcomingEntries: ExplorerFeedEntry[] = [];
  let upcomingTotal: number | null = 0;
  let upcomingNextCursor: string | null = null;
  let upcomingHasMore = false;

  for (const [pageIndex, page] of pages.entries()) {
    // The original snapshot anchor: when no URL anchor was carried (first load),
    // adopt the first page's snapshot_at and keep it for every later page. The "N
    // new" count and next cursor track the LAST page (every page shares the original
    // snapshot via snapshotSeq, so its snapshot_at is identical across pages).
    if (snapshotAnchor === null) {
      snapshotAnchor = page.snapshot_at;
    }
    newSinceSnapshot = page.new_since_snapshot;
    lastHasMore = page.has_more;
    lastNextCursor = page.has_more ? (page.next_cursor ?? null) : null;

    if (pageIndex === 0) {
      const head = capturePage1Upcoming(page, {
        allowedInstanceIds,
        declaredFieldRoles,
        declaredFieldTypes,
        exclude,
        filterConnections,
        filteredSummaries,
        filterStreams,
        manifestFieldNames,
        timestampMetadata,
        attachments,
        fieldSchemas,
      });
      upcomingEntries = head.entries;
      upcomingTotal = head.total;
      upcomingNextCursor = head.nextCursor;
      upcomingHasMore = head.hasMore;
    }

    appendMergedEntries(
      mergedTimelinePageEntries(
        page,
        filteredSummaries,
        declaredFieldTypes,
        declaredFieldRoles,
        manifestFieldNames,
        filterStreams,
        filterConnections,
        allowedInstanceIds,
        timestampMetadata,
        attachments,
        fieldSchemas,
        exclude
      ),
      accumulated,
      seenKeys
    );
  }

  // Upcoming (future) pagination: walk the `ucursors` trail and concatenate the
  // pages onto the page-1 head so previously-revealed future records stay visible
  // (count==reachability). Updates the reachability handle to the LAST page fetched.
  if (upcomingTrail.length > 0) {
    const walked = await loadUpcomingTrailPages(upcomingTrail, upcomingEntries, {
      timeZone,
      words,
      allowedInstanceIds,
      dataSource,
      declaredFieldRoles,
      declaredFieldTypes,
      exclude,
      filterConnections,
      filteredSummaries,
      filterStreams,
      manifestFieldNames,
      timestampMetadata,
      attachments,
      fieldSchemas,
    });
    upcomingNextCursor = walked.nextCursor;
    upcomingHasMore = walked.hasMore;
  }
  upcomingTotal = settledUpcomingTotal(upcomingTotal, upcomingEntries.length, upcomingHasMore);

  const mergedNextCursor = lastHasMore ? lastNextCursor : null;
  const lastPage = pages.at(-1);
  if (words && lastPage?.page_cursor) {
    const searchedBackTo = lastPage.searched_back_to ?? null;
    return {
      descriptor: { completeness: "pageable", cursor: mergedNextCursor, has_more: lastHasMore, kind: "keyword_pageable", ordering: "time" },
      entries: accumulated,
      exactWindowComplete: false,
      exactWindows: [],
      fromSearch: true,
      hybridUsed: false,
      newSinceAnchor: null,
      nextCursor: null,
      searchHasMore: false,
      searchNextCursor: null,
      snapshotAnchor: null,
      streamDoor: null,
      streamSeeAllLinks: [],
      truncated: false,
      upcoming: upcomingEntries,
      upcomingHasMore,
      upcomingNextCursor,
      upcomingTotal: atLeastLoaded(upcomingTotal, upcomingEntries.length),
      warnings: lastPage.words_incomplete ? [searchIncompleteWarning(accumulated.length === 0, filterConnections.size === 1)] : [],
      wordSearch: { cursor: lastPage.page_cursor, hasMore: lastHasMore, searchedBackTo, tookMs },
    };
  }
  return {
    // complete_chronological: exhaustive merged timeline with real cursor pagination.
    descriptor: {
      completeness: "exhaustive",
      cursor: mergedNextCursor,
      has_more: lastHasMore,
      kind: "complete_chronological",
      ordering: "time",
    },
    entries: accumulated,
    exactWindowComplete: false,
    exactWindows: [],
    fromSearch: false,
    hybridUsed: false,
    newSinceAnchor: newSinceSnapshot > 0 ? newSinceSnapshot : null,
    // The real composite cursor from the LAST fetched page — non-null when has_more.
    nextCursor: mergedNextCursor,
    searchHasMore: false,
    searchNextCursor: null,
    snapshotAnchor,
    streamDoor: null,
    streamSeeAllLinks: [],
    truncated: false,
    upcoming: upcomingEntries,
    upcomingHasMore,
    upcomingNextCursor,
    upcomingTotal,
    warnings: [],
  };
}

function toTimeRangeEntry({
  consentTimeField,
  data,
  declaredFieldTypes,
  fieldCapabilities,
  fieldSchema,
  emittedAt,
  recordId,
  sinceMs,
  streamName,
  summary,
  timeZone,
  untilMs,
}: {
  consentTimeField: string;
  data: Record<string, unknown>;
  declaredFieldTypes: DeclaredFieldTypes | undefined;
  fieldCapabilities: readonly ExplorerFieldCapability[];
  fieldSchema: Readonly<Record<string, unknown>> | undefined;
  emittedAt: string;
  recordId: string;
  sinceMs: number | null;
  streamName: string;
  summary: RefConnectorIdentitySummary;
  timeZone: string;
  untilMs: number | null;
}): ExplorerFeedEntry | null {
  const sourceTime = data[consentTimeField];
  const ms = parseRecordTimestamp(sourceTime, timeZone);
  if (ms === null || !isWithinWindow(ms, sinceMs, untilMs)) {
    return null;
  }
  // Declared roles seam (empty default; see declaredRolesFromCapabilities).
  const declaredFieldRoles = declaredRolesFromCapabilities(fieldCapabilities);
  const { kind } = classifyRecordKind(streamName, data, declaredFieldTypes, undefined, declaredFieldRoles);
  return {
    blobAffordance: buildBlobAffordance(data, fieldCapabilities, summary.connection_id) ?? undefined,
    connectionDisplayName: connectorSummaryDisplayName(summary),
    connectionId: summary.connection_id,
    connectorId: summary.connector_id,
    displayAt: typeof sourceTime === "string" && isRealCalendarDay(sourceTime) ? sourceTime : new Date(ms).toISOString(),
    // Always semantic: this path only runs for streams with a declared
    // event time (see timeRangeStreamTargets), and only when that
    // field resolved to a valid timestamp on this record (the `ms === null`
    // guard above).
    displayIsSemantic: true,
    eventAt: typeof sourceTime === "string" ? recordEventTime(sourceTime, data, declaredFieldRoles) : undefined,
    emittedAt,
    // No `summary`: this body-backed row renders from declared-role `preview` slots.
    kind,
    ...actorValue(data, declaredFieldRoles),
    preview: buildRecordPreview(kind, data, declaredFieldTypes, declaredFieldRoles, [], undefined, fieldSchema) ?? undefined,
    recordId,
    stream: streamName,
  };
}

function timeRangeStreamTargets(
  summary: RefConnectorIdentitySummary,
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>,
  filterStreams: ReadonlySet<string>
): Array<{ consentTimeField: string; rangeFilterable: boolean; streamName: string }> {
  const targets: Array<{ consentTimeField: string; rangeFilterable: boolean; streamName: string }> = [];
  // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
  for (const streamName of summary.streams ?? []) {
    if (filterStreams.size > 0 && !filterStreams.has(streamName)) {
      continue;
    }
    const metadata = lookupSearchTimestampMetadata(timestampMetadata, summary.connector_id, streamName);
    // The date a row shows, when the server can filter by it; otherwise the field it can filter by.
    const fields = [
      { field: metadata?.event_time_field, operators: metadata?.event_time_range_operators },
      { field: metadata?.consent_time_field, operators: metadata?.consent_time_range_operators },
    ].flatMap(({ field, operators }) => (field ? [{ field, rangeFilterable: Boolean(operators?.includes("gte") && operators.includes("lt")) }] : []));
    const chosen = fields.find((candidate) => candidate.rangeFilterable) ?? fields[0];
    if (chosen) targets.push({ consentTimeField: chosen.field, rangeFilterable: chosen.rangeFilterable, streamName });
  }
  return targets;
}

type StreamFetchResult =
  | {
      ok: true;
      connectionId: string;
      connectorId: string;
      displayName: string;
      stream: string;
      entries: ExplorerFeedEntry[];
      exactWindow: RecordsWindowMeta | null;
      hasMore: boolean;
      warning: ExplorerWarning | null;
      /** The window could not be read to its end for this source: more of it exists than was read. */
      windowCut?: boolean;
    }
  | { ok: false; failure: FanInFailure };

interface StreamInfo {
  connectionId: string;
  connectorId: string;
  displayName: string;
  hasMore: boolean;
  stream: string;
  total: number | null;
}

interface CollectedStreamResults {
  entries: ExplorerFeedEntry[];
  exactWindows: RecordsWindowMeta[];
  failures: FanInFailure[];
  okCount: number;
  streamInfos: StreamInfo[];
  warnings: ExplorerWarning[];
}

function collectStreamFetchResults(results: StreamFetchResult[]): CollectedStreamResults {
  const entries: ExplorerFeedEntry[] = [];
  const exactWindows: RecordsWindowMeta[] = [];
  const warnings: ExplorerWarning[] = [];
  const failures: FanInFailure[] = [];
  const streamInfos: StreamInfo[] = [];
  let okCount = 0;
  for (const result of results) {
    if (result.ok) {
      okCount += 1;
      entries.push(...result.entries);
      if (result.exactWindow) {
        exactWindows.push(result.exactWindow);
      }
      if (result.warning) {
        warnings.push(result.warning);
      }
      streamInfos.push({
        connectionId: result.connectionId,
        connectorId: result.connectorId,
        displayName: result.displayName,
        hasMore: result.hasMore,
        stream: result.stream,
        // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
        total: result.exactWindow?.total ?? null,
      });
    } else {
      failures.push(result.failure);
    }
  }
  return { entries, exactWindows, failures, okCount, streamInfos, warnings };
}

/**
 * Read one source's records for the window, pushing each page onto `pages` as it arrives so a read that is stopped
 * part-way still leaves the pages it finished. With a range the pages are the window's own and are followed until the
 * window ends; without one it is a single page of the newest records. The result says the window was cut when it was
 * not read to its end: the source holds more than was read, or paging stopped making progress (a cursor came back that
 * was already used, or `has_more` came without one), or the page cap was reached, or the read was stopped at the
 * shared deadline, or the source handed back a record outside the window and so did not apply the range it was sent.
 */
async function readTimeRangePages(
  dataSource: DashboardDataSource,
  summary: RefConnectorIdentitySummary,
  streamName: string,
  read: {
    consentTimeField: string;
    pages: RecordsPage[];
    range: { field: string; gte?: string; lt?: string } | undefined;
    signal: AbortSignal;
    sinceMs: number | null;
    timeZone: string;
    untilMs: number | null;
  }
): Promise<{ cut: boolean }> {
  const { consentTimeField, pages, range, signal, sinceMs, untilMs } = read;
  const usedCursors = new Set<string>();
  let cursor: string | undefined;
  for (let index = 0; index < (range ? TIME_RANGE_MAX_PAGES_PER_STREAM : 1); index += 1) {
    if (signal.aborted) {
      return { cut: true };
    }
    // biome-ignore lint/performance/noAwaitInLoops: each page's cursor comes from the page before it.
    const page: RecordsPage = await dataSource.queryRecords(summary.connector_id, streamName, {
      connectorInstanceId: summary.connector_instance_id,
      ...(cursor ? { cursor } : {}),
      limit: TIME_RANGE_RECORDS_PER_STREAM,
      order: "desc",
      // `[field]: { gte, lt }`: the records whose time field is in [since, until).
      ...(range
        ? {
            range: {
              [range.field]: {
                ...(range.gte === undefined ? {} : { gte: range.gte }),
                ...(range.lt === undefined ? {} : { lt: range.lt }),
              },
            },
          }
        : {}),
      signal,
      window: index === 0 ? "exact" : "none",
    });
    pages.push(page);
    if (range && page.data.some((record) => timeIsOutsideWindow(record.data, consentTimeField, sinceMs, untilMs, read.timeZone))) {
      // A source that was sent a range and returned records outside it did not filter by date.
      return { cut: true };
    }
    if (!page.has_more) {
      return { cut: false };
    }
    if (!page.next_cursor || usedCursors.has(page.next_cursor)) {
      return { cut: true };
    }
    usedCursors.add(page.next_cursor);
    cursor = page.next_cursor;
  }
  return { cut: true };
}

/** Whether a record's own time field holds a readable time that lies outside [since, until). */
function timeIsOutsideWindow(
  data: unknown,
  consentTimeField: string,
  sinceMs: number | null,
  untilMs: number | null,
  timeZone: string
): boolean {
  const ms = parseRecordTimestamp(recordData(data)[consentTimeField], timeZone);
  return ms !== null && !isWithinWindow(ms, sinceMs, untilMs);
}

interface TimeRangeTask {
  /**
   * What the source reads as when it was not read to its end (not started, or still reading at the deadline): the
   * pages it had already finished, marked cut.
   */
  cut: () => StreamFetchResult;
  /** Reads the source. `signal` is aborted at the shared deadline; the read is passed it so the request can end. */
  run: (signal: AbortSignal) => Promise<StreamFetchResult>;
}

function timeRangeTask(
  target: { consentTimeField: string; rangeFilterable: boolean; streamName: string },
  summary: RefConnectorIdentitySummary,
  window: { sinceMs: number | null; untilMs: number | null; timeZone: string },
  context: {
    dataSource: DashboardDataSource;
    declaredFieldTypes: ReadonlyMap<string, DeclaredFieldTypes>;
    manifestFieldNames: ReadonlyMap<string, readonly string[]>;
    fieldSchemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  }
): TimeRangeTask {
  const { consentTimeField, rangeFilterable, streamName } = target;
  const { sinceMs, untilMs, timeZone } = window;
  const { dataSource, declaredFieldTypes, manifestFieldNames } = context;
  const metaKey = searchTimestampMetadataKey(summary.connector_id, streamName);
  const declared = context.fieldSchemas.get(metaKey)?.[consentTimeField];
  const fieldSchema = nullableTimeField(declared) ?? declared;
  const dateOnly = Boolean(fieldSchema && typeof fieldSchema === "object" && "format" in fieldSchema && fieldSchema.format === "date");
  const bound = (ms: number) => dateOnly ? firstDayStartingAtOrAfter(ms, timeZone) : new Date(ms).toISOString();
  // The window goes to the source as a range on the stream's time field, so the records read are the window's own.
  // A source that does not declare a range on that field can only hand back its newest records: the window is
  // then read from those, and the result says so whenever the source holds more than was read.
  const range =
    rangeFilterable && (sinceMs !== null || untilMs !== null)
      ? {
          field: consentTimeField,
          ...(sinceMs === null ? {} : { gte: bound(sinceMs) }),
          ...(untilMs === null ? {} : { lt: bound(untilMs) }),
        }
      : undefined;
  // What the read has so far; a stopped read is answered from this.
  const pages: RecordsPage[] = [];
  let loaded: { metadata: StreamUiMetadata; warning: ExplorerWarning | null } | null = null;

  const result = (cut: boolean): StreamFetchResult => {
    const metadata =
      loaded?.metadata ?? streamUiMetadataFromManifest(declaredFieldTypes.get(metaKey), manifestFieldNames.get(metaKey));
    return {
      connectionId: summary.connection_id,
      connectorId: summary.connector_id,
      displayName: connectorSummaryDisplayName(summary),
      entries: pages
        .flatMap((one) => one.data)
        .map((record) =>
          toTimeRangeEntry({
            consentTimeField,
            data: recordData(record.data),
            declaredFieldTypes: metadata.declaredFieldTypes,
            emittedAt: record.emitted_at,
            fieldCapabilities: metadata.fieldCapabilities,
            fieldSchema: { ...metadata.fieldSchema, ...context.fieldSchemas.get(metaKey) },
            recordId: record.id,
            sinceMs,
            streamName,
            summary,
            timeZone,
            untilMs,
          })
        )
        .filter((entry): entry is ExplorerFeedEntry => entry !== null),
      exactWindow: pages[0] ? exactWindowFromPage(pages[0]) : null,
      hasMore: cut,
      ok: true,
      stream: streamName,
      warning: loaded?.warning ?? null,
      windowCut: cut,
    };
  };

  return {
    cut: () => result(true),
    run: async (signal) => {
      try {
        const [, { cut }] = await Promise.all([
          loadStreamUiMetadata(
            dataSource,
            summary,
            streamName,
            declaredFieldTypes.get(metaKey),
            manifestFieldNames.get(metaKey),
            signal
          ).then((one) => {
            loaded = one;
          }),
          readTimeRangePages(dataSource, summary, streamName, {
            consentTimeField,
            pages,
            range,
            signal,
            sinceMs,
            timeZone,
            untilMs,
          }),
        ]);
        return result(cut);
      } catch (err) {
        if (signal.aborted) {
          // Stopped at the deadline: the pages that finished stay, and the source reads as cut.
          return result(true);
        }
        const { expected, reason } = classifyFanInFailure(err);
        return {
          failure: {
            connectionName: connectorSummaryDisplayName(summary),
            expected,
            reason,
            stream: streamName,
          },
          ok: false,
        };
      }
    },
  };
}

/**
 * Read the sources a few at a time, all within one deadline. At the deadline every read still going is told to stop
 * (one signal is passed down to the requests), and the answer does not wait for a read that does not stop: a source
 * that has not finished, or was never started, comes back as cut with the pages it had finished; the ones that
 * finished are kept as they are.
 */
async function runTimeRangeTasks(tasks: readonly TimeRangeTask[], deadlineAt: number): Promise<StreamFetchResult[]> {
  const results: StreamFetchResult[] = [];
  const controller = new AbortController();
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve("expired");
      controller.abort();
    }, Math.max(0, deadlineAt - Date.now()));
  });
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      const task = tasks[index] as TimeRangeTask;
      if (expired) {
        results[index] = task.cut();
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: a worker reads one source after another.
      const outcome = await Promise.race([task.run(controller.signal), deadline]);
      results[index] = outcome === "expired" ? task.cut() : outcome;
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(TIME_RANGE_LIMITS.concurrency, tasks.length) }, worker));
  } finally {
    clearTimeout(timer);
  }
  return results;
}

async function loadTimeRangeFeed(
  unreadableConnectorIds: ReadonlySet<string>,
  since: string,
  until: string,
  filteredSummaries: RefConnectorIdentitySummary[],
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>,
  declaredFieldTypes: ReadonlyMap<string, DeclaredFieldTypes>,
  manifestFieldNames: ReadonlyMap<string, readonly string[]>,
  fieldSchemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  filterStreams: ReadonlySet<string>,
  // EXCLUDE scope ("is not" / `-con:`/`-stream:`): skip excluded connections + streams
  // at the fetch source so the time-range feed honors "everything except X".
  exclude: { instanceIds: ReadonlySet<string>; streams: ReadonlySet<string> },
  dataSource: DashboardDataSource,
  timeZone: string,
): Promise<FeedLoadResult> {
  // Time-anchored cross-stream feed. Connection-first so row attribution stays exact.
  const sinceMs = since ? zoneRangeBoundMs(since, "start", timeZone) : null;
  const untilMs = until ? zoneRangeBoundMs(until, "end", timeZone) : null;
  const tasks: TimeRangeTask[] = [];
  let unreadable = false;
  let leftOutKinds = false;
  let unfilterableKinds = false;

  for (const summary of filteredSummaries) {
    // EXCLUDE: skip an excluded connection entirely (by either identity).
    if (
      exclude.instanceIds.size > 0 &&
      (exclude.instanceIds.has(summary.connector_instance_id) || exclude.instanceIds.has(summary.connection_id))
    ) {
      continue;
    }
    if (unreadableConnectorIds.has(summary.connector_id)) {
      // The declaration can be the only source of the stream names.
      unreadable ||= !summary.streams?.length || summary.streams.some(name =>
        (!filterStreams.size || filterStreams.has(name)) && !exclude.streams.has(name));
      continue;
    }
    const eligibleTargets = timeRangeStreamTargets(summary, timestampMetadata, filterStreams);
    const eligibleNames = new Set(eligibleTargets.map(target => target.streamName));
    leftOutKinds ||= (summary.streams ?? []).some(name =>
      (!filterStreams.size || filterStreams.has(name)) && !exclude.streams.has(name) && !eligibleNames.has(name));
    for (const { consentTimeField, rangeFilterable, streamName } of eligibleTargets) {
      // EXCLUDE: skip an excluded stream.
      if (exclude.streams.size > 0 && exclude.streams.has(streamName)) {
        continue;
      }
      unfilterableKinds ||= !rangeFilterable;
      tasks.push(
        timeRangeTask({ consentTimeField, rangeFilterable, streamName }, summary, { sinceMs, untilMs, timeZone }, {
          dataSource,
          declaredFieldTypes,
          manifestFieldNames,
          fieldSchemas,
        })
      );
    }
  }

  const results = await runTimeRangeTasks(tasks, Date.now() + TIME_RANGE_LIMITS.deadlineMs);
  const { entries: collected, exactWindows, failures, okCount, streamInfos, warnings } = collectStreamFetchResults(results);
  const failed = unreadable || failures.length > 0;
  // A source that repeats a record (a page that did not advance) lists it once.
  const seenRecords = new Set<string>();
  const entries = collected.filter((entry) => {
    const identity = JSON.stringify([entry.connectionId, entry.stream, entry.recordId]);
    if (seenRecords.has(identity)) {
      return false;
    }
    seenRecords.add(identity);
    return true;
  });
  warnings.push(...summarizeFanInFailures(failures));
  if (unreadable && !warnings.some(w => w.code === "partial_fan_in_error")) {
    warnings.push({ code: "partial_fan_in_error", message: "Some source details could not be read." });
  }
  if (leftOutKinds) warnings.push({
    code: "time_range_undated_kinds",
    message: "Kinds of records without a time are not in this date range.",
  });
  if (unfilterableKinds) warnings.push({
    code: "time_range_unfilterable_kinds",
    message: "Some kinds cannot be searched by date in full. This list may leave out some of their records.",
  });
  entries.sort((a, b) => (storedTimeSortKey(b.eventAt ?? b.displayAt) ?? -Infinity) - (storedTimeSortKey(a.eventAt ?? a.displayAt) ?? -Infinity));
  const truncated = entries.length > TIME_RANGE_TOTAL_CAP;
  // A window the page could not read to its end is a part of the window. It is said so, and an empty list from such
  // a read never passes as "no records".
  const cutSources = results.flatMap((result) =>
    result.ok && result.windowCut ? [`${result.displayName} · ${result.stream}`] : []
  );
  if (cutSources.length > 0 || truncated) {
    warnings.push({
      code: "time_range_cut",
      message: `This date range holds more records than are shown here${
        cutSources.length > 0 ? `: ${cutSources.join(", ")}` : ""
      }. Open a source to see all of its records.`,
    });
  }

  const streamSeeAllLinks: ExplorerStreamSeeAllLink[] = streamInfos
    .filter((si) => si.hasMore || truncated)
    .map((si) => ({
      connectionId: si.connectionId,
      connectorId: si.connectorId,
      displayName: si.displayName,
      stream: si.stream,
      total: si.total,
    }));

  // time_range is a bounded per-stream fan-out with per-stream escape ramps.
  // Each stream group is relevance/recency bounded with "See all" ramps; the
  // descriptor reflects that: the per-source escape doors point to complete
  // chronological pages for each stream individually.
  const timeRangeTotal = exactWindows.reduce((sum, w) => sum + w.total, 0);
  const timeRangeTruncated = truncated || failed || streamInfos.some((si) => si.hasMore);
  return {
    // Time-range: relevance_bounded when truncated (bounded sample with escape ramps);
    // filtered_exact when all streams are within cap and we have exact totals.
    descriptor: timeRangeTruncated
      ? {
          completeness: "bounded_sample",
          kind: "relevance_bounded",
          ordering: "relevance",
          ...(timeRangeTotal > 0 ? { total: timeRangeTotal } : {}),
          cursor: null,
          has_more: false as const,
        }
      : {
          completeness: "exact",
          cursor: null,
          has_more: false,
          kind: "filtered_exact",
          ordering: "owner_chosen",
          total: timeRangeTotal,
        },
    entries: entries.slice(0, TIME_RANGE_TOTAL_CAP),
    exactWindowComplete: !failed && okCount > 0 && exactWindows.length === okCount,
    exactWindows,
    fromSearch: false,
    hybridUsed: false,
    newSinceAnchor: null,
    nextCursor: null,
    searchHasMore: false,
    searchNextCursor: null,
    snapshotAnchor: null,
    streamDoor: null,
    streamSeeAllLinks,
    truncated,
    warnings,
  };
}

/**
 * Detect whether all entries share the same connection and stream (single-entity case).
 * Returns the shared connector/connection/stream identity, or null for multi-source results.
 */
function detectSingleStreamDoor(
  filtered: Array<{ connector_id: string; stream: string }>,
  filteredSummaries: RefConnectorIdentitySummary[],
  streamDisplayLabels: ReadonlyMap<string, string>
): ExplorerStreamDoor | null {
  if (filtered.length === 0) {
    return null;
  }
  const [first] = filtered;
  if (!first) {
    return null;
  }
  const sharedConnector = first.connector_id;
  const sharedStream = first.stream;
  const allSame = filtered.every((h) => h.connector_id === sharedConnector && h.stream === sharedStream);
  if (!allSame) {
    return null;
  }
  // Resolve the connection identity for this connector+stream.
  const matchingSummaries = filteredSummaries.filter((s) => s.connector_id === sharedConnector);
  if (matchingSummaries.length !== 1 || !matchingSummaries[0]) {
    return null;
  }
  const [summary] = matchingSummaries;
  const connectorKey = manifestConnectorKey({ connector_id: sharedConnector } as { connector_id: string });
  const streamLabel = resolveStreamDisplayLabel(streamDisplayLabels, connectorKey, sharedStream);
  return {
    connectionId: summary.connection_id,
    connectorId: sharedConnector,
    displayName: `${connectorSummaryDisplayName(summary)} - ${streamLabel}`,
    stream: sharedStream,
  };
}

export function resolveStreamDisplayLabel(
  streamDisplayLabels: ReadonlyMap<string, string>,
  connectorId: string,
  streamName: string
): string {
  return streamDisplayLabels.get(searchTimestampMetadataKey(connectorId, streamName)) ?? streamName;
}

/**
 * Read the response-level recall disclosure from a lexical search page. The
 * server may surface it at `page.recall` or nested under `page.meta.recall`
 * (per `disclose-lexical-recall-windows`). Returns null when neither is present.
 */
function lexicalRecall(page: SearchResultPage): SearchRecallMeta | null {
  return page.recall ?? page.meta?.recall ?? null;
}

/**
 * THE RECALL HONESTY GATE (Explore review HOLD).
 *
 * A lexical page may be promoted to a `keyword_pageable` descriptor — which the
 * canvas treats as exhaustive ("Browse all matching records") — ONLY when the
 * server proves the ranking saw the whole corpus. A bounded candidate window
 * (`ranking_scope: "candidate_window"`, `count_accuracy: "lower_bound"`,
 * `recall.complete: false`) does NOT: there may be matching records the ranker
 * never scored, so deep-paging the cursor cannot reach them and the page is a
 * bounded SAMPLE, not a pageable-to-the-end set.
 *
 * Returns true only when recall is provably complete. Absent disclosure ⇒ false
 * (conservative: never claim exhaustive on unproven recall). Note the deployed
 * RS does not yet attach recall to top-N lexical responses, so today this is
 * false in the common case — exactly the honest default we want.
 */
function lexicalRecallIsExhaustive(page: SearchResultPage): boolean {
  const recall = lexicalRecall(page);
  if (recall) {
    return recall.complete === true && recall.ranking_scope === "all_matches";
  }
  if (page.count_accuracy) {
    return page.count_accuracy === "exact";
  }
  return false;
}

interface LexicalProbe {
  hasMoreRecords: boolean;
  hits: SearchResultPage["data"];
  lexicalHasMore: boolean;
  lexicalNextCursor: string | null;
  lexicalRecallExhaustive: boolean;
  warning: ExplorerWarning | null;
}

/**
 * Run the lexical search and read its recall disclosure. Returns the hits plus
 * the recall facts loadSearchFeed needs (recall-exhaustive? more results? the
 * cursor trail) and an optional `search_page_limited` warning when the window is
 * bounded. Extracted so the loader stays under the complexity budget.
 */
async function probeLexical(
  query: string,
  searchCursor: string | null,
  scope: SearchScope,
  dataSource: DashboardDataSource
): Promise<LexicalProbe> {
  const cursorOpt = searchCursor ? { cursor: searchCursor } : {};
  const page = await dataSource.searchRecordsLexical(query, { limit: SEARCH_PAGE_LIMIT, scope, ...cursorOpt });
  const lexicalRecallExhaustive = lexicalRecallIsExhaustive(page);
  // Bounded-search truth: the lexical page reported more results than this
  // bounded window. When recall is not provably full-corpus, surface it so the
  // owner never reads the window as a complete result set.
  const hasMoreRecords = page.has_more === true;
  const warning: ExplorerWarning | null =
    hasMoreRecords && !lexicalRecallExhaustive
      ? {
          code: "search_page_limited",
          message:
            "This page shows the top-ranked matches, not every matching record. Open a result's stream to browse its complete records.",
        }
      : null;
  return {
    hasMoreRecords,
    hits: page.data,
    lexicalHasMore: page.has_more,
    lexicalNextCursor: page.next_cursor ?? null,
    lexicalRecallExhaustive,
    warning,
  };
}

/**
 * The search result's recall-gated cursor + descriptor. Pulled out
 * of loadSearchFeed so the recall honesty gate is one testable place and the
 * loader stays under the complexity budget.
 *
 *  - hybrid OR a bounded lexical candidate window → relevance_bounded: a ranked
 *    SAMPLE with no sound deep pagination (no cursor, no Load-more).
 *  - lexical with PROVEN full-corpus recall → keyword_pageable: the cursor pages
 *    exhaustively, so every matching record is reachable.
 */
function mostRelevantSearchResult(args: {
  hybridUsed: boolean;
  lexicalRecallExhaustive: boolean;
  lexicalHasMore: boolean;
  lexicalNextCursor: string | null;
}): { searchHasMore: boolean; searchNextCursor: string | null; descriptor: SetDescriptor } {
  const exhaustive = !args.hybridUsed && args.lexicalRecallExhaustive;
  if (exhaustive) {
    return {
      descriptor: {
        completeness: "pageable",
        cursor: args.lexicalNextCursor,
        has_more: args.lexicalHasMore,
        kind: "keyword_pageable",
        ordering: "relevance",
      },
      searchHasMore: args.lexicalHasMore,
      searchNextCursor: args.lexicalNextCursor,
    };
  }
  return {
    descriptor: {
      completeness: "bounded_sample",
      cursor: null,
      has_more: false,
      kind: "relevance_bounded",
      ordering: "relevance",
    },
    searchHasMore: false,
    searchNextCursor: null,
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: The branch structure directly represents the supported data variants; extraction would split one decision table.
async function loadSearchFeed(
  query: string,
  searchCursor: string | null,
  filteredSummaries: RefConnectorIdentitySummary[],
  filterStreams: ReadonlySet<string>,
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>,
  manifestFieldNames: ReadonlyMap<string, readonly string[]>,
  declaredFieldTypes: ReadonlyMap<string, DeclaredFieldTypes>,
  declaredFieldRoles: ReadonlyMap<string, DeclaredFieldRoles>,
  selectedConnectionIds: ReadonlySet<string>,
  streamDisplayLabels: ReadonlyMap<string, string>,
  // EXCLUDE scope ("is not" / `-con:`/`-stream:`): drop excluded hits BEFORE counts/
  // descriptors are built so "everything except X" is honest in search too.
  exclude: { instanceIds: ReadonlySet<string>; streams: ReadonlySet<string> },
  dataSource: DashboardDataSource
): Promise<FeedLoadResult> {
  const allowedConnectors = new Set(filteredSummaries.map((s) => s.connector_id));
  const allowedConnectionIds = new Set<string>();
  for (const s of filteredSummaries) {
    allowedConnectionIds.add(s.connection_id);
    if (s.connector_instance_id) {
      allowedConnectionIds.add(s.connector_instance_id);
    }
  }
  const enforceConnectionFilter = selectedConnectionIds.size > 0;
  // The server searches only inside this scope, so the ranking, the counts and the cursor belong to it. The checks of
  // each hit below stay: a hit without a connection id is still matched by its service.
  const scope: SearchScope = {
    connections: enforceConnectionFilter ? [...new Set([...selectedConnectionIds, ...allowedConnectionIds])] : [],
    excludeConnections: [...exclude.instanceIds],
    excludeStreams: [...exclude.streams],
    streams: [...filterStreams],
  };
  const hybridAdvertised = await dataSource.isHybridRetrievalAdvertised();

  // Hybrid has no sound relevance cursor; lexical is deep-pageable via next_cursor.
  // We wire the next_cursor so "Load more results" works in lexical mode.

  const warnings: ExplorerWarning[] = [];
  let hits: Awaited<ReturnType<typeof dataSource.searchRecordsLexical>>["data"] = [];
  let hybridUsed = false;
  let lexicalNextCursor: string | null = null;
  let lexicalHasMore = false;
  // RECALL HONESTY: true only when the server proved the ranking saw the whole
  // corpus. A bounded candidate window stays false so the descriptor is
  // relevance_bounded (a sample), never keyword_pageable (claims exhaustive).
  let lexicalRecallExhaustive = false;
  // Bounded-search truth: the lexical page reported more matches than this window.
  // Function-scoped so the return can mark the feed truncated.
  let hasMoreRecords = false;

  if (hybridAdvertised) {
    try {
      const page = await dataSource.searchRecordsHybrid(query, { limit: SEARCH_PAGE_LIMIT, scope });
      hits = page.data;
      hybridUsed = true;
      // Hybrid does not return a next_cursor by design — not a bug.
    } catch {
      // Owner-facing copy carries no engine vocabulary and no raw error detail: the
      // fallback path still runs (we drop into lexical below), so the owner only needs
      // to know coverage was reduced. The raw error is debug evidence — log server-side.
      warnings.push({
        code: "search_coverage_reduced",
        message:
          "Some search coverage was unavailable, so these results may be narrower than usual. Try again shortly.",
      });
    }
  }
  if (!hybridUsed) {
    const probe = await probeLexical(query, searchCursor, scope, dataSource);
    ({ hasMoreRecords, hits, lexicalHasMore, lexicalNextCursor, lexicalRecallExhaustive } = probe);
    if (probe.warning) {
      warnings.push(probe.warning);
    }
  }

  const filtered = hits.filter((h) => {
    if (filterStreams.size > 0 && !filterStreams.has(h.stream)) {
      return false;
    }
    // EXCLUDE a hit on an excluded stream ("everything except X").
    if (exclude.streams.size > 0 && exclude.streams.has(h.stream)) {
      return false;
    }
    return shouldIncludeSearchHit(h, {
      allowedConnectionIds,
      allowedConnectors,
      enforceConnectionFilter,
      excludeConnectionIds: exclude.instanceIds,
    });
  });

  if (filtered.length === 0 && !searchCursor) {
    // A search by meaning doesn't say whether it saw everything; the search by words does.
    const complete = hybridUsed
      ? await probeLexical(query, null, scope, dataSource).then(
          (probe) => probe.lexicalRecallExhaustive,
          () => false
        )
      : lexicalRecallExhaustive;
    if (!complete || hits.length > 0) {
      warnings.push(searchIncompleteWarning(true, selectedConnectionIds.size === 1));
    }
  }

  // Detect single-entity case (all hits share same connection+stream) for the
  // per-source browse door.
  const streamDoor = detectSingleStreamDoor(filtered, filteredSummaries, streamDisplayLabels);

  const entries: ExplorerFeedEntry[] = filtered.map((hit) => {
    const display = pickSearchDisplayTimestamp({
      data: null,
      emittedAt: hit.emitted_at,
      metadata: lookupSearchTimestampMetadata(timestampMetadata, hit.connector_id, hit.stream),
    });
    const attribution = attributeSearchHit(hit, filteredSummaries);
    // Search hits carry no record body. Declared field types (when the
    // manifest declares them) are the preferred kind signal; otherwise manifest
    // field names are the heuristic fallback for opaque stream names. Either
    // way only a kind *tag* is derived here — no precise card is built, because
    // buildRecordPreview is gated on an actual record body below.
    const metaKey = searchTimestampMetadataKey(hit.connector_id, hit.stream);
    return {
      connectionDisplayName: attribution.connectionDisplayName,
      connectionId: attribution.connectionId,
      ...(attribution.inferred && { connectionInferred: true as const }),
      connectorId: hit.connector_id,
      displayAt: display.value,
      displayIsSemantic: display.isSemantic,
      emittedAt: display.emittedAt,
      kind: classifyRecordKind(
        hit.stream,
        null,
        declaredFieldTypes.get(metaKey),
        manifestFieldNames.get(metaKey),
        declaredFieldRoles.get(metaKey)
      ).kind,
      recordId: hit.record_key,
      retrievalMode: hit.retrieval_mode ?? (hybridUsed ? "hybrid" : "lexical"),
      // The matched-text excerpt for this search hit — a clearly-labelled secondary in
      // the row, NEVER a faked title. Absent when the server returns no snippet (the row
      // then shows the neutral record id, which is honest for a bodyless retrieval hit).
      snippet: hit.snippet?.text ? plainSnippetText(hit.snippet.text) : undefined,
      snippetSegments: hit.snippet?.text ? snippetSegments(hit.snippet.text) : undefined,
      stream: hit.stream,
    };
  });

  return {
    entries,
    exactWindowComplete: false,
    exactWindows: [],
    fromSearch: true,
    hybridUsed,
    newSinceAnchor: null,
    nextCursor: null,
    // Recall honesty gate: a bounded candidate window is a ranked sample
    // (relevance_bounded, no cursor), not an exhaustive keyword_pageable set.
    ...mostRelevantSearchResult({ hybridUsed, lexicalHasMore, lexicalNextCursor, lexicalRecallExhaustive }),
    snapshotAnchor: null,
    streamDoor,
    streamSeeAllLinks: [],
    truncated: hasMoreRecords,
    warnings,
  };
}

interface FeedDispatch {
  feed: FeedLoadResult;
  lens: ExplorerLens;
}

async function dispatchFeed(args: {
  unreadableConnectorIds: ReadonlySet<string>;
  query: string;
  /** Order of a search: newest first instead of best match. */
  newestFirst: boolean;
  searchCursor: string | null;
  /** Recent-lens accumulating cursor trail (`cursors=c1,c2,…`); empty = first page. */
  cursorTrail: readonly string[];
  /** Upcoming (future) accumulating cursor trail (`ucursors=u1,u2,…`); empty = head only. */
  upcomingTrail: readonly string[];
  /** Original snapshot anchor carried in the URL (`anchor`); null on first load. */
  snapshotAnchorParam: string | null;
  since: string;
  until: string;
  timeZone: string;
  filteredSummaries: RefConnectorIdentitySummary[];
  filterStreamSet: ReadonlySet<string>;
  attachments: ReadonlyMap<string, readonly DeclaredAttachment[]>;
  fieldSchemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>;
  manifestFieldNames: ReadonlyMap<string, readonly string[]>;
  declaredFieldTypes: ReadonlyMap<string, DeclaredFieldTypes>;
  /** Declared presentation ROLES per connector::stream (parallel to declaredFieldTypes). */
  declaredFieldRoles: ReadonlyMap<string, DeclaredFieldRoles>;
  /** Human stream labels keyed by connector::stream. */
  streamDisplayLabels: ReadonlyMap<string, string>;
  filterConnectionSet: ReadonlySet<string>;
  /** EXCLUDED connection ids (facet "is not" / `-con:`). Applied on the recent lens. */
  excludeConnectionSet: ReadonlySet<string>;
  /** EXCLUDED stream names (facet "is not" / `-stream:`). Applied on the recent lens. */
  excludeStreamSet: ReadonlySet<string>;
  /** All summaries (unfiltered) so exclusion can resolve instance ids for excluded connections. */
  summaries: RefConnectorIdentitySummary[];
  /**
   * Recent-lens feed direction: "desc" (newest-first browse, default) or "asc"
   * (the order=oldest re-page — pages the merged-timeline keyset ascending from
   * the earliest record). Only the merged-timeline lens consumes it.
   */
  feedDirection: "asc" | "desc";
  dataSource: DashboardDataSource;
}): Promise<FeedDispatch> {
  const {
    newestFirst,
    query,
    searchCursor,
    cursorTrail,
    upcomingTrail,
    snapshotAnchorParam,
    since,
    until,
    timeZone,
    filteredSummaries,
    filterStreamSet,
    attachments,
    fieldSchemas,
    timestampMetadata,
    manifestFieldNames,
    declaredFieldTypes,
    declaredFieldRoles,
    streamDisplayLabels,
    filterConnectionSet,
    excludeConnectionSet,
    excludeStreamSet,
    summaries,
    feedDirection,
    dataSource,
  } = args;
  const hasTimeWindow = since !== "" || until !== "";
  // The resolved EXCLUDE scope ("is not" facet / `-con:`/`-stream:`), applied across
  // EVERY lens so "everything except X" is honest for search and time-range too (not
  // only the recent feed). instanceIds = the excluded connections' connector_instance
  // ids over ALL summaries; streams = excluded stream names. Applied to membership
  // BEFORE counts/descriptors are built (so a post-exclusion descriptor is honest).
  const exclude = {
    instanceIds: buildExcludedInstanceIds(excludeConnectionSet, summaries),
    streams: excludeStreamSet,
  };
  if (query && !newestFirst) {
    const feed = await loadSearchFeed(
      query,
      searchCursor,
      filteredSummaries,
      filterStreamSet,
      timestampMetadata,
      manifestFieldNames,
      declaredFieldTypes,
      declaredFieldRoles,
      filterConnectionSet,
      streamDisplayLabels,
      exclude,
      dataSource
    );
    return { feed, lens: hasTimeWindow ? "search_with_ignored_time_window" : "search" };
  }
  if (hasTimeWindow && !query) {
    const feed = await loadTimeRangeFeed(
      args.unreadableConnectorIds,
      since,
      until,
      filteredSummaries,
      timestampMetadata,
      declaredFieldTypes,
      manifestFieldNames,
      fieldSchemas,
      filterStreamSet,
      exclude,
      dataSource,
      timeZone,
    );
    return { feed, lens: "time_range" };
  }
  // Try the real merged-timeline endpoint first (Phase 3 wiring).
  // The recent lens is the merged cross-source timeline endpoint, full stop.
  // No fan-out fallback: a failure surfaces honestly rather than silently
  // capping the feed.
  const mergedFeed = await loadMergedTimelineFeed(
    cursorTrail,
    upcomingTrail,
    snapshotAnchorParam,
    filteredSummaries,
    declaredFieldTypes,
    declaredFieldRoles,
    manifestFieldNames,
    filterStreamSet,
    filterConnectionSet,
    timestampMetadata,
    attachments,
    fieldSchemas,
    exclude,
    query ? "desc" : feedDirection,
    dataSource,
    timeZone,
    query || undefined
  );
  if (query) {
    return { feed: mergedFeed, lens: hasTimeWindow ? "search_with_ignored_time_window" : "search" };
  }
  return { feed: mergedFeed, lens: "recent" };
}

interface RelatedActorField {
  field: string;
  target: string | null;
  values: ReturnType<typeof declaredActorValues>;
}

interface ManifestMetadata {
  actorFields: Map<string, RelatedActorField>;
  unreadableConnectorIds: ReadonlySet<string>;
  serviceNames: Map<string, string>;
  /** The fields of a stream whose value names a parent record (from relationships; see `streamBelongsTo`). */
  parentKeys: Map<string, readonly string[]>;
  /**
   * The stream's own declared content fields and their declared blob projections, whether or not it has
   * readable children. No declarations means unknown.
   */
  contentFields: Map<string, readonly string[]>;
  attachments: Map<string, readonly DeclaredAttachment[]>;
  /** Where a record of the stream with an empty title may borrow its name (see `streamTitleFromChild`). */
  childTitles: Map<string, ChildTitleSource & { allowTimelineLookup: boolean }>;
  feedRoles: Map<string, FeedRole>;
  recordLabels: Map<string, string>;
  recordTitleLabels: Map<string, string>;
  /**
   * Declared presentation ROLES (field name → role: which card SLOT a field
   * fills), keyed by connector::stream. The manifest-side parallel of
   * `declaredFieldTypes`: sourced from `schema.properties[field].x_pdpp_role`,
   * the same declaration the server surfaces as `field_capabilities[].role`.
   * The recent merged-timeline feed reads it to dispatch typed cards (message /
   * money / titled / …) without loading per-stream metadata first. Only streams
   * declaring at least one valid role appear; undeclared streams resolve to the
   * empty map (the honest generic card). Presentation-only.
   */
  declaredFieldRoles: Map<string, DeclaredFieldRoles>;
  /**
   * Declared presentation field types (field name → declared `type`), keyed by
   * connector::stream. Mirrors the read-contract's `field_capabilities[].type`:
   * sourced from `schema.properties[field].x_pdpp_type` or sandbox-shaped
   * `fields[]` / `schema.fields[]` declarations. Only populated for streams
   * whose manifest declares at least one type. Consumed read-only as the
   * preferred card-dispatch signal; never alters filter/grant/retrieval.
   */
  declaredFieldTypes: Map<string, DeclaredFieldTypes>;
  /** Field names from manifest schema.properties, keyed by connector::stream. */
  manifestFieldNames: Map<string, readonly string[]>;
  fieldSchemas: Map<string, Readonly<Record<string, unknown>>>;
  /**
   * Declared exact-filterable scalar field names per connector::stream — the
   * fields a `field:value` operator may push to the server as `filter[field]=`.
   * A field qualifies when it is declared in the manifest schema and its
   * declared presentation type is a scalar/exact type (not a blob or a nested
   * object/array), mirroring how the records list page filters declared fields.
   */
  serverFilterableFields: Map<string, Set<string>>;
  /** Stream display labels from manifest display.label, keyed by connector::stream. */
  streamDisplayLabels: Map<string, string>;
  timestampMetadata: Map<string, ListTimestampMetadata>;
}

type ListTimestampMetadata = SearchTimestampMetadata & {
  readonly listEventField?: string;
  readonly listTitleField?: string;
  readonly listActorFields?: readonly { readonly field: string; readonly name: boolean; readonly email: boolean }[];
};

const LIST_PERSON_NAME = /^\p{L}[\p{L}\p{M}'’.-]*(?:[ \t]+\p{L}[\p{L}\p{M}'’.-]*)*$/u;
const LIST_MAILBOX = /^[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i;

/** Only person-valued actor declarations are presentation evidence. Display names win over mailboxes. */
function listRecordPresentation(
  data: Record<string, unknown>,
  metadata: ListTimestampMetadata | undefined,
): Pick<ExplorerFeedEntry, "declaredListTitle" | "declaredListEventAt" | "declaredListSender"> {
  if (!metadata) return {};
  let name: string | undefined;
  let email: string | undefined;
  for (const actor of metadata.listActorFields ?? []) {
    const value = Object.hasOwn(data, actor.field) ? trimmedString(data[actor.field]) : null;
    if (!value || value.length > 120) continue;
    if (actor.email && LIST_MAILBOX.test(value)) email ??= value;
    if (actor.name && LIST_PERSON_NAME.test(value) && !/^[a-f]{8,}$/i.test(value)
      && (/\s/u.test(value) || (/^\p{Lu}\p{Ll}/u.test(value) && value.length <= 25))) name ??= value;
  }
  const title = metadata.listTitleField && Object.hasOwn(data, metadata.listTitleField)
    ? trimmedString(data[metadata.listTitleField]) : null;
  const time = metadata.listEventField && Object.hasOwn(data, metadata.listEventField)
    ? trimmedString(data[metadata.listEventField]) : null;
  return {
    declaredListTitle: title ? humanRecordTitle(title) : undefined,
    declaredListEventAt: time && parseTimestampValue(time) ? time : undefined,
    declaredListSender: name ?? email,
  };
}

function declaredListMetadata(properties: Record<string, unknown> | undefined):
  Pick<ListTimestampMetadata, "listEventField" | "listTitleField" | "listActorFields"> {
  const actors: NonNullable<ListTimestampMetadata["listActorFields"]>[number][] = [];
  let title: string | undefined;
  let event: string | undefined;
  for (const [field, raw] of Object.entries(properties ?? {})) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const property = raw as Record<string, unknown>;
    const role = property.x_pdpp_role;
    if (role === "primary-title") title ??= field;
    if (role === "event-time") event ??= field;
    if (role !== "actor") continue;
    const kind = property.x_pdpp_actor_kind;
    if (kind !== undefined && kind !== "person-name" && kind !== "email-address") continue;
    const name = kind === "person-name" || (kind === undefined && property.x_pdpp_type === "person");
    const email = name || kind === "email-address" || property.format === "email";
    if (name || email) actors.push({ field, name, email });
  }
  return { ...(title ? { listTitleField: title } : {}), ...(event ? { listEventField: event } : {}),
    ...(actors.length > 0 ? { listActorFields: actors } : {}) };
}

interface ManifestStream {
  consent_time_field?: unknown;
  cursor_field?: unknown;
  display?: StreamManifestEntry["display"] & { feed_role?: FeedRole };
  parent_streams?: string[];
  query?: { expand?: Array<{ name: string }>; range_filters?: Record<string, unknown> };
  relationships?: Array<{ cardinality?: unknown; foreign_key?: unknown; name: string; stream?: string }>;
  fields?: unknown;
  name: string;
  schema?: { properties?: Record<string, unknown>; fields?: unknown };
}

/** A non-empty trimmed string, or null. */
function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Collect declared types from sandbox-shaped `{ name, type }` declarations
 * (`fields[]` / `schema.fields[]`). First declaration of a field name wins;
 * the JSON Schema extension (collected separately) overrides afterwards.
 */
function collectFieldDeclarations(declarations: unknown, out: Record<string, DeclaredFieldTypes[string]>): void {
  if (!Array.isArray(declarations)) {
    return;
  }
  for (const decl of declarations) {
    if (!(decl && typeof decl === "object")) {
      continue;
    }
    const name = trimmedString((decl as { name?: unknown }).name);
    const type = trimmedString((decl as { type?: unknown }).type);
    if (name && type && !(name in out)) {
      out[name] = type;
    }
  }
}

/** Collect declared types from `schema.properties[field].x_pdpp_type`. */
function collectSchemaExtensionTypes(props: Record<string, unknown> | undefined, out: Record<string, DeclaredFieldTypes[string]>): void {
  if (!(props && typeof props === "object")) {
    return;
  }
  for (const [field, schema] of Object.entries(props)) {
    if (!(schema && typeof schema === "object")) {
      continue;
    }
    const type = trimmedString((schema as { x_pdpp_type?: unknown }).x_pdpp_type);
    if (type) {
      const meta = schema as {x_pdpp_currency?: string; x_pdpp_currency_field?: string};
      out[field] = meta.x_pdpp_currency || meta.x_pdpp_currency_field ? {type, currency: meta.x_pdpp_currency, currencyField: meta.x_pdpp_currency_field} : type;
    }
  }
}

/**
 * Extract a stream's declared presentation field types from its manifest, the
 * same way the reference server's `buildFieldCapabilities` does:
 *   1. a sandbox-shaped declaration in `fields[]` or `schema.fields[]`
 *      (`{ name, type }`), then
 *   2. `schema.properties[field].x_pdpp_type` (JSON Schema extension), which
 *      takes precedence per field.
 * Returns null when the stream declares no presentation type, so the assembler
 * keeps the current (heuristic) shape for un-annotated manifests.
 */
function extractDeclaredFieldTypes(stream: ManifestStream): DeclaredFieldTypes | null {
  const out: Record<string, DeclaredFieldTypes[string]> = {};
  collectFieldDeclarations(stream.fields, out);
  collectFieldDeclarations(stream.schema?.fields, out);
  collectSchemaExtensionTypes(stream.schema?.properties, out);
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Extract a stream's declared presentation ROLES from its manifest, mirroring the
 * reference server's role projection: `schema.properties[field].x_pdpp_role`
 * (the same source the server surfaces as `field_capabilities[].role`). Unknown
 * roles are dropped by `parseFieldRole` so they degrade to the honest generic
 * fallback (never a field-name guess). Returns the empty map when the stream
 * declares no valid role — so undeclared records take the generic key/value card.
 *
 * This is the manifest-side parallel of `extractDeclaredFieldTypes`: the recent
 * merged-timeline feed reads roles from the BUNDLED manifest (it never loads
 * per-stream metadata before first paint), exactly as it reads types, so the
 * roles must be indexed alongside the types — keyed by connector::stream.
 */
function extractDeclaredFieldRoles(stream: ManifestStream): DeclaredFieldRoles {
  const props = stream.schema?.properties;
  if (!(props && typeof props === "object")) {
    return EMPTY_DECLARED_FIELD_ROLES;
  }
  const entries: [string, FieldRole][] = [];
  for (const [field, schema] of Object.entries(props)) {
    if (!(schema && typeof schema === "object")) {
      continue;
    }
    const role = parseFieldRole((schema as { x_pdpp_role?: unknown }).x_pdpp_role);
    if (role) {
      entries.push([field, role]);
    }
  }
  return entries.length > 0 ? (Object.fromEntries(entries) as DeclaredFieldRoles) : EMPTY_DECLARED_FIELD_ROLES;
}

// Declared presentation types that are NOT server exact-filterable scalars: a
// blob is a binary affordance and nested object/array shapes are not top-level
// scalar filter keys.
const NON_FILTERABLE_DECLARED_TYPES = new Set(["blob", "object", "array", "json"]);

/**
 * The declared scalar field names a `field:value` operator may push to the
 * server as `filter[field]=`. A field qualifies when it is declared in the
 * manifest schema and (if it carries a declared presentation type) that type is
 * a scalar/exact type — never a blob or a nested object/array.
 */
function serverFilterableFieldsForStream(
  fieldNames: readonly string[] | undefined,
  declaredTypes: DeclaredFieldTypes | undefined
): Set<string> {
  const out = new Set<string>();
  for (const name of fieldNames ?? []) {
    const declaration = declaredTypes?.[name];
    const declaredType = (typeof declaration === "string" ? declaration : declaration?.type)?.toLowerCase();
    if (declaredType && NON_FILTERABLE_DECLARED_TYPES.has(declaredType)) {
      continue;
    }
    out.add(name);
  }
  return out;
}

/**
 * Union the declared exact-filterable field names across the in-scope feed
 * streams (filtered connections × selected streams). Extracted from
 * `assembleExplorerData` to keep that function within its complexity budget.
 */
function unionServerFilterableFields(
  filteredSummaries: readonly RefConnectorIdentitySummary[],
  filterStreamSet: ReadonlySet<string>,
  serverFilterableFields: ReadonlyMap<string, Set<string>>
): Set<string> {
  const union = new Set<string>();
  for (const summary of filteredSummaries) {
    for (const streamName of summary.streams ?? []) {
      if (filterStreamSet.size > 0 && !filterStreamSet.has(streamName)) {
        continue;
      }
      const key = searchTimestampMetadataKey(summary.connector_id, streamName);
      for (const field of serverFilterableFields.get(key) ?? []) {
        union.add(field);
      }
    }
  }
  return union;
}

/** The range operators declared for the selected time field. */
function declaredRangeOperators(stream: ManifestStream, field: unknown): readonly string[] {
  const declared = typeof field === "string" ? stream.query?.range_filters?.[field] : undefined;
  return Array.isArray(declared) ? declared.filter((operator): operator is string => typeof operator === "string") : [];
}

/** Build the per-stream metadata for one manifest stream, mutating the maps. */
function indexManifestStream(
  connectorId: string,
  stream: ManifestStream,
  maps: {
    declaredFieldRoles: Map<string, DeclaredFieldRoles>;
    declaredFieldTypes: Map<string, DeclaredFieldTypes>;
    manifestFieldNames: Map<string, readonly string[]>;
    fieldSchemas: Map<string, Readonly<Record<string, unknown>>>;
    serverFilterableFields: Map<string, Set<string>>;
    streamDisplayLabels: Map<string, string>;
    timestampMetadata: Map<string, ListTimestampMetadata>;
  }
): void {
  const key = searchTimestampMetadataKey(connectorId, stream.name);
  if (stream.display?.label) {
    maps.streamDisplayLabels.set(key, stream.display.label);
  }
  const eventTimeField = declaredEventTimeField(stream.schema?.properties);
  maps.timestampMetadata.set(key, {
    ...declaredListMetadata(stream.schema?.properties),
    consent_time_field: typeof stream.consent_time_field === "string" ? stream.consent_time_field : null,
    consent_time_range_operators: declaredRangeOperators(stream, stream.consent_time_field),
    event_time_field: eventTimeField,
    event_time_range_operators: declaredRangeOperators(stream, eventTimeField),
    cursor_field: typeof stream.cursor_field === "string" ? stream.cursor_field : null,
  });
  const props = stream.schema?.properties;
  const fieldNames = props && typeof props === "object" ? Object.keys(props) : undefined;
  if (props && fieldNames) {
    maps.fieldSchemas.set(key, props);
    maps.manifestFieldNames.set(key, fieldNames);
  }
  const declared = extractDeclaredFieldTypes(stream);
  if (declared) {
    maps.declaredFieldTypes.set(key, declared);
  }
  // Declared presentation ROLES (parallel to types): the manifest's
  // x_pdpp_role per field. Only index streams that declare at least one valid
  // role; undeclared streams resolve to EMPTY_DECLARED_FIELD_ROLES at lookup.
  const declaredRoles = extractDeclaredFieldRoles(stream);
  if (Object.keys(declaredRoles).length > 0) {
    maps.declaredFieldRoles.set(key, declaredRoles);
  }
  const filterable = serverFilterableFieldsForStream(fieldNames, declared ?? undefined);
  if (filterable.size > 0) {
    maps.serverFilterableFields.set(key, filterable);
  }
}

// The canonical short connector key the way STORED RECORDS carry it (e.g. "usaa").
// Bundled manifests set `connector_id` to the registry URI
// (https://registry.pdpp.dev/connectors/usaa) and `connector_key` to the plain
// key. Per-connector metadata is looked up against `record.connector_id` (the
// plain key), so it MUST be indexed by the plain key — keying by the URI silently
// missed EVERY lookup and collapsed all timeline display timestamps to emitted_at.
export function manifestConnectorKey(manifest: { connector_id: string; connector_key?: string }): string {
  if (typeof manifest.connector_key === "string" && manifest.connector_key.length > 0) {
    return manifest.connector_key;
  }
  // Fallback: strip a registry URL down to its last path segment.
  try {
    const url = new URL(manifest.connector_id);
    const last = url.pathname.split("/").filter(Boolean).at(-1);
    if (last) {
      return decodeURIComponent(last);
    }
  } catch {
    // not a URL — already a plain key
  }
  return manifest.connector_id;
}

async function buildManifestMetadata(dataSource: Pick<DashboardDataSource, "listConnectorManifests" | "readConnectorManifests">): Promise<ManifestMetadata> {
  const { manifests, unreadableConnectorIds } = dataSource.readConnectorManifests
    ? await dataSource.readConnectorManifests()
    : { manifests: await dataSource.listConnectorManifests(), unreadableConnectorIds: [] };
  const maps = {
    unreadableConnectorIds: new Set(unreadableConnectorIds),
    serviceNames: new Map<string, string>(),
    parentKeys: new Map<string, readonly string[]>(),
    contentFields: new Map<string, readonly string[]>(),
    attachments: new Map<string, readonly DeclaredAttachment[]>(),
    childTitles: new Map<string, ChildTitleSource & { allowTimelineLookup: boolean }>(),
    feedRoles: new Map<string, FeedRole>(),
    recordLabels: new Map<string, string>(),
    recordTitleLabels: new Map<string, string>(),
    actorFields: new Map<string, RelatedActorField>(),
    declaredFieldRoles: new Map<string, DeclaredFieldRoles>(),
    declaredFieldTypes: new Map<string, DeclaredFieldTypes>(),
    manifestFieldNames: new Map<string, readonly string[]>(),
    fieldSchemas: new Map<string, Readonly<Record<string, unknown>>>(),
    serverFilterableFields: new Map<string, Set<string>>(),
    streamDisplayLabels: new Map<string, string>(),
    timestampMetadata: new Map<string, ListTimestampMetadata>(),
  };
  for (const manifest of manifests) {
    const connectorKey = manifestConnectorKey(manifest);
    maps.serviceNames.set(connectorKey, dataSourceServiceName(manifest, connectorKey));
    const summary = (manifest as {mobile?: {pageshim?: {summary?: {stream?: string; singular?: string}}}}).mobile?.pageshim?.summary;
    if (summary?.stream && summary.singular?.trim()) {
      maps.recordLabels.set(searchTimestampMetadataKey(connectorKey, summary.stream), humanizeFieldLabel(summary.singular));
    }
    for (const stream of (manifest.streams ?? []) as ManifestStream[]) {
      indexManifestStream(connectorKey, stream, maps);
      const streams = manifest.streams as ManifestStream[];
      const key = searchTimestampMetadataKey(connectorKey, stream.name);
      maps.recordTitleLabels.set(key, streamSingularLabel(stream.name, stream, summary));
      maps.feedRoles.set(key, streamFeedRole(stream, streams));
      maps.parentKeys.set(key, streamBelongsTo(stream, streams).map((parent) => parent.foreignKey));
      maps.contentFields.set(key, judgedRecordTextFields(stream, streams));
      const field = fieldForRole(maps.declaredFieldRoles.get(key) ?? EMPTY_DECLARED_FIELD_ROLES, "actor");
      const target = actorRelationTarget(stream.relationships, field);
      if (field && target !== undefined) {
        const schema = stream.schema?.properties?.[field] as { x_pdpp_actor_values?: unknown } | undefined;
        maps.actorFields.set(key, { field, target, values: declaredActorValues(schema?.x_pdpp_actor_values) });
      }
      maps.attachments.set(key, attachmentFields(stream.schema?.properties));
      const childTitle = streamTitleFromChild(stream, streams);
      if (childTitle) {
        // A reverse-only edge can use the exact-connection fallback when the
        // child's key does not have the prefix the server projection reads.
        const indexed = stream.relationships?.some((relation) =>
          relation.cardinality === "has_many" && relation.stream === childTitle.stream &&
          relation.foreign_key === childTitle.foreignKey);
        maps.childTitles.set(key, { ...childTitle, allowTimelineLookup: !indexed });
      }
    }
  }
  return maps;
}

/** A value a person could read or open: text, a number, a true flag, a list or object with something in it. */
function hasValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.length > 0;
  return value !== null && typeof value === "object" && Object.keys(value).length > 0;
}

/** The manifest's facts about a stream and this record's own values, attached to each feed entry. */
function withManifestFacts(entry: ExplorerFeedEntry, meta: ManifestMetadata): ExplorerFeedEntry {
  const key = searchTimestampMetadataKey(entry.connectorId, entry.stream);
  const { presentFields, ...rest } = entry;
  const present = new Set(presentFields ?? []);
  const content = meta.contentFields.get(key) ?? [];
  return {
    ...rest,
    // Contained only when this record's own parent key has a value: an optional parent left empty contains nothing.
    belongsToParent: (meta.parentKeys.get(key) ?? []).some((field) => present.has(field)),
    // A rendered child line already supplies visible text. Otherwise use only declared parent content.
    hasOwnContent: rest.hasOwnContent === true || (content.length === 0 || presentFields === undefined)
      ? rest.hasOwnContent
      : content.some((field) => present.has(field)),
    feedRole: meta.feedRoles.get(key),
    recordLabel: meta.recordLabels.get(key),
    recordTitleLabel: meta.recordTitleLabels.get(key),
    sourceName: meta.serviceNames.get(manifestConnectorKey({ connector_id: entry.connectorId })) ?? entry.sourceName,
  };
}

/** Records of a page that may be named from a child at most this many at once; the rest keep the date. */
const CHILD_NAME_LOOKUPS_PER_PAGE = 12;
const CHILD_NAME_DEADLINE_MS = 1_000;

/** The text a person reads as a name: not blank, and not a placeholder such as "(no subject)". */
function titleText(value: unknown): string | undefined {
  return typeof value === "string" ? humanRecordTitle(value) : undefined;
}

/**
 * Name an untitled record from the first record of the child stream its manifest declares
 * (`streamTitleFromChild`). Timeline rows with a parent-declared indexed edge use only the bounded
 * server projection. A reverse-only edge can fall back to the exact foreign-key query when that
 * projection finds no title. The lookup asks the source once per record, only for records whose
 * own title is empty and whose connection is known exactly (a record whose connection is missing or only
 * matched by source type could read another account's parent), and a failed or empty answer leaves
 * the record as it was.
 */
async function nameEntriesFromFirstChild(
  entries: ExplorerFeedEntry[],
  meta: ManifestMetadata,
  dataSource: Partial<Pick<DashboardDataSource, "queryRecords">>
): Promise<ExplorerFeedEntry[]> {
  const queryRecords = dataSource.queryRecords;
  if (!queryRecords) {
    return entries;
  }
  const wanted = entries
    .map((entry, index) => ({ entry, index, source: meta.childTitles.get(searchTimestampMetadataKey(entry.connectorId, entry.stream)) }))
    .filter((item): item is { entry: ExplorerFeedEntry; index: number; source: ChildTitleSource & { allowTimelineLookup: boolean } } =>
      item.source !== undefined &&
      (!Object.hasOwn(item.entry, "timelineInstanceId") || item.source.allowTimelineLookup) &&
      item.entry.connectionKnown === true &&
      !titleText(item.entry.preview?.title) && !item.entry.snippet)
    .slice(0, CHILD_NAME_LOOKUPS_PER_PAGE);
  if (wanted.length === 0) {
    return entries;
  }
  const deadlineAt = Date.now() + CHILD_NAME_DEADLINE_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, CHILD_NAME_DEADLINE_MS);
  });
  const result = [...entries];
  const lookups = wanted.map(async ({ entry, index, source }) => {
    try {
      const page = await queryRecords(entry.connectorId, source.stream, {
        connectionId: entry.connectionId,
        count: "none",
        deadlineAt,
        filter: { [source.foreignKey]: entry.recordId },
        limit: 1,
        signal: controller.signal,
        // The child's own declared order, earliest first; a child declaring none keeps the source's default order.
        ...(source.orderField ? { sort: source.orderField } : { order: "asc" as const }),
      });
      const title = titleText(page.data[0]?.data[source.titleField]);
      if (title && !controller.signal.aborted) {
        result[index] = { ...entry, preview: { ...(entry.preview ?? { kind: "titled" }), title } as ExplorerFeedEntry["preview"] };
      }
    } catch {
      // A name is optional. Keep the original row if its child could not be read.
    }
  });
  try {
    await Promise.race([Promise.all(lookups), deadline]);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** Enrich the records already on the page, sharing one sender budget across the feed and Upcoming. */
async function presentFeedEntries(
  feed: ExplorerFeedEntry[],
  upcoming: ExplorerFeedEntry[],
  meta: ManifestMetadata,
  dataSource: Partial<Pick<DashboardDataSource, "getStreamMetadata" | "queryRecords">>,
): Promise<{ feed: ExplorerFeedEntry[]; upcoming: ExplorerFeedEntry[] }> {
  const entries = [...feed, ...upcoming];
  const sender = (entry: ExplorerFeedEntry) => meta.actorFields.get(searchTimestampMetadataKey(entry.connectorId, entry.stream));
  const lookups = entries.flatMap((entry, key) => {
    const relation = sender(entry);
    const actorId = (entry as ExplorerFeedEntry & { [ACTOR_VALUE]?: string })[ACTOR_VALUE];
    const connectionIsExact = !entry.connectionInferred &&
      (!Object.hasOwn(entry, "timelineInstanceId") || !!entry.timelineInstanceId);
    if (!(relation?.target && connectionIsExact && entry.connectionId && actorId)) return [];
    const actorClass = relation.values?.[actorId];
    if (actorClass === "self" || actorClass === "service" || actorClass === "step") return [];
    return [{ key, actorId, connectionId: entry.connectionId, connectorId: entry.connectorId, stream: relation.target }];
  });
  const [namedFeed, names] = await Promise.all([
    nameEntriesFromFirstChild(feed, meta, dataSource),
    readRelatedActorNames(lookups, dataSource),
  ]);
  const presented = [...namedFeed, ...upcoming].map((entry, key): ExplorerFeedEntry => {
    const { [ACTOR_VALUE]: actorId, ...shown } = entry as ExplorerFeedEntry & { [ACTOR_VALUE]?: string };
    const relation = sender(entry);
    if (!relation) return shown;
    const name = names.get(key);
    const actorClass = actorId ? relation.values?.[actorId] : undefined;
    const by = actorClass === "self" || actorClass === "service" ? { who: actorClass } as const
      : name ? { who: "other" as const, name } : null;
    if (!shown.preview && !by) return { ...shown, declaredListSender: undefined };
    const { titleFallback, ...preview } = shown.preview ?? { kind: "titled" as const };
    // The stored sender is a key of the linked record: only the name found for it may be shown.
    delete preview.actorFilterValue;
    delete preview.author;
    const fallback = titleFallback && {
      titleRoleDeclared: titleFallback.titleRoleDeclared,
      ...(titleFallback.bodyFirstLine !== undefined && { bodyFirstLine: titleFallback.bodyFirstLine }),
    };
    return {
      ...shown,
      declaredListSender: by?.who === "other" ? by.name : undefined,
      preview: {
        ...preview,
        fields: preview.fields?.filter(field => field.name !== relation.field),
        declaredAuthor: by,
        ...(by?.who === "other" && { author: by.name }),
        ...(fallback && { titleFallback: fallback }),
      },
    };
  });
  return { feed: presented.slice(0, feed.length), upcoming: presented.slice(feed.length) };
}

/**
 * The one place a feed entry's source and account are named, from its exact connection (matched by its own id, never
 * by service). Every lens builds its entries its own way (the timeline, a date range, keyword and hybrid search); this
 * runs after all of them, so no lens names a connection by itself.
 *
 * A connected source keeps the service as its source and its account beside it. A source that was removed, with its
 * records kept, has one standalone name ("Steam (removed)", "Steam · scene-account (removed)") as its source and no
 * account, so a line that joins the two shows that name once, whole.
 */
function withConnectionIdentity(
  entries: readonly ExplorerFeedEntry[], summaries: readonly TimelineSource[], formatSourceDate?: (date: string) => string,
): ExplorerFeedEntry[] {
  const byId = new Map<string, TimelineSource>();
  for (const summary of summaries) {
    byId.set(summary.connection_id, summary);
    if (summary.connector_instance_id) byId.set(summary.connector_instance_id, summary);
  }
  const names = connectionPresentationNames(summaries, formatSourceDate);
  return entries.map((entry) => {
    if (!entry.connectionId) return entry;
    const summary = byId.get(entry.connectionId);
    const name = summary && names.get(summary.connection_id);
    if (!name) {
      // The connection's facts could not be read: name the service only. Never decide from the service whether it
      // was removed, and never borrow another connection's account.
      return { ...entry, accountLabel: "", connectionDisplayName: entry.sourceName ?? formatConnectionDisplayName(null, null, entry.connectorId) };
    }
    if (summary && isArchivedSource({ source_visibility: summary.source_visibility ?? null })) {
      return { ...entry, accountLabel: "", connectionDisplayName: name.line, sourceName: name.line };
    }
    return { ...entry, accountLabel: name.under ?? "", connectionDisplayName: name.line, sourceName: name.title };
  });
}

/**
 * `summaries` plus the exact summary of every other connection `entries` name, read by id (one read per id). A
 * connection whose read fails stays unknown, and its rows name the service only (see `withConnectionIdentity`).
 */
async function withShownConnectionFacts<S extends TimelineSource>(
  summaries: readonly S[],
  entries: readonly ExplorerFeedEntry[],
  dataSource: ExactConnectionReader,
): Promise<(S | RefConnectorIdentitySummary)[]> {
  const known = new Set(summaries.flatMap((summary) => [summary.connection_id, summary.connector_instance_id]));
  const missing = [...new Set(entries.flatMap((entry) => (entry.connectionId && !known.has(entry.connectionId) ? [entry.connectionId] : [])))];
  const read = await Promise.all(missing.map((id) => resolveExactSelectedSummaries([id], dataSource).catch(() => [])));
  return [...summaries, ...read.flat()];
}

/**
 * Present a bounded timeline on other owner surfaces with Explore's exact metadata and identity rules. `sources` may be
 * part of the inventory (Home reads a bounded number of pages): a shown record whose connection is not among them is
 * named from that connection's exact facts, read by id, never from another connection of the same service.
 */
export async function presentTimelineRecords(
  records: ExploreTimelinePage["data"],
  sources: readonly TimelineSource[],
  dataSource: Pick<DashboardDataSource, "listConnectorManifests"> & ExactConnectionReader & Partial<Pick<DashboardDataSource, "getStreamMetadata" | "queryRecords">>,
  formatSourceDate?: (date: string) => string,
): Promise<ExplorerFeedEntry[]> {
  const meta = await buildManifestMetadata(dataSource);
  const entries = records.map(record => timelineRecordToEntry(record, sources, meta.declaredFieldTypes,
    meta.declaredFieldRoles, meta.manifestFieldNames, meta.timestampMetadata, meta.attachments, meta.fieldSchemas)).map(entry => withManifestFacts(entry, meta));
  const identities = await withShownConnectionFacts(sources, entries, dataSource);
  return (await presentFeedEntries(withConnectionIdentity(entries, identities, formatSourceDate), [], meta, dataSource)).feed;
}

function resolvePeekConnection(
  parsed: { connectorId: string; connectionId: string | null },
  byConnectionId: ReadonlyMap<string, RefConnectorIdentitySummary>
): RefConnectorIdentitySummary | null {
  // Prefer the concrete `connection_id` carried in the peek param.
  if (parsed.connectionId) {
    const direct = byConnectionId.get(parsed.connectionId);
    if (direct?.connector_id === parsed.connectorId) {
      return direct;
    }
    for (const summary of byConnectionId.values()) {
      if (summary.connector_id === parsed.connectorId && summary.connector_instance_id === parsed.connectionId) {
        return summary;
      }
    }
    return null;
  }
  // No concrete connection: resolve only when exactly one visible connection
  // has that connector type. Otherwise use connector-id default scope.
  const matches: RefConnectorIdentitySummary[] = [];
  for (const summary of byConnectionId.values()) {
    if (summary.connector_id === parsed.connectorId) {
      matches.push(summary);
    }
  }
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export async function buildPeek(
  raw: string | undefined,
  byConnectionId: ReadonlyMap<string, RefConnectorIdentitySummary>,
  dataSource: DashboardDataSource,
  rsBaseUrl: string
): Promise<ExplorerPeekData | null> {
  const parsed = parseExplorerPeekParam(raw);
  if (!parsed) {
    return null;
  }
  let connection = resolvePeekConnection(parsed, byConnectionId);
  let readUrl = "";

  try {
    // The facet rail is only one page. Resolve an off-page row by its own id,
    // not by connector type; the summary route can return a canonical sibling.
    if (parsed.connectionId && !connection) {
      const exactPage = await dataSource.listConnectorSummaries({
        connectionRouteId: parsed.connectionId,
        profile: "identity_inventory",
      }).catch(() => null);
      connection = exactPage ? resolvePeekConnection(parsed, summaryByConnectionId(exactPage.data)) : null;
      if (!connection) {
        throw new Error(RECORD_ADDRESS_UNAVAILABLE);
      }
    }
    // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
    const connectorInstanceId = connection?.connector_instance_id ?? connection?.connection_id ?? null;
    readUrl = buildPeekReadUrl({
      connectorId: parsed.connectorId,
      connectorInstanceId,
      recordId: parsed.recordId,
      rsBaseUrl,
      stream: parsed.stream,
    });
    const record = await dataSource.getRecord(parsed.connectorId, parsed.stream, parsed.recordId, {
      connectorInstanceId,
    });
    const rawData = recordData(record.data);
    // `null` means the field policy could not be read; the body is then never sent.
    let fieldCapabilities: ExplorerFieldCapability[] | null = null;
    let peekStreamMetadata: SearchTimestampMetadata | null = null;
    try {
      const metadata = await dataSource.getStreamMetadata(parsed.connectorId, parsed.stream, { connectorInstanceId });
      fieldCapabilities = hasFieldCapabilities(metadata) ? fieldCapabilitiesFromMetadata(metadata) : null;
      peekStreamMetadata = {
        event_time_field: declaredEventTimeField(undefined, metadata.field_capabilities),
        consent_time_field:
          typeof (metadata as Record<string, unknown>).consent_time_field === "string"
            ? ((metadata as Record<string, unknown>).consent_time_field as string)
            : null,
        cursor_field:
          typeof (metadata as Record<string, unknown>).cursor_field === "string"
            ? ((metadata as Record<string, unknown>).cursor_field as string)
            : null,
      };
    } catch {
      fieldCapabilities = null;
    }
    // Drop withheld fields before deriving anything from the body or serializing it to the client.
    const data = omitWithheldFields(rawData, fieldCapabilities);
    if (data === null || fieldCapabilities === null) {
      return {
        bodyJson: null,
        connectionDisplayName: connection ? connectorSummaryDisplayName(connection) : null,
        // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
        connectionId: parsed.connectionId ?? connection?.connection_id ?? null,
        connectorId: parsed.connectorId,
        emittedAt: record.emitted_at,
        // Logged, not shown: the inspector shows its could-not-load words with "try again" for any peek error.
        error: "field permissions could not be read",
        fields: [],
        readUrl,
        recordId: parsed.recordId,
        semanticTimestamp: null,
        stream: parsed.stream,
      };
    }
    const peekSemantic = pickSearchDisplayTimestamp({
      data,
      emittedAt: record.emitted_at,
      metadata: peekStreamMetadata,
    });
    // Structural check, not value-equality: an authored time can legitimately
    // equal the ingest time, and we must still show it as the authored date.
    const semanticTimestamp =
      peekSemantic.isSemantic && peekSemantic.field !== null
        ? { field: peekSemantic.field, label: peekSemantic.label, value: peekSemantic.value }
        : null;
    return {
      bodyJson: JSON.stringify(data, null, 2),
      connectionDisplayName: connection ? connectorSummaryDisplayName(connection) : null,
      // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
      connectionId: parsed.connectionId ?? connection?.connection_id ?? null,
      connectorId: parsed.connectorId,
      emittedAt: record.emitted_at,
      error: null,
      fields: buildPeekFields(data, fieldCapabilities, parsed.connectionId ?? connection?.connection_id),
      readUrl,
      recordId: parsed.recordId,
      semanticTimestamp,
      stream: parsed.stream,
    };
  } catch (err) {
    return {
      bodyJson: null,
      connectionDisplayName: connection ? connectorSummaryDisplayName(connection) : null,
      // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
      connectionId: parsed.connectionId ?? connection?.connection_id ?? null,
      connectorId: parsed.connectorId,
      emittedAt: "",
      error: err instanceof Error ? err.message : String(err),
      fields: [],
      readUrl,
      recordId: parsed.recordId,
      semanticTimestamp: null,
      stream: parsed.stream,
    };
  }
}

export interface ExplorerSearchParams {
  /** Order of a search: "recent" = newest first, by words. Anything else = best match. */
  search_sort?: string;
  /**
   * ISO timestamp of the snapshot anchor forwarded from a prior page load.
   * When present, records with emitted_at > anchor are counted as newSinceAnchor.
   * On first load (no cursor) the assembler creates a fresh anchor.
   */
  anchor?: string;
  connection?: string | string[];
  /**
   * Opaque continuation for the connector-summary facet page (Sources/facet
   * rail), DISTINCT from `cursor`/`cursors` which page the record feed. Empty
   * = facet page 1.
   */
  connections_page_cursor?: string;
  /**
   * Opaque cursor for lexical search pagination. Cleared when the query changes.
   */
  cursor?: string;
  /**
   * Accumulating cursor TRAIL for the recent merged-timeline lens
   * (`cursors=c1,c2,…`). Each element is a `next_cursor` produced by a prior
   * page; the assembler fetches page 1 (no cursor) + each trail cursor in order
   * and CONCATENATES the entries so "Load more" appends rather than replaces.
   * Empty/absent = first page. Reset (dropped) on any feed-defining change
   * (query / sort / filters / range), exactly like `cursor`.
   */
  cursors?: string | string[];
  /**
   * Feed sort direction for the recent merged-timeline lens. "newest" (default)
   * = newest-first browse; "oldest" = the order=oldest re-page that walks the
   * server keyset ASCENDING from the earliest record forward (the honest
   * replacement for the old client-side window reverse). Feed-defining: a flip
   * resets the cursor trail upstream. Only meaningful for the empty-query feed.
   */
  order?: string;
  peek?: string;
  q?: string;
  since?: string;
  stream?: string | string[];
  /**
   * Upcoming (future) accumulating cursor trail (`ucursors=u1,u2,…`). "Load more
   * upcoming" appends the upcoming_next_cursor so revealed future records stay
   * visible. Empty/absent = the page-1 head only; reset on any feed-defining change.
   */
  ucursors?: string | string[];
  until?: string;
  /**
   * EXCLUDED connection ids (`xconnection=…`, repeatable). The facet "is not"
   * toggle (Linear) and the `-con:` operator (Gmail/Stripe) both land here, so
   * "everything except X" is ONE canonical query. The recent-lens feed applies
   * exclusion as a defence-in-depth post-filter over the loaded window (the
   * merged-timeline endpoint has no `connection!=` param yet — a recorded
   * follow-up); facet counts stay honest ("in view"), so no count is faked.
   */
  xconnection?: string | string[];
  /** EXCLUDED stream names (`xstream=…`, repeatable). Mirrors `xconnection`. */
  xstream?: string | string[];
}

/**
 * Assemble RecordsExplorerData from search params and a data source.
 *
 * The live page supplies liveDashboardDataSource and getRsInternalUrl().
 * The sandbox page supplies sandboxDashboardDataSource and the illustrative
 * RS base domain. Neither page duplicates feed or peek logic.
 */

// ─── Over-time chart volume band (the honesty engine) ─────────────────────
//
// The bars come from the SERVER over-time bucket aggregate (true per-bucket
// totals over the index-scoped corpus), NOT from loaded feed entries. A SINGLE
// index-backed call (`listExploreRecordBuckets` → `GET /_ref/explore/records/
// buckets`) returns DENSE zero-filled calendar buckets plus an EXACT reachable
// `extent.count`, scoped to the SAME in-scope (connection, stream) targets the
// feed shows. This replaces the prior per-(connection, stream)
// `aggregateRecordsByTime` fan-out with one call on the critical path. Bucketing is
// UTC to MATCH the feed's day-grouping (design §4.3).

interface ChartTarget {
  connectionId: string | null;
  connectorId: string;
  connectorInstanceId: string | null;
  stream: string;
}

// The over-time chart now uses one server-side bucket endpoint. Do not cap the
// client target list here: truncating targets would make `extent.count` smaller
// than the reachable default browse corpus.

/**
 * Resolve ONE (summary, stream) into the structural scope for the server bucket
 * endpoint, or null when it is out of scope (filtered/excluded).
 */
function resolveChartTarget(
  summary: RefConnectorIdentitySummary,
  streamName: string,
  filterStreams: ReadonlySet<string>,
  excludeStreams: ReadonlySet<string>
): ChartTarget | null {
  if (filterStreams.size > 0 && !filterStreams.has(streamName)) {
    return null;
  }
  if (excludeStreams.size > 0 && excludeStreams.has(streamName)) {
    return null;
  }
  return {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
    connectionId: summary.connection_id ?? null,
    connectorId: summary.connector_id,
    // biome-ignore lint/suspicious/noUnnecessaryConditions: The declared public input remains defensive at this boundary; removing the guard would reduce runtime tolerance.
    connectorInstanceId: summary.connector_instance_id ?? summary.connection_id ?? null,
    stream: streamName,
  };
}

/** Resolve the in-scope (connection, stream) targets that declare a time field. */
function chartTargets(
  filteredSummaries: readonly RefConnectorIdentitySummary[],
  filterStreams: ReadonlySet<string>,
  excludeStreams: ReadonlySet<string>
): { targets: ChartTarget[]; partial: boolean } {
  const targets: ChartTarget[] = [];
  for (const summary of filteredSummaries) {
    for (const streamName of summary.streams ?? []) {
      const target = resolveChartTarget(summary, streamName, filterStreams, excludeStreams);
      if (!target) {
        continue;
      }
      targets.push(target);
    }
  }
  return { partial: false, targets };
}

/**
 * Compute the over-time chart's bucket-request INPUTS for the active filtered set,
 * WITHOUT awaiting the 3.6s server bucket call. Returns null when the chart should
 * not render (no source selected, a free-text search, a `relevance_bounded` set — no honest exhaustive
 * time-distribution — or no in-scope targets at all). The actual bucket aggregate
 * is loaded client-side post-mount via the `loadExploreBuckets` server action so
 * the feed paints immediately (Linear/Vercel "list instant, chart fills in").
 *
 * The (connection, stream) scope is derived from the SAME `chartTargets` over
 * `filteredSummaries` the old inline load used, so the deferred bars reconcile
 * with the feed's structural scope (chart scope == feed scope), and the gate is
 * the SAME `chartIsVisible` — search-suppression is byte-for-byte preserved, just
 * moved off the await path. The resulting `total` is the server's exact count
 * within the chart's date range.
 */
function computeBucketRequest(args: {
  descriptor: SetDescriptor;
  sourceSelected: boolean;
  /**
   * True when the feed is a free-text SEARCH result. The chart is suppressed in
   * that case: the aggregate endpoint structurally cannot scope to the query, so
   * its bars would sum the FULL corpus while the feed shows only the matches — a
   * caption-vs-bars lie. A search result-set is not an honest time-distribution.
   */
  fromSearch: boolean;
  filteredSummaries: readonly RefConnectorIdentitySummary[];
  filterStreams: ReadonlySet<string>;
  excludeConnections: ReadonlySet<string>;
  excludeStreams: ReadonlySet<string>;
  since: string;
  until: string;
  timestampMetadata: ReadonlyMap<string, SearchTimestampMetadata>;
}): ExploreBucketRequest | null {
  // Visibility gating: suppress over a set with no honest exhaustive
  // time-distribution (relevance_bounded) AND over any free-text search lens
  // (the aggregate cannot scope to the query). design §4.1 / §5.
  if (!args.sourceSelected || !chartIsVisible(args.descriptor.kind, args.fromSearch)) {
    return null;
  }
  const { targets: allTargets } = chartTargets(args.filteredSummaries, args.filterStreams, args.excludeStreams);
  const dateWindow = Boolean(args.since || args.until);
  const scoped = dateWindow ? allTargets.filter(t => !(t.connectionId && args.excludeConnections.has(t.connectionId))) : allTargets;
  const hasTime = (target: ChartTarget) => {
    const metadata = lookupSearchTimestampMetadata(args.timestampMetadata, target.connectorId, target.stream);
    return Boolean(metadata?.consent_time_field || metadata?.event_time_field);
  };
  const targets = dateWindow ? scoped.filter(hasTime) : scoped;
  if (targets.length === 0) {
    return null;
  }

  // Scope the deferred bucket call to the SAME structural (connection, stream)
  // targets the fan-out queried — so the bars reconcile with the feed's structural
  // scope. Deriving from `targets` reproduces the prior per-target scope exactly
  // (an excluded stream never became a target; a connection-filtered feed yields
  // only its connections), with NO all-corpus leak.
  const connections = uniqueStrings(
    targets.map((t) => t.connectionId).filter((id): id is string => typeof id === "string" && id.length > 0)
  );
  const streams = uniqueStrings(targets.map((t) => t.stream));
  // The chart endpoint accepts connection and stream sets, not connection/stream
  // pairs. If their cross-product would count an undated kind the list omitted,
  // there is no truthful aggregate to show. Keep the date-range list instead.
  if (dateWindow && (targets.some(t => !t.connectionId) || scoped.some(t => !hasTime(t) && (!t.connectionId || connections.includes(t.connectionId)) && streams.includes(t.stream)))) {
    return null;
  }

  const defaultRange = !args.since && !args.until;
  const now = Date.now();
  return {
    connections,
    defaultRange,
    descriptorKind: args.descriptor.kind,
    // EXCLUDED connections: `chartTargets` iterates `filteredSummaries` (the
    // INCLUDE-filtered set) and does NOT drop the `-con:` exclusions, so an
    // excluded connection's streams DO land in `connections` above. Carry the
    // exclusion so the deferred aggregate drops them server-side — otherwise the
    // chart would count a connection the feed hid (chart scope != feed scope, bars
    // overstating the reachable distribution). The feed already excludes them.
    excludeConnections: [...args.excludeConnections],
    // Excluded streams are already absent from `targets`; carry the set so the
    // action re-asserts the same exclusion server-side (defense in depth — the
    // include scope already narrows it, but passing it keeps the request honest).
    excludeStreams: [...args.excludeStreams],
    fromSearch: args.fromSearch,
    since: defaultRange ? new Date(now - 30 * 86_400_000).toISOString() : args.since,
    streams,
    until: defaultRange ? new Date(now).toISOString() : args.until,
  };
}

// Parse the pagination and cursor state from URL search params.
// Extracted from assembleExplorerData to keep that function within its complexity budget.
function parsePageParams(
  params: ExplorerSearchParams,
  query: string,
  supportsTimelineDirection: boolean
): {
  feedDirection: "asc" | "desc";
  searchCursor: string | null;
  cursorTrail: string[];
  upcomingTrail: string[];
  rawAnchor: string | null;
  isFirstPage: boolean;
  snapshotAnchorFallback: string | null;
} {
  // "oldest" direction is only active when the server explicitly supports true ascending keyset paging.
  const feedDirection: "asc" | "desc" = supportsTimelineDirection && params.order === "oldest" ? "asc" : "desc";
  const searchCursor = typeof params.cursor === "string" && params.cursor.length > 0 ? params.cursor : null;
  const cursorTrail = parseCursorTrail(params.cursors);
  const upcomingTrail = parseCursorTrail(params.ucursors);
  const rawAnchor = typeof params.anchor === "string" && params.anchor.length > 0 ? params.anchor : null;
  const isFirstPage = !(searchCursor || cursorTrail.length > 0 || rawAnchor);
  const snapshotAnchorFallback = rawAnchor ?? (query ? null : new Date().toISOString());
  return {
    cursorTrail,
    feedDirection,
    isFirstPage,
    rawAnchor,
    searchCursor,
    snapshotAnchorFallback,
    upcomingTrail,
  };
}

/** Max connector-summary page size for the Explore facet rail — the reference's own bound (`CONNECTOR_SUMMARY_PAGE_LIMIT_MAX`). */
const EXPLORE_CONNECTIONS_PAGE_LIMIT = 100;

interface ExploreConnectionsFacetResult {
  connections: ExplorerConnectionFacet[];
  connectionsPageError: string | null;
  connectionsPageHasMore: boolean;
  connectionsPageIsPaged: boolean;
  connectionsPageNextCursor: string | undefined;
  /** Facet page summaries merged with the exact-selection lookup — the authoritative set for filtering. */
  summaries: RefConnectorIdentitySummary[];
}

/**
 * Load the Explore facet rail: ONE bounded connector-summary page (never the
 * exhaustive fold) for the sidebar's pageable option list, PLUS a separate
 * exact lookup for every `?connection=` selection
 * (`resolveExactSelectedSummaries`) so paging the rail can never silently
 * drop a selected connection's records just because it isn't on the
 * currently-displayed page. A malformed/rejected facet-page continuation
 * (including an immediate self-loop — see `validateFacetPageEnvelope`'s doc)
 * is caught here (never left to propagate to the route's generic error
 * boundary) and surfaced as `connectionsPageError` so the canvas can render
 * the same explicit restart affordance every other pager in this codebase
 * uses — that failure never affects the independently-resolved selection.
 */
async function loadExploreConnectionsFacet(
  params: ExplorerSearchParams,
  selectedConnectionIds: readonly string[],
  dataSource: DashboardDataSource,
  formatSourceDate?: (date: string) => string,
): Promise<ExploreConnectionsFacetResult> {
  const requestedFacetCursor =
    typeof params.connections_page_cursor === "string" ? params.connections_page_cursor : undefined;

  const [facetPageResult, exactSelectedSummaries] = await Promise.all([
    dataSource
      .listConnectorSummaries({
        cursor: requestedFacetCursor,
        limit: EXPLORE_CONNECTIONS_PAGE_LIMIT,
        profile: "identity_inventory",
      })
      .then((page) => validateFacetPageEnvelope<RefConnectorIdentitySummary>(requestedFacetCursor, page))
      .catch((err: unknown) => ({
        error: err instanceof Error ? err.message : "Could not load the connections list.",
        hasMore: false,
        items: [] as RefConnectorIdentitySummary[],
        nextCursor: undefined,
      })),
    resolveExactSelectedSummaries(selectedConnectionIds, dataSource),
  ]);
  const facetPageSummaries = facetPageResult.error ? [] : facetPageResult.items;
  const labels = sourceAccountLabels([...facetPageSummaries, ...exactSelectedSummaries.filter(
    (summary) => !facetPageSummaries.some(({ connection_id }) => connection_id === summary.connection_id)
  )]);
  const withLabel = (summary: RefConnectorIdentitySummary) => ({
    ...summary,
    connection_account_label: labels.get(summary.connection_id),
  });
  const labelledPage = facetPageSummaries.map(withLabel);

  // Merge the exact-selection lookup into the facet page's summaries so every
  // OTHER consumer (record filtering, peek lookups, chart targets) sees a
  // selected connection regardless of which facet page the rail is showing —
  // including when the facet page itself failed to load. The facet page's
  // own copy wins on id collision (same data, no-op either way).
  const summariesById = new Map(exactSelectedSummaries.map((s) => [s.connection_id, withLabel(s)] as const));
  for (const s of labelledPage) {
    summariesById.set(s.connection_id, s);
  }

  const names = connectionPresentationNames([...summariesById.values()], formatSourceDate);
  return {
    connections: labelledPage.map(summary => toConnectionFacet(
      summary, names.get(summary.connection_id)
    )).sort((a, b) => compareNames(a.displayName, b.displayName)),
    connectionsPageError: facetPageResult.error,
    connectionsPageHasMore: facetPageResult.error ? false : facetPageResult.hasMore,
    connectionsPageIsPaged: requestedFacetCursor !== undefined,
    connectionsPageNextCursor: facetPageResult.error ? undefined : facetPageResult.nextCursor,
    summaries: [...summariesById.values()],
  };
}

/**
 * Assemble the data the Explorer canvas renders.
 */
export async function assembleExplorerData(
  params: ExplorerSearchParams,
  dataSource: DashboardDataSource,
  rsBaseUrl: string,
  formatSourceDate?: (date: string) => string,
  timeZone = "UTC",
): Promise<RecordsExplorerData> {
  const query = (params.q ?? "").trim();
  const selectedConnectionIds = uniqueStrings(asStringArray(params.connection));
  const selectedStreams = uniqueStrings(asStringArray(params.stream));
  // EXCLUDED selections (facet "is not" / `-con:`/`-stream:`). A connection/stream
  // that is BOTH included and excluded is a contradiction; the include wins (the
  // explicit positive scope), and the exclude is dropped so the URL stays coherent.
  const excludeConnectionIds = uniqueStrings(asStringArray(params.xconnection)).filter(
    (id) => !selectedConnectionIds.includes(id)
  );
  const excludeStreams = uniqueStrings(asStringArray(params.xstream)).filter((s) => !selectedStreams.includes(s));
  const rawSince = (params.since ?? "").trim();
  const rawUntil = (params.until ?? "").trim();
  const since = isValidIsoDate(rawSince) ? rawSince : "";
  const until = isValidIsoDate(rawUntil) ? rawUntil : "";

  const [
    {
      connections,
      connectionsPageError,
      connectionsPageHasMore,
      connectionsPageIsPaged,
      connectionsPageNextCursor,
      summaries,
    },
    manifestMetadata,
  ] = await Promise.all([
    loadExploreConnectionsFacet(params, selectedConnectionIds, dataSource, formatSourceDate),
    buildManifestMetadata(dataSource),
  ]);

  const filterConnectionSet = new Set(selectedConnectionIds);
  const filteredSummaries =
    filterConnectionSet.size > 0 ? summaries.filter((s) => filterConnectionSet.has(s.connection_id)) : summaries;

  const filterStreamSet = new Set(selectedStreams);
  // Exclude sets carry the connector_instance_ids to drop (built from the summaries
  // matching the excluded connection ids, so the post-filter matches the same
  // INSTANCE identity the inclusion filter uses) and the excluded stream names.
  const excludeConnectionSet = new Set(excludeConnectionIds);
  const excludeStreamSet = new Set(excludeStreams);
  const { timestampMetadata, manifestFieldNames, declaredFieldTypes, declaredFieldRoles, serverFilterableFields } =
    manifestMetadata;

  // Union the declared exact-filterable field names across the in-scope feed
  // streams. Search mode loads no per-stream metadata into this set (search hits
  // carry no stream capabilities), so a search-driven feed honestly reports an
  // empty set and every `field:value` stays client-side.
  const filterableFieldUnion = query
    ? new Set<string>()
    : unionServerFilterableFields(filteredSummaries, filterStreamSet, serverFilterableFields);

  const supportsTimelineDirection = (await dataSource.supportsExploreTimelineDirection?.()) ?? false;
  const {
    feedDirection,
    searchCursor,
    cursorTrail,
    upcomingTrail,
    rawAnchor,
    isFirstPage,
    snapshotAnchorFallback,
  } = parsePageParams(params, query, supportsTimelineDirection);

  const [feedDispatch, peek] = await Promise.all([
    dispatchFeed({
      unreadableConnectorIds: manifestMetadata.unreadableConnectorIds,
      attachments: manifestMetadata.attachments,
      fieldSchemas: manifestMetadata.fieldSchemas,
      cursorTrail,
      dataSource,
      declaredFieldRoles,
      declaredFieldTypes,
      excludeConnectionSet,
      excludeStreamSet,
      feedDirection,
      filterConnectionSet,
      filteredSummaries,
      filterStreamSet,
      manifestFieldNames,
      newestFirst: params.search_sort === "recent",
      query,
      searchCursor,
      since,
      snapshotAnchorParam: rawAnchor,
      summaries,
      streamDisplayLabels: manifestMetadata.streamDisplayLabels,
      timestampMetadata,
      until,
      timeZone,
      upcomingTrail,
    }),
    buildPeek(params.peek, summaryByConnectionId(summaries), dataSource, rsBaseUrl),
  ]);
  const { feed: feedResult, lens } = feedDispatch;
  // The rail's summaries are one page; the feed and Upcoming are not limited to it. Read the exact facts of every
  // other connection this page shows, once per id, so each row is named from its own connection.
  const identities = await withShownConnectionFacts(summaries, [...feedResult.entries, ...(feedResult.upcoming ?? [])], dataSource);
  // Search snapshots carry excerpts, not bodies. Read only this bounded page's
  // attributed records so their names use the same declared roles as the feed.
  if (feedResult.fromSearch && !feedResult.wordSearch) {
    for (let start = 0; start < feedResult.entries.length; start += 8) {
      await Promise.all(feedResult.entries.slice(start, start + 8).map(async (entry) => {
        if (!entry.connectionId) return;
        try {
          const connection = identities.find(summary => summary.connection_id === entry.connectionId || summary.connector_instance_id === entry.connectionId);
          const record = await dataSource.getRecord(entry.connectorId, entry.stream, entry.recordId, { connectorInstanceId: connection?.connector_instance_id ?? entry.connectionId });
          const key = searchTimestampMetadataKey(entry.connectorId, entry.stream);
          const data = recordData(record.data);
          const kind = classifyRecordKind(entry.stream, data, declaredFieldTypes.get(key), manifestFieldNames.get(key), declaredFieldRoles.get(key)).kind;
          entry.preview = buildRecordPreview(kind, data, declaredFieldTypes.get(key), declaredFieldRoles.get(key), [], undefined, manifestMetadata.fieldSchemas.get(key)) ?? undefined;
          Object.assign(entry, actorValue(data, declaredFieldRoles.get(key)));
          const display = pickSearchDisplayTimestamp({ data, emittedAt: entry.emittedAt, metadata: timestampMetadata.get(key) });
          if (display.isSemantic) {
            entry.eventAt = recordEventTime(display.value, data, declaredFieldRoles.get(key));
          }
        } catch {
          // A missing body leaves the honest kind and matched excerpt available.
        }
      }));
    }
  }

  // Over-time chart bucket INPUTS — computed synchronously (the same `chartIsVisible`
  // + `chartTargets` gate the inline load used), but the 3.6s bucket aggregate is NO
  // LONGER awaited here. Suppressed (→ null) over search / relevance_bounded / no
  // targets, exactly as before. The canvas loads the band post-mount via the
  // `loadExploreBuckets` action so the feed paints immediately; the deferred bars
  // stay scoped to the SAME (connection, stream) targets the feed shows.
  const bucketRequest = computeBucketRequest({
    descriptor: feedResult.descriptor,
    excludeConnections: excludeConnectionSet,
    excludeStreams: excludeStreamSet,
    filteredSummaries,
    filterStreams: filterStreamSet,
    sourceSelected: filterConnectionSet.size > 0,
    fromSearch: feedResult.fromSearch,
    since,
    until,
    timestampMetadata,
  });

  const warnings: ExplorerWarning[] = [...feedResult.warnings];
  if (peek?.error) {
    // Owner-facing copy carries no internal path (connectorId/stream/recordId)
    // and no raw error detail. Those are debug evidence logged server-side; the
    // owner only needs to know this record couldn't be opened right now.
    console.warn(`[explore] peek read failed for ${peek.connectorId}/${peek.stream}/${peek.recordId}: ${peek.error}`);
    warnings.push({
      code: "peek_unreachable",
      message: `Couldn't open this record from ${peekSourceLabel(peek.connectionDisplayName)} right now. Try again shortly.`,
    });
  }

  // P3: newSinceAnchor and snapshotAnchor.
  // When the real /_ref/explore/records endpoint ran, it supplies both values
  // directly (feedResult.newSinceAnchor, feedResult.snapshotAnchor).
  // When the fan-out fallback ran, we synthesise from the URL anchor as before.
  const computedNewSinceAnchor: number | null = (() => {
    if (feedResult.fromSearch) {
      return null;
    }
    // Real endpoint supplies this directly.
    if (feedResult.newSinceAnchor !== null) {
      return feedResult.newSinceAnchor;
    }
    if (isFirstPage) {
      return null;
    }
    // Fan-out fallback: conservative count from page entries.
    if (rawAnchor) {
      const anchorMs = Date.parse(rawAnchor);
      if (!Number.isNaN(anchorMs)) {
        const inPageNew = feedResult.entries.filter((e) => {
          const ms = Date.parse(e.emittedAt);
          return !Number.isNaN(ms) && ms > anchorMs;
        }).length;
        return inPageNew;
      }
    }
    return 0;
  })();

  // When the real endpoint ran, its snapshot_at is the authoritative anchor.
  // Fan-out: use URL anchor or synthesise current time (first page only).
  const keepsTrail = lens === "recent" || Boolean(feedResult.wordSearch);
  const resolvedSnapshotAnchor = feedResult.fromSearch ? null : (feedResult.snapshotAnchor ?? snapshotAnchorFallback);
  const presented = await presentFeedEntries(
    withConnectionIdentity(feedResult.entries.map(entry => withManifestFacts(entry, manifestMetadata)), identities, formatSourceDate),
    withConnectionIdentity(feedResult.upcoming ?? [], identities, formatSourceDate),
    manifestMetadata,
    dataSource,
  );

  return {
    activitySummary: activitySummaryForFeed(feedResult),
    // DEFERRED over-time chart inputs (null when suppressed: search /
    // relevance_bounded / no targets). The canvas loads the band post-mount from
    // these, off the first-paint critical path.
    bucketRequest,
    // The chart band is now loaded client-side post-mount (see `bucketRequest`),
    // so the assembler never blocks first paint on the 3.6s aggregate. Always null
    // here; the canvas holds the loaded series in its own state.
    bucketSeries: null,
    connections,
    connectionsPageError,
    connectionsPageHasMore,
    connectionsPageIsPaged,
    connectionsPageNextCursor,
    // The accumulating cursor trail backing this feed. Only the recent merged-
    // timeline lens accumulates; search / time-range lenses page via the single
    // searchNextCursor, so they carry an empty trail.
    // In a search by words the first screen is in the trail too, so that a peek or a later screen does not search again.
    cursorTrail: feedResult.wordSearch && cursorTrail.length === 0 ? [feedResult.wordSearch.cursor] : keepsTrail ? cursorTrail : [],
    // SET-DESCRIPTOR: propagate the engine-level truth about completeness and ordering.
    // The canvas switches on this to decide what it may claim about the set.
    descriptor: feedResult.descriptor,
    excludeConnectionIds,
    excludeStreams,
    feed: presented.feed,
    fromSearch: feedResult.fromSearch,
    hybridUsed: feedResult.hybridUsed,
    lens,
    newSinceAnchor: computedNewSinceAnchor,
    // P3 merged-timeline cursor and point-in-time stability.
    // When /_ref/explore/records ran: nextCursor is the real composite cursor
    // (non-null when has_more=true); snapshotAnchor is the endpoint's snapshot_at.
    nextCursor: feedResult.nextCursor ?? null,
    peek,
    query,
    // P2: lexical cursor trail
    searchHasMore: feedResult.searchHasMore,
    searchNextCursor: feedResult.searchNextCursor,
    selectedConnectionIds,
    selectedStreams,
    serverFilterableFields: [...filterableFieldUnion].sort(),
    since,
    snapshotAnchor: resolvedSnapshotAnchor,
    streamDoor: feedResult.streamDoor,
    streamSeeAllLinks: feedResult.streamSeeAllLinks,
    supportsTimelineDirection,
    truncated: feedResult.truncated,
    until,
    // Server's separate Upcoming (future-dated) projection + true count. Empty for
    // non-recent lenses. The canvas renders the collapsed "Upcoming" section from
    // this; it does NOT re-derive the past/future boundary.
    upcoming: presented.upcoming,
    upcomingHasMore: feedResult.upcomingHasMore ?? false,
    upcomingNextCursor: feedResult.upcomingNextCursor ?? null,
    upcomingTotal: feedResult.upcomingTotal === undefined ? 0 : feedResult.upcomingTotal,
    upcomingTrail: keepsTrail ? upcomingTrail : [],
    warnings,
    ...(feedResult.wordSearch && { wordSearch: feedResult.wordSearch }),
  };
}
