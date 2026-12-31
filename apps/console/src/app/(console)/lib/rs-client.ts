// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Typed wrappers around the Resource Server endpoints used by the dashboard.
 * Records use the standard PDPP read surface as an owner self-export client.
 * Source views get connector and stream declarations from the owner's server.
 *
 * Server-only: do not import from client components.
 */
import type { ConnectorIconLike } from "@pdpp/brand-react";
import type { RecordPlacement } from "@pdpp/display";
import { RECORD_ADDRESS_UNAVAILABLE } from "@pdpp/operator-ui/explore/peek-read-url";
import { findManifestForConnectorId } from "../sources/lib/relationships.ts";
import type { OwnerConnectorTemplateLike } from "./connection-catalog.ts";
import { parseRecordInstantKeyBigInt } from "pdpp-reference-implementation/record-filters";
import { resolvePackagedConnectorAssetDir } from "./connector-manifests-dir.ts";
import { isActiveConnectorRunSummaryStatus } from "./connector-run-summary-status.ts";
import { type RecordRangeFilter, recordFilterParams } from "./record-filter-params.ts";
import {
  getOwnerToken,
  getRsInternalUrl,
  referenceFetch,
  ReferenceServerUnreachableError,
  ResourceServerHttpError,
} from "./owner-token.ts";
import { type CanonicalReadWarning, extractReadWarnings } from "./read-envelope.ts";
import { resolveManifestDisplayMark } from "./resolve-manifest-display-mark.ts";
import type {
  RefAcquisitionCoverageSummary,
  RefCollectionReportEntry,
  RefConnectionHealthSnapshot,
  RefCountState,
  RefLocalDeviceProgress,
  RefRetainedBytesBreakdown,
} from "./ref-client.ts";
import { refFetch } from "./ref-client.ts";
import { aggregateStreamRecordCounts } from "./stream-record-count-aggregate.ts";
import { verifyDashboardSession } from "./verify-session.ts";

export interface StreamSummary {
  retained_record_count?: number | null;
  count_state?: "known" | "known_zero" | "unobserved" | "stale" | "unknown";
  /**
   * Orthogonal declaration/count state pair (`reconcile-active-summary-evidence`
   * design.md "Explicit stream evidence"). `undefined` for a reference
   * predating these fields, in which case rendering falls back to the legacy
   * `record_count === null` binary check.
   */
  declaration_state?: "declared" | "dormant" | "unexpected" | "unavailable";
  last_updated: string | null;
  name: string;
  object: "stream";
  /**
   * Retained-record count, or `null` when the count is unavailable. The
   * server synthesizes exact zeros only when the retained-size projection is
   * proven fresh and clean, so a declared stream with no row is an
   * unreliable count — rendered as unavailable, never fabricated as 0.
   */
  record_count: number | null;
}

export interface StreamRecord {
  connection_id?: string;
  data: Record<string, unknown>;
  display_name?: string;
  emitted_at: string;
  id: string;
  instance_id?: string;
  object: "record";
  placement?: RecordPlacement | null;
  expanded?: Record<string, StreamRecord | { data: StreamRecord[]; has_more: boolean; total?: number } | null>;
  /**
   * Logical byte length of this record's current `record_json`. Only
   * populated on the single-record-detail read (`getRecord()` below) — the
   * records-list read never carries this field. `undefined` when unmeasured
   * or when this record came from a list response; render `—`, never `0`.
   */
  record_json_bytes?: number;
  stream: string;
  /**
   * Canonical `meta.warnings`, surfaced when this record was fetched via a
   * single-record envelope that carries non-fatal lossiness (e.g. deprecated
   * alias use). Empty when the response had no warnings or pre-canonical
   * runtimes returned no `meta` block.
   */
  warnings: CanonicalReadWarning[];
}

export interface RecordsWindowMeta {
  earliest_at: string | null;
  latest_at: string | null;
  total: number;
}

export interface RecordsCountMeta {
  kind: "estimated" | "exact" | "none";
  value?: number;
}

export interface RecordsPage {
  data: StreamRecord[];
  has_more: boolean;
  meta?: {
    count?: RecordsCountMeta;
    window?: RecordsWindowMeta;
    [k: string]: unknown;
  };
  next_cursor?: string;
  object: "list";
  /**
   * Canonical `meta.warnings`, surfaced when the runtime emits them on this
   * list page (e.g. deprecated alias use). Empty when missing or malformed.
   * Consumers MUST render warnings out-of-band without dropping the data.
   */
  warnings: CanonicalReadWarning[];
}

export interface FieldCapability {
  granted?: boolean;
  schema?: Record<string, unknown>;
  type?: string;
  usable?: boolean;
  [k: string]: unknown;
}

/**
 * One declared parent-to-child relationship the caller may expand, as returned
 * on `GET /v1/streams/<s>` in `expand_capabilities`. The reference emits one
 * entry per enabled relation, including relations whose target stream is
 * unreadable under the current grant (`usable: false` + `reason`).
 *
 * `target_stream` names the related child stream; `child_parent_key_field` is
 * the field on the child carrying the parent's key (the back-compat alias is
 * `foreign_key`). These are the only fields the console needs to build correct
 * navigation — it never inspects the raw payload to guess at links.
 */
export interface ExpandCapability {
  cardinality?: "has_one" | "has_many";
  child_parent_key_field?: string;
  foreign_key?: string;
  granted?: boolean;
  name: string;
  reason?: string;
  stream?: string;
  target_stream?: string;
  usable?: boolean;
}

export interface StreamMetadata {
  expand_capabilities?: ExpandCapability[];
  field_capabilities?: Record<string, FieldCapability>;
  name: string;
  object?: "stream_metadata" | string;
  [k: string]: unknown;
}

export interface ConnectorManifest {
  capabilities?: {
    auth?: {
      deployment_config?: readonly string[] | null;
      kind?: string | null;
      mode?: string | null;
      required?: readonly string[] | null;
      type?: string | null;
    } | null;
    public_listing?: {
      tier?: "supported" | "preview" | "development" | null;
    } | null;
  } | null;
  connector_id: string;
  connector_key?: string;
  display_name?: string;
  /** Optional manifest-declared brand glyph; absent renders the Monogram fallback (see ConnectorIcon). */
  icon?: ConnectorIconLike | null;
  /** Server-side enrichment provenance; never read from or written to a manifest. */
  resolvedIconSource?: "manifest" | "bundled";
  /**
   * Shipped manifests declare their brand glyph here as a relative path
   * under the connector-manifests directory (e.g. "icons/amazon.svg"), not
   * as inline SVG. listConnectorManifests() resolves this into `icon` above
   * when `icon` itself is absent, so every other reader keeps consuming the
   * single `icon` (inline_svg) shape.
   */
  brand?: {
    background_color?: string | null;
    icon?: string | null;
  } | null;
  name?: string;
  provider_id?: string;
  /**
   * Runtime binding requirements. The add-connection catalog classifies each
   * connector's modality from `runtime_requirements.bindings` (the same signal
   * the backend owner-agent intent route reads), so the manifest type must carry
   * it through the typed `listConnectorManifests()` path.
   */
  runtime_requirements?: (import("./collector-setup-requirements.ts").CollectorRuntimeRequirements & { bindings?: Record<string, unknown> | null }) | null;
  /**
   * Owner setup metadata. The Sources surface reads only the manual/upload
   * shape to decide whether an existing source can import another owner file.
   * Provider-specific labels and instructions remain in the manifest.
   */
  setup?: {
    manual_or_upload?: {
      accepted_file_extensions?: readonly string[] | null;
      accepted_file_names?: readonly string[] | null;
      acquisition_methods?: readonly {
        detail?: string | null;
        help_url?: string | null;
        label?: string | null;
        platform?: string | null;
        posture?: string | null;
      }[] | null;
      description?: string | null;
      help_text?: string | null;
      help_url?: string | null;
      import_dir_env_var?: string | null;
      label?: string | null;
    } | null;
    modality?: string | null;
  } | null;
  source?: { id?: string; display?: { name?: string | null } | null } | null;
  streams?: Array<{ name: string; coverage_policy?: string; [k: string]: unknown }>;
}

const FRACTIONAL_SECONDS_RE = /\.\d+Z$/;

async function authedFetch(
  path: string,
  params?: Record<string, string | string[] | number | undefined | null>,
  options: {
    browsePlacement?: boolean;
    browseText?: boolean;
    deadlineAt?: number;
    recordKeys?: readonly string[];
    redirect?: RequestRedirect;
    signal?: AbortSignal;
    skipFreshness?: boolean;
  } = {}
) {
  // DAL gate. Memoized via React.cache, so fanned-out sibling fetches verify
  // exactly once per render — see ./verify-session.ts.
  await verifyDashboardSession();
  const token = await getOwnerToken();
  const url = new URL(`${getRsInternalUrl()}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") {
        for (const value of Array.isArray(v) ? v : [v]) {
          url.searchParams.append(k, String(value));
        }
      }
    }
  }
  options.signal?.throwIfAborted();
  const timeLeft = options.deadlineAt === undefined ? undefined : options.deadlineAt - Date.now();
  if (timeLeft !== undefined && timeLeft <= 0) throw new DOMException("The read took too long", "TimeoutError");
  const recordKeys = options.recordKeys && encodeURIComponent(JSON.stringify(options.recordKeys));
  if (recordKeys && recordKeys.length > 4096) throw new Error("Too many record keys for one list request");
  let res: Response;
  try {
    res = await referenceFetch(url.toString(), {
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.browseText && { "x-dc-browse-text": "1" }),
        ...(options.browsePlacement && { "x-dc-browse-placement": "1" }),
        ...(options.skipFreshness && { "x-dc-skip-freshness": "1" }),
        ...(timeLeft !== undefined && { "x-dc-record-list-budget-ms": String(timeLeft) }),
        ...(recordKeys && { "x-dc-record-list-keys": recordKeys }),
      },
      ...(options.redirect ? { redirect: options.redirect } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (options.signal?.aborted) {
      // The caller stopped the request; this is not a failure of the server.
      throw err;
    }
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err);
  }
  if (!res.ok) {
    const body = await res.text();
    throw new ResourceServerHttpError(path, res.status, body);
  }
  return res.json();
}

interface ConnectionReadOptions {
  connectionId?: string | null;
  connectorInstanceId?: string | null;
  /** Ends the request when aborted. */
  signal?: AbortSignal;
}

export async function listStreams(connectorId: string, opts: ConnectionReadOptions = {}): Promise<StreamSummary[]> {
  const body = (await authedFetch("/v1/streams", {
    connection_id: opts.connectionId,
    connector_id: connectorId,
    connector_instance_id: opts.connectionId ? undefined : opts.connectorInstanceId,
  })) as {
    data: StreamSummary[];
  };
  return body.data ?? [];
}

/** A stream's metadata without `freshness`, which no page shows and which is slow to work out on a long history. */
export async function getStreamMetadata(
  connectorId: string,
  stream: string,
  opts: ConnectionReadOptions = {}
): Promise<StreamMetadata> {
  return (await authedFetch(`/v1/streams/${encodeURIComponent(stream)}`, {
    connection_id: opts.connectionId,
    connector_id: connectorId,
    connector_instance_id: opts.connectionId ? undefined : opts.connectorInstanceId,
  }, { skipFreshness: true, ...(opts.signal && { signal: opts.signal }) })) as StreamMetadata;
}

export async function queryRecords(
  connectorId: string,
  stream: string,
  opts: {
    browsePlacement?: boolean;
    browseText?: boolean;
    connectionId?: string | null;
    connectorInstanceId?: string | null;
    cursor?: string;
    count?: "estimated" | "exact" | "none";
    deadlineAt?: number;
    fields?: readonly string[];
    recordKeys?: readonly string[];
    /**
     * Exact-match payload filters, encoded on the wire as `filter[field]=value`.
     * Used by relationship navigation to scope a child stream's list to one
     * parent (`filter[<child_parent_key_field>]=<parent_record_key>`). Only
     * top-level scalar fields are exact-filterable by the resource server.
     */
    filter?: Record<string, string>;
    /** Range filters on declared range fields, encoded as `filter[field][op]=value`. */
    range?: RecordRangeFilter;
    limit?: number;
    order?: "asc" | "desc";
    /** Ends the request when aborted. */
    signal?: AbortSignal;
    /** Sort by this field (the stream's declared cursor field), ascending; sent as `sort=<field>`. */
    sort?: string;
    window?: "exact" | "none";
  } = {}
): Promise<RecordsPage> {
  const filterParams = recordFilterParams(opts);
  const body = (await authedFetch(`/v1/streams/${encodeURIComponent(stream)}/records`, {
    connection_id: opts.connectionId,
    connector_id: connectorId,
    connector_instance_id: opts.connectionId ? undefined : opts.connectorInstanceId,
    count: opts.count,
    cursor: opts.cursor,
    fields: opts.fields?.join(","),
    limit: opts.limit ?? 50,
    order: opts.order,
    sort: opts.sort,
    window: opts.window,
    ...filterParams,
  }, {
    browsePlacement: opts.browsePlacement === true,
    browseText: opts.browseText === true,
    ...(opts.deadlineAt !== undefined && { deadlineAt: opts.deadlineAt }),
    ...(opts.recordKeys !== undefined && { recordKeys: opts.recordKeys }),
    ...(opts.signal && { signal: opts.signal }),
  })) as RecordsPage;
  const data = Array.isArray(body.data) ? body.data : [];
  // Single-record envelopes still wear the legacy `{ object: 'record', id, stream, data, emitted_at }`
  // shape today (canonical task 3.4 is intentionally deferred). The list path
  // already carries per-record identity decoration when the snapshot has it;
  // we just defensively normalize `warnings: []` per record so callers can
  // pass a record through `extractReadWarnings`-shaped surfaces uniformly.
  return {
    ...body,
    data: data.map((record) => ({
      ...record,
      warnings: Array.isArray(record.warnings) ? record.warnings : [],
    })),
    warnings: extractReadWarnings(body),
  };
}

/**
 * One time bucket from the `group_by_time` aggregate (the server's `groups[]`).
 * `key` is the ISO bucket-start (`YYYY-MM-DD` for day/week/month/quarter/year,
 * `…THH:MM:SS±HH:MM` with the bucket's UTC offset for minute/hour) or null (the
 * null/unparseable bucket). `count` is the TRUE total over the filtered,
 * grant-scoped corpus — not a loaded page.
 */
export interface AggregateTimeBucket {
  count: number;
  key: string | null;
}

/** Granularities the server's `group_by_time` aggregate accepts. */
export type TimeBucketGranularity = "minute" | "hour" | "day" | "week" | "month" | "quarter" | "year";

/**
 * Response of `GET /v1/streams/{stream}/aggregate` with `group_by_time`. The
 * `groups` ARE the true per-bucket totals (the in-process floor counts every
 * visible row, not a page), so the chart's bar heights == reachable reality.
 */
export interface TimeBucketAggregate {
  approximate: boolean;
  filtered_record_count: number;
  granularity: string;
  group_by_time: string;
  groups: AggregateTimeBucket[];
  metric: "count";
  object: "aggregation";
  other_count?: number;
  stream: string;
  time_zone: string;
  warnings: CanonicalReadWarning[];
}

/**
 * Time-bucket COUNT aggregate over a stream — the honest data source for the
 * over-time chart's bars (design §2). Calls the already-shipped
 * `GET /v1/streams/{stream}/aggregate` with `metric=count` +
 * `group_by_time=<timestamp field>` + `granularity` + `time_zone`, returning the
 * TRUE per-bucket totals over the filtered, grant-scoped corpus (NOT loaded
 * entries). The stream's manifest must declare `query.aggregations.group_by_time`
 * for the timestamp field and grant it; an undeclared/ungranted stream throws,
 * which the caller treats as a partial source (never a fabricated total).
 */
export async function aggregateRecordsByTime(
  connectorId: string,
  stream: string,
  opts: {
    connectionId?: string | null;
    connectorInstanceId?: string | null;
    groupByTime: string;
    granularity: TimeBucketGranularity;
    timeZone?: string;
  }
): Promise<TimeBucketAggregate> {
  const body = (await authedFetch(`/v1/streams/${encodeURIComponent(stream)}/aggregate`, {
    connection_id: opts.connectionId,
    connector_id: connectorId,
    connector_instance_id: opts.connectionId ? undefined : opts.connectorInstanceId,
    granularity: opts.granularity,
    group_by_time: opts.groupByTime,
    metric: "count",
    time_zone: opts.timeZone,
  })) as TimeBucketAggregate;
  return {
    ...body,
    groups: Array.isArray(body.groups) ? body.groups : [],
    warnings: extractReadWarnings(body),
  };
}

/**
 * One dense calendar bucket from `GET /_ref/explore/records/buckets`. Buckets are
 * zero-filled and contiguous across the data extent at the chosen granularity:
 * `start`/`end` are ISO instants (UTC), `count` is the TRUE per-bucket total over
 * the index-scoped record set (not a loaded page).
 */
export interface ExploreRecordBucket {
  count: number;
  end: string;
  start: string;
}

/**
 * Response of `GET /_ref/explore/records/buckets` — the index-backed, single-call
 * over-time bucket aggregate for the owner Explore chart. Replaces the per-stream
 * `aggregateRecordsByTime` fan-out. `extent.count` is the EXACT reachable total
 * over the scoped record set (count == reachability); `granularity` is the
 * concrete calendar unit the server snapped to (auto → ~30-60-bar ladder).
 */
export interface ExploreRecordBucketsResponse {
  buckets: ExploreRecordBucket[];
  extent: {
    count: number;
    end: string | null;
    start: string | null;
  };
  granularity: TimeBucketGranularity;
  object: "explore_record_buckets";
  time_zone: string;
}

/**
 * Index-backed over-time bucket aggregate — the single-call honest data source
 * for the Explore chart's bars (replaces the per-(connection, stream)
 * `aggregateRecordsByTime` fan-out). Calls `GET /_ref/explore/records/buckets`
 * under the owner session and returns DENSE zero-filled calendar buckets plus an
 * exact reachable `extent.count`. Scope (connections/streams/since/until) is
 * carried verbatim so the bars reconcile with the feed's structural scope.
 *
 * The route reads its list params as either repeated keys OR a single
 * comma-separated string (`readQueryStringList`), so the array scope is sent as
 * comma-joined values through the scalar `authedFetch` query builder. The
 * timezone is sent as `time_zone` (the route's param name).
 */
export async function listExploreRecordBuckets(opts: {
  connections?: readonly string[];
  streams?: readonly string[];
  excludeConnections?: readonly string[];
  excludeStreams?: readonly string[];
  since?: string | null;
  until?: string | null;
  granularity?: TimeBucketGranularity | "auto";
  timeZone?: string;
}): Promise<ExploreRecordBucketsResponse> {
  const joinList = (values: readonly string[] | undefined): string | undefined =>
    values && values.length > 0 ? values.join(",") : undefined;
  // `/_ref/explore/records/buckets` is an AS owner-session route (mounted next to
  // the merged-timeline `/_ref/explore/records`), NOT an RS `/v1/*` route — so it
  // MUST go through refFetch (AS base + owner-session cookie). Using the RS
  // authedFetch here 404s (the route does not exist on the resource server),
  // which silently suppressed the over-time chart on the default browse.
  const body = (await refFetch("/_ref/explore/records/buckets", {
    connections: joinList(opts.connections),
    granularity: opts.granularity,
    since: opts.since ?? undefined,
    streams: joinList(opts.streams),
    time_zone: opts.timeZone,
    until: opts.until ?? undefined,
    xconnections: joinList(opts.excludeConnections),
    xstreams: joinList(opts.excludeStreams),
  })) as ExploreRecordBucketsResponse;
  return {
    ...body,
    buckets: Array.isArray(body.buckets) ? body.buckets : [],
  };
}

/** The owner listing gave no handle for a live connection, so its records cannot be addressed right now. */
export class OwnerRecordHandleUnavailableError extends Error {
  constructor() {
    super(RECORD_ADDRESS_UNAVAILABLE);
  }
}

/** The owner listing shows the connection was revoked or is no longer active: its records are gone, not unavailable. */
export class OwnerRecordConnectionEndedError extends Error {
  constructor() {
    super("The record’s connection has ended.");
  }
}

/** A single-record request must use the opaque handle the owner listing actually supplied. */
async function lookupOwnerInstanceHandle(connectorId: string, connectionId: string, signal?: AbortSignal): Promise<string | undefined> {
  let listing: unknown;
  try {
    listing = await authedFetch("/v1/owner/connections", { connector_id: connectorId }, { redirect: "manual", signal });
  } catch (err) {
    // The lookup itself going away is not evidence that this particular record is missing.
    if (err instanceof ResourceServerHttpError && (err.status === 404 || err.status === 410)) {
      throw new OwnerRecordHandleUnavailableError();
    }
    throw err;
  }
  const rows = (listing as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) {
    return undefined;
  }
  for (const row of rows) {
    if (row && typeof row === "object" && (row as { connection_id?: unknown }).connection_id === connectionId) {
      const { status, revoked_at: revokedAt } = row as { status?: unknown; revoked_at?: unknown };
      // Only active instances get handles, so an ended connection would otherwise look like a missing address.
      if ((typeof status === "string" && status !== "active") || (revokedAt !== null && revokedAt !== undefined)) {
        throw new OwnerRecordConnectionEndedError();
      }
      const handle = (row as { instance_id?: unknown }).instance_id;
      // A handle is an opaque id the server issued; one with surrounding whitespace is malformed, not something to trim.
      if (typeof handle === "string" && handle !== "" && handle === handle.trim()) {
        return handle;
      }
    }
  }
  return undefined;
}

/**
 * Fetch a single record by its envelope key.
 *
 * Uses the spec endpoint `GET /v1/streams/:stream/records/:id`. The :id in the
 * URL path is the `record.id` returned in list responses (which maps to
 * `record_key` in the RS). The spec list endpoint's `filter[field]=val` applies
 * to *payload* fields, not the envelope id, so we use the path-parameter form
 * rather than trying to filter the list.
 */
export async function getRecord(
  connectorId: string,
  stream: string,
  recordId: string,
  opts: ConnectionReadOptions & { expand?: string[] } = {}
): Promise<StreamRecord> {
  const connectionId = opts.connectionId ?? opts.connectorInstanceId;
  const handle = connectionId ? await lookupOwnerInstanceHandle(connectorId, connectionId, opts.signal) : undefined;
  if (connectionId && !handle) {
    throw new OwnerRecordHandleUnavailableError();
  }
  const body = (await authedFetch(`/v1/streams/${encodeURIComponent(stream)}/records/${encodeURIComponent(recordId)}`, {
    "expand[]": opts.expand,
    connector_id: connectorId,
    ...(handle ? { instance_id: handle } : {}),
  }, { signal: opts.signal })) as StreamRecord;
  return {
    ...body,
    warnings: extractReadWarnings(body),
  };
}

/**
 * One result from the lexical retrieval extension's GET /v1/search.
 * Mirrors the public contract at:
 *   openspec/changes/add-lexical-retrieval-extension/specs/lexical-retrieval/spec.md
 *
 * `connector_id` is required on every result so owner-mode hydration knows
 * which per-connector scope to read under. `record_url` and `snippet` are
 * optional; the page must render correctly when they are absent.
 */
export interface SearchResultHit {
  // Canonical connection identity on search hits. The reference runtime
  // emits `connection_id` (and the deprecated `connector_instance_id`
  // alias) on every hit whose snapshot captured the binding (see
  // `reference-implementation/test/search-connection-identity.test.js`).
  // Both remain optional in the type because pre-identity snapshots
  // predating the runtime change still emit hits without the field.
  connection_id?: string;
  connector_id: string;
  connector_instance_id?: string;
  display_name?: string;
  /** When the server saved the record. Only the owner reads it. */
  emitted_at?: string;
  matched_fields: string[];
  object: "search_result";
  record_key: string;
  record_url?: string;
  // Present on semantic and hybrid hits; absent on lexical hits.
  retrieval_mode?: "semantic" | "hybrid";
  // Present only on hybrid hits: which source(s) contributed this record.
  retrieval_sources?: ("lexical" | "semantic")[];
  snippet?: { field: string; text: string };
  stream: string;
}

/** The part of the data a search looks at; an empty list of data sources or kinds means all of them. */
export interface SearchScope {
  readonly connections: readonly string[];
  readonly excludeConnections: readonly string[];
  readonly excludeStreams: readonly string[];
  readonly streams: readonly string[];
}

export interface SearchResultPage {
  data: SearchResultHit[];
  has_more: boolean;
  next_cursor?: string;
  object: "list";
  url?: string;
  /**
   * Canonical `meta.warnings`, surfaced when the runtime emits them on the
   * search response (e.g. `source_skipped_not_applicable` when a stream
   * lacks the requested retrieval mode). Empty when missing or malformed.
   */
  warnings: CanonicalReadWarning[];
}

/** The console's own header for a search in a part of the data; the server narrows the search before it ranks. */
function searchScopeValue(scope: SearchScope | undefined): string | null {
  return scope && Object.values(scope).some((ids) => ids.length > 0) ? encodeURIComponent(JSON.stringify(scope)) : null;
}

/**
 * Call the public lexical retrieval extension at GET /v1/search with the
 * dashboard's owner-bound bearer token. Owner-mode search fans out across
 * every owner-visible connector internally; the dashboard never sends a
 * connector_id query param (the public surface rejects it in v1).
 *
 * `streams` narrows the cross-connector scope. Empty/undefined means
 * "every owner-visible stream that declares lexical_fields".
 */
export async function searchRecordsLexical(
  query: string,
  opts: { streams?: string[]; limit?: number; cursor?: string; scope?: SearchScope } = {}
): Promise<SearchResultPage> {
  await verifyDashboardSession();
  const token = await getOwnerToken();
  const url = new URL(`${getRsInternalUrl()}/v1/search`);
  url.searchParams.set("q", query);
  if (typeof opts.limit === "number") {
    url.searchParams.set("limit", String(opts.limit));
  }
  if (typeof opts.cursor === "string" && opts.cursor) {
    url.searchParams.set("cursor", opts.cursor);
  }
  // Repeated `streams=` entries — server normalizes to an array.
  for (const s of opts.streams ?? []) {
    if (typeof s === "string" && s.length > 0) {
      url.searchParams.append("streams", s);
    }
  }
  // The header is written out in each call: a test reads from the source which headers a call sends.
  const scope = searchScopeValue(opts.scope);
  let res: Response;
  try {
    res = await referenceFetch(url.toString(), {
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, ...(scope ? { "x-dc-search-scope": scope } : {}) },
    });
  } catch (err) {
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err);
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`RS /v1/search failed (${res.status}): ${body}`);
  }
  const body = (await res.json()) as SearchResultPage;
  return { ...body, warnings: extractReadWarnings(body) };
}

/**
 * Call the public semantic retrieval experimental extension at
 * GET /v1/search/semantic with the dashboard's owner-bound bearer token.
 * Shape mirrors searchRecordsLexical exactly — same opts, same
 * SearchResultPage envelope — so dashboard pagination code is identical
 * for the two retrieval surfaces.
 *
 * The extension is EXPERIMENTAL and UNSTABLE in v1. When the RS advertises
 * capabilities.semantic_retrieval with stability: "experimental", callers
 * MUST accept that breaking revisions are acceptable while that marker
 * remains.
 *
 * Servers that do not configure an embedding backend return 404 here; the
 * caller should treat that as "semantic retrieval is unavailable on this
 * server" and fall back to searchRecordsLexical if desired. This extension
 * is NOT a replacement for lexical retrieval (lexical remains the stable
 * retrieval floor).
 *
 * `streams` narrows the cross-connector scope. Empty/undefined means
 * "every owner-visible stream that declares semantic_fields".
 *
 * See: openspec/changes/add-semantic-retrieval-experimental-extension/specs/semantic-retrieval/spec.md
 */
export async function searchRecordsSemantic(
  query: string,
  opts: { streams?: string[]; limit?: number; cursor?: string } = {}
): Promise<SearchResultPage> {
  await verifyDashboardSession();
  const token = await getOwnerToken();
  const url = new URL(`${getRsInternalUrl()}/v1/search/semantic`);
  url.searchParams.set("q", query);
  if (typeof opts.limit === "number") {
    url.searchParams.set("limit", String(opts.limit));
  }
  if (typeof opts.cursor === "string" && opts.cursor) {
    url.searchParams.set("cursor", opts.cursor);
  }
  for (const s of opts.streams ?? []) {
    if (typeof s === "string" && s.length > 0) {
      url.searchParams.append("streams", s);
    }
  }
  let res: Response;
  try {
    res = await referenceFetch(url.toString(), {
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (err) {
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err);
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`RS /v1/search/semantic failed (${res.status}): ${body}`);
  }
  const body = (await res.json()) as SearchResultPage;
  return { ...body, warnings: extractReadWarnings(body) };
}

/**
 * Fail-closed probe for `capabilities.semantic_retrieval.supported: true` on
 * the RS's protected-resource metadata document. Returns false on any
 * error (network, parse, unsupported). Stripe/Linear-style — dashboards
 * should never surface backend configuration errors the user cannot act on.
 *
 * The metadata document is unauthenticated, so no token is required.
 */
export async function isSemanticRetrievalAdvertised(): Promise<boolean> {
  try {
    const res = await referenceFetch(`${getRsInternalUrl()}/.well-known/oauth-protected-resource`, {
      cache: "no-store",
    });
    if (!res.ok) {
      return false;
    }
    const body = (await res.json()) as { capabilities?: { semantic_retrieval?: { supported?: boolean } } };
    return body.capabilities?.semantic_retrieval?.supported === true;
  } catch {
    return false;
  }
}

/**
 * Fail-closed probe for `capabilities.hybrid_retrieval.supported: true` on
 * the RS's protected-resource metadata document. Returns false on any error.
 * Mirrors isSemanticRetrievalAdvertised exactly — same fail-closed contract.
 */
export async function isHybridRetrievalAdvertised(): Promise<boolean> {
  try {
    const res = await referenceFetch(`${getRsInternalUrl()}/.well-known/oauth-protected-resource`, {
      cache: "no-store",
    });
    if (!res.ok) {
      return false;
    }
    const body = (await res.json()) as { capabilities?: { hybrid_retrieval?: { supported?: boolean } } };
    return body.capabilities?.hybrid_retrieval?.supported === true;
  } catch {
    return false;
  }
}

/**
 * Call the experimental hybrid retrieval endpoint at GET /v1/search/hybrid.
 * Only call this when `isHybridRetrievalAdvertised()` returns true.
 *
 * The endpoint deduplicates by (connector_id, stream, record_key) server-side
 * and returns provenance in `retrieval_sources`. v1 does not support cursors;
 * this is a first-page-only call.
 *
 * See: openspec/changes/define-hybrid-retrieval/specs/hybrid-retrieval/spec.md
 */
export async function searchRecordsHybrid(
  query: string,
  opts: { streams?: string[]; limit?: number; scope?: SearchScope } = {}
): Promise<SearchResultPage> {
  await verifyDashboardSession();
  const token = await getOwnerToken();
  const url = new URL(`${getRsInternalUrl()}/v1/search/hybrid`);
  url.searchParams.set("q", query);
  if (typeof opts.limit === "number") {
    url.searchParams.set("limit", String(opts.limit));
  }
  for (const s of opts.streams ?? []) {
    if (typeof s === "string" && s.length > 0) {
      url.searchParams.append("streams", s);
    }
  }
  // The header is written out in each call: a test reads from the source which headers a call sends.
  const scope = searchScopeValue(opts.scope);
  let res: Response;
  try {
    res = await referenceFetch(url.toString(), {
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, ...(scope ? { "x-dc-search-scope": scope } : {}) },
    });
  } catch (err) {
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err);
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`RS /v1/search/hybrid failed (${res.status}): ${body}`);
  }
  const body = (await res.json()) as SearchResultPage;
  return { ...body, warnings: extractReadWarnings(body) };
}

export async function listConnectorManifests(): Promise<ConnectorManifest[]> {
  return (await readConnectorManifests()).manifests;
}

export async function readConnectorManifests(): Promise<{
  manifests: ConnectorManifest[];
  unreadableConnectorIds: string[];
}> {
  const body = (await refFetch("/_ref/connector-manifests")) as {
    data?: ConnectorManifest[];
    unreadable_connector_ids?: unknown;
  } | null;
  if (!Array.isArray(body?.data)) {
    throw new Error("Invalid connector manifest list from the reference server");
  }

  const { unreadable_connector_ids: unreadableConnectorIds = [] } = body;
  if (!Array.isArray(unreadableConnectorIds) || !unreadableConnectorIds.every((id) => typeof id === "string")) {
    throw new Error("Invalid unreadable connector IDs from the reference server");
  }

  // Optional icon files supplement the server's declarations in development.
  const iconDir = resolvePackagedConnectorAssetDir();
  const manifests = await Promise.all(
    body.data.map(async (manifest) => {
      const mark = await resolveManifestDisplayMark(manifest, iconDir);
      return { ...manifest, icon: mark.icon, resolvedIconSource: mark.source };
    })
  );
  manifests.sort((a, b) => a.connector_id.localeCompare(b.connector_id));
  return { manifests, unreadableConnectorIds };
}

/** Server-owned catalog projection consumed by the live Add Source surface. */
export type OwnerConnectorTemplate = OwnerConnectorTemplateLike;

export async function listOwnerConnectorTemplates(): Promise<OwnerConnectorTemplate[]> {
  const body = (await authedFetch("/v1/owner/connector-templates")) as { data?: OwnerConnectorTemplate[] };
  return Array.isArray(body.data) ? body.data : [];
}

export interface ConnectorOverview {
  acquisitionCoverage?: RefAcquisitionCoverageSummary | null;
  /**
   * Per-stream Collection Report (`collection_report` on the connector
   * summary, `define-connector-progress-evidence-contract` Tranche C),
   * forwarded verbatim from the reference. The records row reads each entry's
   * server-projected `coverage_condition` directly for its partial-coverage cue
   * instead of reconstructing coverage from the last run's raw `known_gaps`.
   *
   * Optional and nullable on the overview: a reference predating the field
   * omits it, and the row falls back to the legacy `known_gaps` heuristic only
   * in that case (see `resolvePartialCoverageCue`). An empty array is a real
   * "no partial streams" answer, distinct from absence.
   */
  collectionReport?: readonly RefCollectionReportEntry[] | null;
  connectionHealth?: RefConnectionHealthSnapshot;
  connectionId?: string;
  /** Durable connector-instance lifecycle state. Revoked rows remain owner-visible. */
  connectionStatus?: string | null;
  connector: ConnectorManifest;
  connectorDisplayName?: string;
  connectorInstanceId?: string;
  error?: string;
  /** Shortcut: true iff lastRun.status ∈ {started, in_progress}. */
  isRunning: boolean;
  /** Most recent run (any status). Drives the status chip + elapsed time. */
  lastRun: ConnectorRunRef | null;
  /** Most recent SUCCEEDED run. Drives the "last synced" timestamp + delta. */
  lastSuccessfulRun: ConnectorRunRef | null;
  /**
   * Push-mode (local-device exporter) durable progress for this connection.
   * Populated only when the reference server has a trusted device-side
   * heartbeat row scoped to this `connectorInstanceId`. The records page
   * uses this to render "last ingest" / "last checked" instead of
   * "no scheduler run yet".
   */
  localDeviceProgress?: RefLocalDeviceProgress | null;
  retainedBytes?: RefRetainedBytesBreakdown | null;
  revokedAt?: string | null;
  streamCount?: number;
  streams: StreamSummary[];
  totalRecords: number;
  /**
   * Orthogonal state for `totalRecords` (Sol fourth-verdict P1.3).
   * `undefined` for a caller predating this field, preserving the exact
   * prior always-authoritative rendering in `resolveRecordCountDisplay`.
   */
  totalRecordsState?: RefCountState;
  totalRetainedBytes?: number | null;
}

/** Thin projection of RunSummary fields the dashboard index needs.
 *  Keeps this module decoupled from ref-client (which is AS-scoped). */
export interface ConnectorRunRef {
  event_count: number;
  failure_reason: string | null;
  first_at: string;
  known_gaps?: unknown[];
  last_at: string;
  run_id: string;
  status: string;
}

// ─── Display helpers (colocated to keep page files small) ────────────────

/**
 * All observed data keys across the provided records, in insertion order.
 * Used as the "All columns" superset the user can customize against.
 */
export function deriveAllColumns(records: StreamRecord[]): string[] {
  if (!records.length) {
    return [];
  }
  const keys = new Set<string>();
  for (const r of records) {
    if (r.data && typeof r.data === "object") {
      for (const k of Object.keys(r.data)) {
        keys.add(k);
      }
    }
  }
  return Array.from(keys);
}

/**
 * Backward-compatible cap — used only by callers that want a truncated view
 * and do not need quality filtering.
 */
export function deriveColumns(records: StreamRecord[], max = 10): string[] {
  return deriveAllColumns(records).slice(0, max);
}

const PRIORITY_KEYS = [
  "id",
  "name",
  "title",
  "subject",
  "label",
  "status",
  "state",
  "created_at",
  "updated_at",
  "emitted_at",
];

interface ColumnStats {
  allLong: boolean;
  allSameValue: boolean;
  nonNullCount: number;
}

function computeColumnStats(key: string, records: StreamRecord[]): ColumnStats {
  let nonNullCount = 0;
  let firstValue: string | null = null;
  let allSameValue = true;
  let allLong = true;
  for (const r of records) {
    const v = r.data?.[key];
    if (v === null || v === undefined) {
      continue;
    }
    nonNullCount += 1;
    const s = stringifyCell(v);
    if (firstValue === null) {
      firstValue = s;
    } else if (s !== firstValue) {
      allSameValue = false;
    }
    if (s.length <= 120) {
      allLong = false;
    }
  }
  return { allLong, allSameValue, nonNullCount };
}

function shouldKeepColumn(key: string, records: StreamRecord[]): boolean {
  const { nonNullCount, allSameValue, allLong } = computeColumnStats(key, records);
  if (nonNullCount === 0) {
    return false; // all-null in this page
  }
  if (nonNullCount >= 2 && allSameValue) {
    return false; // constant column
  }
  if (nonNullCount >= 2 && allLong) {
    return false; // blob column
  }
  return true;
}

/**
 * Progressive disclosure default column set. SLVP convention:
 *   1. If the stream's manifest declares `preview_fields: string[]`, use it
 *      (subset to keys actually present in the current page — a manifest
 *      may declare fields that don't appear in every record).
 *   2. Otherwise, heuristic: drop always-null, always-constant, and
 *      always-long-blob columns, then prefer PRIORITY_KEYS, cap at `limit`.
 *
 * A caller that already enumerated the page's field names with
 * `deriveAllColumns(records)` passes them as `observedColumns`, so the keys
 * are not enumerated a second time.
 */
export function computeDefaultColumns(
  records: StreamRecord[],
  streamManifest?: StreamManifest | null,
  limit = 6,
  observedColumns?: readonly string[]
): string[] {
  const all = observedColumns ? [...observedColumns] : deriveAllColumns(records);
  if (all.length === 0) {
    return [];
  }

  const previewFields = streamManifest?.preview_fields;
  const declared = Array.isArray(previewFields) ? previewFields.filter((f) => all.includes(f)) : [];
  if (declared.length > 0) {
    return declared;
  }

  const keep = all.filter((key) => shouldKeepColumn(key, records));

  keep.sort((a, b) => {
    const ai = PRIORITY_KEYS.indexOf(a);
    const bi = PRIORITY_KEYS.indexOf(b);
    if (ai !== -1 && bi !== -1) {
      return ai - bi;
    }
    if (ai !== -1) {
      return -1;
    }
    if (bi !== -1) {
      return 1;
    }
    return a.localeCompare(b);
  });

  return keep.slice(0, limit);
}

/**
 * Parse the user's URL `columns` selection into a resolved column list.
 *   - undefined / empty → defaults (caller-computed)
 *   - '*' → all observed columns
 *   - 'a,b,c' → exactly these, in this order, filtered to keys that appear
 */
export function resolveSelectedColumns(
  param: string | undefined,
  allColumns: string[],
  defaults: string[]
): { columns: string[]; mode: "default" | "custom" | "all" } {
  if (!param || param === "") {
    return { columns: defaults, mode: "default" };
  }
  if (param === "*") {
    return { columns: allColumns, mode: "all" };
  }
  const requested = param
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const valid = requested.filter((c) => allColumns.includes(c));
  if (valid.length === 0) {
    return { columns: defaults, mode: "default" };
  }
  return { columns: valid, mode: "custom" };
}

export interface StreamManifest {
  name: string;
  preview_fields?: string[];
  [k: string]: unknown;
}

export function stringifyCell(v: unknown): string {
  if (v === null || v === undefined) {
    return "";
  }
  if (typeof v === "string") {
    return v;
  }
  if (typeof v === "number" || typeof v === "boolean") {
    return String(v);
  }
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}\u2026` : s;
}

export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) {
    return "";
  }
  try {
    return new Date(iso).toISOString().replace("T", " ").replace(FRACTIONAL_SECONDS_RE, "Z");
  } catch {
    return iso;
  }
}

// ─── Stream health aggregation ──────────────────────────────────────────
//
// Samples up to `sampleSize` records (paginating the spec endpoint) and
// computes per-field null density, distinct value counts, whether the field
// appears anywhere in the data, and freshness (min/max `emitted_at` plus min/
// max of the manifest-declared `cursor_field` if any). Field set is the union
// of manifest-declared `schema.properties` and keys observed in the sample.

export interface FieldHealth {
  declared: boolean;
  distinctCapped: boolean;
  distinctValues: number; // capped; see DISTINCT_CAP
  name: string;
  nonNullCount: number;
  nullCount: number; // null / undefined / empty-string / []
  present: boolean; // appeared in at least one sampled record (non-missing key)
  sampleValue: string | null; // a short example non-null value, for context
}

export interface StreamHealth {
  connectorId: string;
  cursorField: string | null;
  cursorRange: { min: string | null; max: string | null } | null;
  emittedAt: { min: string | null; max: string | null };
  fields: FieldHealth[];
  /** Sampled records whose consent-time value is present but not valid: a grant limited by time leaves them out. */
  invalidTimes: number;
  limited: boolean; // totalRecords > sampled
  sampled: number;
  sampleLimit: number;
  streamName: string;
  summary: {
    declared: number;
    present: number;
    entirelyNull: number; // fields with nonNullCount === 0 (across sample)
    constValued: number; // fields with distinctValues === 1 and not all null
    declaredButAbsent: number; // manifest has it, data never emits it
    undeclaredPresent: number; // data has it, manifest doesn't declare it
  };
  totalRecords: number; // from RS metadata (not the sample)
}

const DISTINCT_CAP = 50;

function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined) {
    return true;
  }
  if (typeof v === "string" && v.length === 0) {
    return true;
  }
  if (Array.isArray(v) && v.length === 0) {
    return true;
  }
  return false;
}

function sampleRepr(v: unknown): string {
  if (v === null || v === undefined) {
    return "";
  }
  const s = typeof v === "string" ? v : stringifyCell(v);
  return truncate(s, 80);
}

function distinctKey(v: unknown): string {
  if (v === null || v === undefined) {
    return "\u0000null";
  }
  if (typeof v === "string") {
    return `s:${v}`;
  }
  if (typeof v === "number") {
    return `n:${String(v)}`;
  }
  if (typeof v === "boolean") {
    return `b:${String(v)}`;
  }
  try {
    return `j:${JSON.stringify(v)}`;
  } catch {
    return `x:${String(v)}`;
  }
}

interface ConsentTimeField {
  field: string;
  type: "date" | "date-time";
}

interface StreamDef {
  consent_time_field?: string;
  cursor_field?: string;
  schema?: { properties?: Record<string, { format?: string } | undefined> };
}

async function resolveStreamDef(
  connectorId: string,
  streamName: string
): Promise<{ consentTime: ConsentTimeField | null; cursorField: string | null; declaredProps: string[] }> {
  const { manifests, unreadableConnectorIds } = await readConnectorManifests();
  if (unreadableConnectorIds.includes(connectorId)) {
    throw new Error(`Could not read registered manifest for ${connectorId}`);
  }
  const manifest = findManifestForConnectorId(manifests, connectorId);
  const streamDef = (manifest?.streams ?? []).find((s) => s.name === streamName) as StreamDef | undefined;
  const declaredProps = streamDef?.schema?.properties ? Object.keys(streamDef.schema.properties) : [];
  const cursorField = streamDef?.cursor_field ?? null;
  const field = streamDef?.consent_time_field;
  const type = field ? streamDef?.schema?.properties?.[field]?.format : undefined;
  const consentTime: ConsentTimeField | null = field && (type === "date" || type === "date-time") ? { field, type } : null;
  return { consentTime, cursorField, declaredProps };
}

async function resolveTotalRecords(
  connectorId: string,
  streamName: string,
  opts: ConnectionReadOptions = {}
): Promise<number> {
  const meta = (await getStreamMetadata(connectorId, streamName, opts)) as { record_count?: number };
  // soft: health still works, just unknown total
  return typeof meta.record_count === "number" ? meta.record_count : 0;
}

async function paginateSampleRecords(
  connectorId: string,
  streamName: string,
  sampleLimit: number,
  pageSize: number,
  opts: ConnectionReadOptions = {}
): Promise<StreamRecord[]> {
  const records: StreamRecord[] = [];
  let cursor: string | undefined;
  while (records.length < sampleLimit) {
    const remaining = sampleLimit - records.length;
    // Cursor pagination: each page's cursor comes from the previous page's
    // response (page.next_cursor below), so pages cannot be fetched in
    // parallel — the next request isn't known until this one returns.
    // biome-ignore lint/performance/noAwaitInLoops: see comment above.
    const page = await queryRecords(connectorId, streamName, {
      connectionId: opts.connectionId,
      connectorInstanceId: opts.connectorInstanceId,
      cursor,
      limit: Math.min(pageSize, remaining),
    });
    records.push(...page.data);
    if (!(page.has_more && page.next_cursor)) {
      break;
    }
    cursor = page.next_cursor;
    if (page.data.length === 0) {
      break;
    }
  }
  return records;
}

function collectFieldNames(declaredProps: string[], records: StreamRecord[]): Set<string> {
  const fieldNames = new Set<string>(declaredProps);
  for (const r of records) {
    if (r.data && typeof r.data === "object") {
      for (const k of Object.keys(r.data)) {
        fieldNames.add(k);
      }
    }
  }
  return fieldNames;
}

interface FieldAgg {
  distinct: Set<string>;
  distinctCapped: boolean;
  nonNullCount: number;
  nullCount: number;
  present: boolean;
  sampleValue: string | null;
}

function initAggMap(fieldNames: Set<string>): Map<string, FieldAgg> {
  const agg = new Map<string, FieldAgg>();
  for (const f of fieldNames) {
    agg.set(f, {
      distinct: new Set<string>(),
      distinctCapped: false,
      nonNullCount: 0,
      nullCount: 0,
      present: false,
      sampleValue: null,
    });
  }
  return agg;
}

function updateFieldAgg(a: FieldAgg, hasKey: boolean, v: unknown): void {
  if (hasKey) {
    a.present = true;
  }
  if (isEmpty(v)) {
    a.nullCount += 1;
    return;
  }
  a.nonNullCount += 1;
  if (!a.sampleValue) {
    a.sampleValue = sampleRepr(v);
  }
  if (!a.distinctCapped) {
    a.distinct.add(distinctKey(v));
    if (a.distinct.size > DISTINCT_CAP) {
      a.distinctCapped = true;
    }
  }
}

interface RangeTracker {
  max: string | null;
  min: string | null;
}

function extendRange(range: RangeTracker, value: string): void {
  if (range.min === null || value < range.min) {
    range.min = value;
  }
  if (range.max === null || value > range.max) {
    range.max = value;
  }
}

function extractCursorValue(data: Record<string, unknown>, cursorField: string): string | null {
  const cv = data[cursorField];
  if (typeof cv === "string" && cv) {
    return cv;
  }
  if (typeof cv === "number") {
    return String(cv);
  }
  return null;
}

interface ScanResult {
  agg: Map<string, FieldAgg>;
  cursorRange: RangeTracker;
  emittedRange: RangeTracker;
}

function scanRecords(records: StreamRecord[], fieldNames: Set<string>, cursorField: string | null): ScanResult {
  const agg = initAggMap(fieldNames);
  const emittedRange: RangeTracker = { max: null, min: null };
  const cursorRange: RangeTracker = { max: null, min: null };

  for (const r of records) {
    if (r.emitted_at) {
      extendRange(emittedRange, r.emitted_at);
    }
    const data = (r.data ?? {}) as Record<string, unknown>;
    if (cursorField) {
      const cv = extractCursorValue(data, cursorField);
      if (cv !== null) {
        extendRange(cursorRange, cv);
      }
    }
    for (const [f, a] of agg) {
      const hasKey = Object.hasOwn(data, f);
      updateFieldAgg(a, hasKey, hasKey ? data[f] : undefined);
    }
  }

  return { agg, cursorRange, emittedRange };
}

function projectFields(agg: Map<string, FieldAgg>, declaredProps: string[]): FieldHealth[] {
  const declaredSet = new Set(declaredProps);
  return Array.from(agg, ([name, a]) => ({
    declared: declaredSet.has(name),
    distinctCapped: a.distinctCapped,
    distinctValues: a.distinct.size,
    name,
    nonNullCount: a.nonNullCount,
    nullCount: a.nullCount,
    present: a.present,
    sampleValue: a.sampleValue,
  })).sort((x, y) => {
    // declared-first, then by name, for stable display
    if (x.declared !== y.declared) {
      return x.declared ? -1 : 1;
    }
    return x.name.localeCompare(y.name);
  });
}

function computeFieldSummary(fields: FieldHealth[]) {
  return {
    constValued: fields.filter((f) => f.nonNullCount > 0 && f.distinctValues === 1).length,
    declared: fields.filter((f) => f.declared).length,
    declaredButAbsent: fields.filter((f) => f.declared && !f.present).length,
    entirelyNull: fields.filter((f) => f.present && f.nonNullCount === 0).length,
    present: fields.filter((f) => f.present).length,
    undeclaredPresent: fields.filter((f) => !f.declared && f.present).length,
  };
}

function countInvalidTimes(records: StreamRecord[], { field, type }: ConsentTimeField): number {
  return records.filter(({ data }) => {
    const value = (data as Record<string, unknown> | undefined)?.[field];
    return value !== undefined && value !== null && parseRecordInstantKeyBigInt(value, type) === null;
  }).length;
}

export async function streamHealth(
  connectorId: string,
  streamName: string,
  opts: {
    connectionId?: string | null;
    connectorInstanceId?: string | null;
    sampleSize?: number;
    pageSize?: number;
  } = {}
): Promise<StreamHealth> {
  const sampleLimit = Math.max(1, Math.min(opts.sampleSize ?? 2000, 20_000));
  const pageSize = Math.max(1, Math.min(opts.pageSize ?? 500, 1000));

  const { consentTime, cursorField, declaredProps } = await resolveStreamDef(connectorId, streamName);
  const totalRecords = await resolveTotalRecords(connectorId, streamName, {
    connectionId: opts.connectionId,
    connectorInstanceId: opts.connectorInstanceId,
  });

  const records = await paginateSampleRecords(connectorId, streamName, sampleLimit, pageSize, {
    connectionId: opts.connectionId,
    connectorInstanceId: opts.connectorInstanceId,
  });
  const fieldNames = collectFieldNames(declaredProps, records);
  const { agg, emittedRange, cursorRange } = scanRecords(records, fieldNames, cursorField);

  const fields = projectFields(agg, declaredProps);
  const summary = computeFieldSummary(fields);

  return {
    connectorId,
    cursorField,
    cursorRange: cursorField ? { max: cursorRange.max, min: cursorRange.min } : null,
    emittedAt: { max: emittedRange.max, min: emittedRange.min },
    fields,
    invalidTimes: consentTime ? countInvalidTimes(records, consentTime) : 0,
    limited: totalRecords > records.length,
    sampled: records.length,
    sampleLimit,
    streamName,
    summary,
    totalRecords,
  };
}

function projectRun(
  summary:
    | {
        run_id: string;
        first_at: string;
        last_at: string;
        event_count: number;
        status: string;
        failure_reason: string | null;
        known_gaps?: Record<string, unknown>[] | null;
      }
    | undefined
): ConnectorRunRef | null {
  if (!summary) {
    return null;
  }
  return {
    event_count: summary.event_count,
    failure_reason: summary.failure_reason,
    first_at: summary.first_at,
    known_gaps: summary.known_gaps ?? [],
    last_at: summary.last_at,
    run_id: summary.run_id,
    status: summary.status,
  };
}

export async function getConnectorOverview(connector: ConnectorManifest): Promise<ConnectorOverview> {
  try {
    const streams = await listStreams(connector.connector_id);
    const { totalRecords, totalRecordsState } = aggregateStreamRecordCounts(streams);

    // Run data: most-recent run (any status) + most-recent succeeded.
    // Kept lazy-import to avoid a cycle: ref-client imports from owner-token
    // which imports from here in some flows. Deferred require pattern.
    const { listRuns } = await import("./ref-client.ts");
    const [latestResp, successResp] = await Promise.all([
      listRuns({ connector_id: connector.connector_id, limit: 1 }),
      listRuns({ connector_id: connector.connector_id, limit: 1, status: "succeeded" }),
    ]);
    const lastRun = projectRun(latestResp.data?.[0]);
    const lastSuccessfulRun = projectRun(successResp.data?.[0]);
    const isRunning = lastRun !== null && isActiveConnectorRunSummaryStatus(lastRun.status);

    return {
      connector,
      isRunning,
      lastRun,
      lastSuccessfulRun,
      streams,
      totalRecords,
      totalRecordsState,
    };
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      throw err;
    }
    return {
      connector,
      error: err instanceof Error ? err.message : String(err),
      isRunning: false,
      lastRun: null,
      lastSuccessfulRun: null,
      streams: [],
      totalRecords: 0,
      // The read FAILED, so nothing is known about how much this connection
      // holds. `resolveRecordCountDisplay` short-circuits on `error` first, but
      // the state must not claim a measured zero for any other consumer.
      totalRecordsState: "unobserved",
    };
  }
}
