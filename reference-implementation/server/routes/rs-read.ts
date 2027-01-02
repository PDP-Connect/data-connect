// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the resource-server read/query route family under `/v1`.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family` (§3). Each `mount...`
// function registers one route at the same point in registration order where
// `server/index.js` previously registered it inline. Auth posture
// (`requireToken`), request-id / trace-id wiring, source-descriptor / manifest
// / grant resolution, `query.received` and `disclosure.served` spine emission,
// content negotiation, response-envelope shape, status codes, and error->HTTP
// mapping are all unchanged.
//
// The canonical `rs.*` operations (see `operations/rs-connectors-list`,
// `rs-schema-get`, `rs-streams-list`, `rs-streams-detail`,
// `rs-streams-aggregate`, `rs-records-list`, `rs-records-detail`,
// `rs-blobs-read`) own the read semantics and envelope shapes. This adapter
// owns the HTTP wiring only: it MUST NOT recompute visibility rules, disclosure
// totals, or envelope shapes locally. Every host capability the routes touch is
// injected via `MountRsReadContext` so the adapter never reaches back into the
// `buildRsApp` closure or speaks SQL directly.
//
// The three search routes (`/v1/search`, `/v1/search/semantic`,
// `/v1/search/hybrid`) keep their registration-time gating exactly: lexical is
// always mounted; semantic/hybrid are only mounted when their backends are
// configured, evaluated against `ctx.getSemanticBackend()` and the `opts`
// feature flags at mount time, identical to the inline behaviour.

import { type ConnectionReads, connectionReadsForOneRequest } from "../connection-identity.ts";
import { Readable } from "node:stream";
import { streamBlob } from "../stores/blob-pieces.ts";
import { BROWSE_PLACEMENT_HEADER, BROWSE_PLACEMENT_INTERNAL, BROWSE_TEXT_HEADER, BROWSE_TEXT_INTERNAL, SKIP_FRESHNESS_HEADER } from "../browse-content.ts";
import { RECORD_LIST_DEADLINE } from "../record-query-helpers.ts";
import { bearerToken } from "../../lib/bearer-token.ts";
import { READ_RECORD_SAMPLE_LIMIT, type ReadRecordReference } from "../../lib/app-history.ts";
import {
  type BlobsReadDependencies,
  type BlobsReadInput,
  BlobsReadNotFoundError,
  executeBlobsRead,
} from "../../operations/rs-blobs-read/index.ts";
import {
  type ConnectorsListDependencies,
  type ConnectorsListInput,
  executeConnectorsList,
} from "../../operations/rs-connectors-list/index.ts";
import {
  executeRecordDetail,
  type RecordDetailDependencies,
  type RecordDetailInput,
  RecordDetailVisibilityError,
} from "../../operations/rs-records-detail/index.ts";
import {
  executeRecordsList,
  type RecordsListDependencies,
  type RecordsListInput,
  RecordsListVisibilityError,
} from "../../operations/rs-records-list/index.ts";
import {
  projectSchemaCompactView,
  projectSchemaStreamScope,
  schemaSourceOptions,
} from "../../operations/rs-schema-get/compact-view.ts";
import {
  executeSchemaGet,
  type SchemaGetDependencies,
  type SchemaGetInput,
} from "../../operations/rs-schema-get/index.ts";
import {
  executeStreamsAggregate,
  type StreamsAggregateDependencies,
  type StreamsAggregateInput,
  StreamsAggregateVisibilityError,
} from "../../operations/rs-streams-aggregate/index.ts";
import {
  executeStreamDetail,
  type StreamDetailDependencies,
  type StreamDetailInput,
  StreamDetailVisibilityError,
} from "../../operations/rs-streams-detail/index.ts";
import {
  executeStreamsList,
  type StreamsListDependencies,
  type StreamsListInput,
} from "../../operations/rs-streams-list/index.ts";
import {
  type ClientReadScope,
  clientListReadMap,
  clientReadScope,
  holdsAnyStoredIdOrShape,
  isSafeClientHandle,
  projectClientListEnvelope,
  projectClientPlainEnvelope,
  projectClientSchema,
  projectClientSearchHit,
  projectClientStreamMetadata,
  projectClientStreamSummary,
  sanitizeErrorBody,
  safeClientListError,
  storedIdsOf,
  translateClientSelector,
} from "../pairwise-rs-list.ts";
import {
  clientGrantForPairwiseDetail,
  pairwiseClientReadMap,
  pairwiseOwnerReadMap,
  pairwiseOwnerReadMapForSource,
  parsePairwiseReadSelector,
  parsePairwiseReadSelectorSyntax,
  projectPairwiseDetailRecord,
  safePairwiseDetailError,
  safePairwiseFieldWindowError,
  type PairwiseReadMap,
} from "../pairwise-rs-identity.ts";
import { type MoneyFields, readGrantedMoneyFields, recordMoneyMetadata } from "../granted-money-fields.ts";
import { validateReadQueryKeys } from "../read-query-params.ts";
import { parseOwnerSearchScope, SEARCH_SCOPE_HEADER, streamInSearchScope } from "../owner-search-scope.ts";
import { parseSearchHybridParams } from "../../operations/rs-search-hybrid/index.ts";
import { parseSearchLexicalParams } from "../../operations/rs-search-lexical/index.ts";
import { parseSearchSemanticParams } from "../../operations/rs-search-semantic/index.ts";
import { parsePageOrder, rejectListOnlyParamsForChangesFeed, validateCountKind, validateWindowKind } from "../record-query-helpers.ts";
import { normalizeProjectionFields } from "../../operations/read-projection.ts";
import { SYNTAX_BEFORE_GRANT_LOCAL } from "../syntax-before-grant.ts";
import { isClientEventToken, openClientEventToken } from "../client-event-tokens.ts";
import { clampRecordsPageLimit } from "../connection-id-request.ts";
import { type buildRegisteredOwnerSchemaItems, listLiveGrantedSchemaSources, listOwnerStreamInstanceIds, withOwnerSemanticFields } from "../connector-schema-builder.ts";
import { sharedRunPages } from "../connector-run-evidence.ts";
import { grantReadScope, type RsFreshnessEntry, readRsFreshness } from "../rs-freshness.ts";
import { rejectExpandWithChangesFeed } from "../record-expand-helpers.ts";
import { filteredChangesFeedError, rejectUnsupportedClientQuery } from "../record-filters.ts";
import {
  clientFilterBinding,
  compileClientRequestFilters,
  type FilterField,
  parseClientFilterParameters,
} from "../client-request-filters.ts";
import { CHANGES_SINCE_MALFORMED_MESSAGE, issueRsCursor, type RsCursorKind, resolveRsCursor } from "../rs-opaque-cursors.ts";
import {
  clientReadableFieldNames,
  ungrantedFieldsError,
  readableFieldNames,
} from "../readable-fields.ts";
import { withTokenKindRecordShape } from "../record-wire-shape.ts";
import { ownerConnectionReadHandles, projectOwnerFreshnessHandles, projectOwnerListHandles } from "../owner-connection-read-handles.ts";
import { CONSOLE_OWNER_CLIENT_ID } from "../reference-local-defaults.ts";
import { isPostgresStorageBackend } from "../postgres-storage.ts";
import { connectionsWithOneSortField, type StoredSortCheck } from "../stores/record-derived-repair-store.ts";
import { type PersonScope, personScopeFromBearer, personScopeFromOwnerToken } from "../person-scope.ts";
import { BLOB_BINDING_PAGE } from "../stores/blob-store.ts";
import type { MiddlewareHandler, RouteArg } from "./_route-contract.ts";
import { serveRecordReferences } from "./record-references.ts";

/** The client's grant stream when it froze filter capability at approval (a 0.2.0 grant). */
function frozenFilterStream(tokenInfo: TokenInfo, streamName: string | null | undefined) {
  if (tokenInfo.pdpp_token_kind !== "client") {
    return undefined;
  }
  const stream = tokenInfo.grant?.streams?.find((entry) => entry.name === streamName);
  return stream?.filter_fields ? stream : undefined;
}

/** What a client may ask by name beyond the current declaration: the fields of its grant. */
interface GrantedFieldRule {
  /** What happens to a granted field the stream no longer declares: a 0.2.0 list omits it and says so. */
  readonly dropped: "omit" | "serve";
  readonly fields: readonly string[];
}

function grantedFieldRule(
  tokenInfo: TokenInfo,
  streamName: string | null | undefined,
  dropped: GrantedFieldRule["dropped"] = frozenFilterStream(tokenInfo, streamName) ? "omit" : "serve"
): GrantedFieldRule | undefined {
  const streamGrant =
    tokenInfo.pdpp_token_kind === "client"
      ? tokenInfo.grant?.streams?.find((entry) => entry.name === streamName)
      : undefined;
  return streamGrant ? { dropped, fields: clientReadableFieldNames(streamGrant) } : undefined;
}

/** The field names the schema tool lists for this caller on a stream: a client's grant fields, or the owner's declared fields. */
export function callerReadableFields(
  tokenInfo: TokenInfo,
  manifestStream: ManifestStreamLike | null | undefined
): string[] {
  const streamGrant =
    tokenInfo.pdpp_token_kind === "client"
      ? (tokenInfo.grant?.streams?.find((entry) => entry.name === manifestStream?.name) ?? null)
      : null;
  if (tokenInfo.pdpp_token_kind === "client") {
    const schema = manifestStream?.schema as { properties?: Record<string, unknown> } | undefined;
    const declaredFields = new Set(Object.keys(schema?.properties ?? {}));
    return clientReadableFieldNames(streamGrant).filter((field) => declaredFields.has(field));
  }
  return readableFieldNames(manifestStream, streamGrant);
}

/**
 * The request-syntax checks that need neither the grant nor the declaration, so they run before the stream is
 * looked up (Core "Query model": validate request syntax, resolve the grant, authorize the stream). A request that is
 * malformed on its face is 400 whether or not the token may read the stream, and says nothing about the stream.
 * The same tests the records operation applies after its stream check, in the same words. Anything that needs the
 * grant or the declaration (field membership, a declared view, sorts, relations, cursor context) stays where it is.
 */
function rejectMalformedFieldSelection(params: Readonly<Record<string, unknown>>, client: boolean): void {
  const { fields, view } = params;
  if (view && fields) {
    throw Object.assign(new Error("view and fields are mutually exclusive"), { code: "invalid_request" });
  }
  if (view && client) {
    throw Object.assign(
      new Error("Client record reads must use explicit fields; views are resolved when the grant is issued"),
      { code: "invalid_request" }
    );
  }
  if (!client || fields === undefined) {
    return;
  }
  const raw = Array.isArray(fields) ? fields : [fields];
  const named = raw.every((field) => typeof field === "string")
    ? raw.flatMap((field) => String(field).split(",")).filter((field) => field.trim())
    : [];
  if (named.length === 0) {
    throw Object.assign(new Error("Invalid fields syntax"), { code: "invalid_request", param: "fields" });
  }
}

/** Leaves the record-list syntax checks where the token check can run them before it refuses a stream outside the grant. */
function syntaxBeforeStreamGrant(check: (query: Record<string, unknown>, client: boolean) => void): MiddlewareHandler {
  return (...args: unknown[]) => {
    const req = args[0] as RouteRequest;
    const res = args[1] as RouteResponse;
    const next = args[2];
    if (res.locals) {
      res.locals[SYNTAX_BEFORE_GRANT_LOCAL] = (tokenInfo: { pdpp_token_kind?: string | null }) =>
        check({ ...(req.query as Record<string, unknown>) }, tokenInfo.pdpp_token_kind === "client");
    }
    return typeof next === "function" ? next() : undefined;
  };
}

function rejectMalformedListQuery(query: Record<string, unknown>, client: boolean): void {
  rejectMalformedFieldSelection(query, client);
  validateCountKind(query.count);
  validateWindowKind(query.window);
  parsePageOrder(query.order);
  clampRecordsPageLimit(query.limit);
}

/**
 * Core "Effective projection": a client read that asks for a field outside its grant is refused before the server looks
 * up the source's schema or a record. A request that also names a view gets the view's own refusal later.
 */
function refuseUngrantedClientFields(tokenInfo: TokenInfo, streamName: string, params: Record<string, unknown>): void {
  if (tokenInfo.pdpp_token_kind !== "client" || params.view) {
    return;
  }
  const streamGrant = tokenInfo.grant?.streams?.find((entry) => entry.name === streamName);
  const refusal = streamGrant ? ungrantedFieldsError(params.fields, clientReadableFieldNames(streamGrant)) : null;
  if (refusal) {
    throw refusal;
  }
}

/**
 * Validate a client list or aggregate read in Core's error order. A grant
 * without frozen filter capability keeps the 0.1.0 behavior: every filter is
 * rejected. A 0.2.0 grant checks fields, then filters, against the grant alone.
 */
function validateClientListFilters(tokenInfo: TokenInfo, streamName: string, params: Record<string, unknown>): void {
  const stream = frozenFilterStream(tokenInfo, streamName);
  rejectUnsupportedClientQuery(tokenInfo.pdpp_token_kind, params, stream);
  if (!stream) {
    refuseUngrantedClientFields(tokenInfo, streamName, params);
    return;
  }
  parseClientFilterParameters(params.filter);
  if (params.view && params.fields) {
    throw Object.assign(new Error("view and fields are mutually exclusive"), { code: "invalid_request" });
  }
  if (params.view) {
    throw Object.assign(
      new Error("Client record reads must use explicit fields; views are resolved when the grant is issued"),
      { code: "invalid_request" }
    );
  }
  if (params.fields !== undefined) {
    const rawFields = Array.isArray(params.fields) ? params.fields : [params.fields];
    if (!rawFields.every((field) => typeof field === "string")) {
      throw Object.assign(new Error("Invalid fields syntax"), { code: "invalid_request", param: "fields" });
    }
    const fields = rawFields
      .flatMap((item) => String(item).split(","))
      .map((field) => field.trim())
      .filter(Boolean);
    if (!fields.length) {
      throw Object.assign(new Error("Invalid fields syntax"), { code: "invalid_request", param: "fields" });
    }
    const refusal = ungrantedFieldsError(fields, stream.fields ?? []);
    if (refusal) {
      throw refusal;
    }
    params.fields = fields;
  }
  for (const param of ["field", "group_by", "group_by_time"]) {
    if (typeof params[param] === "string" && !stream.fields?.includes(params[param] as string)) {
      throw Object.assign(new Error(`Fields are not in this grant: ${String(params[param])}.`), {
        code: "field_not_granted",
        param,
      });
    }
  }
  compileClientRequestFilters(params.filter, stream);
}

// What a page cursor or changes_since token may be used with again (Core section 8): the grant, or the owner and
// connections, the stream, the resolved fields, the view, expansions, filters, order and contract version. The page
// size and the metadata requests (`count`, `window`) are not part of it. Storage cursors never leave the server.
function recordListCursorContext(
  tokenInfo: TokenInfo,
  grant: GrantLike | null,
  stream: string,
  params: Record<string, unknown>,
  bindings: readonly ReadRequestBinding[],
  manifestStream: ManifestStreamLike | undefined,
  source: SourceDescriptorLike | null,
  view: unknown,
  version: unknown
) {
  const { filter, ...query } = params;
  delete query.cursor;
  delete query.changes_since;
  for (const key of ["limit", "count", "window", "connector_id", "connection_id", "connector_instance_id"]) {
    delete query[key];
  }
  const fields = normalizeProjectionFields(query.fields);
  if (fields) query.fields = [...fields].sort();
  else delete query.fields;
  query.order = query.order ?? "desc";
  const isOwner = tokenInfo.pdpp_token_kind === "owner";
  const granted = grant?.streams?.find((entry) => entry.name === stream) ?? null;
  const sortField = (granted as { sort_field?: unknown } | null)?.sort_field;
  return {
    version: version ?? "0.1",
    authority: {
      token_kind: tokenInfo.pdpp_token_kind ?? null,
      subject_id: tokenInfo.subject_id ?? null,
      client_id: isOwner ? null : (tokenInfo.client_id ?? null),
      grant_id: tokenInfo.grant_id ?? null,
    },
    source: source?.id ?? null,
    bindings: bindings.map((b) => b.connectorInstanceId).sort(),
    stream,
    ownerOrder: isOwner ? { cursor_field: manifestStream?.cursor_field, primary_key: manifestStream?.primary_key } : null,
    granted,
    view: view ?? null,
    filters: frozenFilterStream(tokenInfo, stream) ? clientFilterBinding(filter) : (filter ?? null),
    query,
    // Refuses the page cursors from before apps' lists followed this field: their place may be in another order.
    ...(!isOwner && sortField ? { grantOrder: sortField } : {}),
  };
}

type RecordListCursorContext = ReturnType<typeof recordListCursorContext>;

/**
 * A sync token is bound to the order too (Core "Incremental sync"). The default order is written as null, as in the
 * tokens handed out before the order was bound, so an app that never asked for an order goes on from the token it holds.
 */
function contextForKind(context: RecordListCursorContext, kind: RsCursorKind) {
  if (kind === "page" && context.authority.token_kind === "owner" && isPostgresStorageBackend()) {
    // An earlier server could issue a position in the stored order while a repair was switching sort fields.
    return { ...context, ownerOrderVersion: 1 };
  }
  if (kind !== "changes_since") return context;
  // A change session has its own order, so the grant's sort field is no part of its token.
  const bound = { ...context };
  delete bound.grantOrder;
  const { order } = context.query;
  return { ...bound, query: { ...context.query, order: order === "desc" ? null : order } };
}

function invalidPublicCursor(param: string): Error {
  const message = param === "changes_since" ? CHANGES_SINCE_MALFORMED_MESSAGE : "Cursor does not belong to this query context";
  return Object.assign(new Error(message), { code: "invalid_cursor", param });
}

/** A sync token in the readable form handed out before tokens were bound: the app starts again, as for an expired one. */
function isUnboundSyncToken(token: string): boolean {
  try {
    const held = JSON.parse(Buffer.from(token, "base64").toString("utf8")) as { kind?: unknown; v?: unknown } | null;
    return held !== null && typeof held === "object" && (held.kind === "changes_since" || typeof held.v === "number");
  } catch {
    return false;
  }
}

/** The storage cursor behind an event's token, when this request reads the one connection the event was about. */
function openEventSyncToken(context: RecordListCursorContext, token: string, key: Buffer): string | null {
  const [connectorInstanceId, ...others] = context.bindings;
  if (connectorInstanceId === undefined || others.length > 0) return null;
  const { grant_id: grantId, subject_id: subjectId } = context.authority;
  const version = openClientEventToken(key, { connectorInstanceId, grantId, stream: context.stream, subjectId }, token);
  return version === null ? null : Buffer.from(JSON.stringify({ kind: "changes_since", version })).toString("base64");
}

async function readBoundRecordsPage(
  context: RecordListCursorContext,
  params: Record<string, unknown>,
  eventTokenKey: () => Buffer,
  run: (internal: Record<string, unknown>) => Promise<unknown>
): Promise<unknown> {
  // A request the changes feed never accepts is refused as such, whatever its token is bound to.
  if (params.changes_since !== undefined) {
    rejectListOnlyParamsForChangesFeed(params);
    rejectExpandWithChangesFeed(params, true);
    if (context.authority.token_kind === "owner" && params.filter !== undefined) throw filteredChangesFeedError();
  }
  const internal = { ...params };
  const since = typeof params.changes_since === "string" ? params.changes_since : null;
  const pageKind: RsCursorKind = since ? "changes_page" : "page";
  for (const param of ["cursor", "changes_since"] as const) {
    const token = params[param];
    if (token === undefined || token === null || (param === "changes_since" && token === "beginning")) continue;
    if (param === "changes_since" && typeof token === "string" && isUnboundSyncToken(token)) {
      throw Object.assign(new Error("changes_since token is no longer held; start again from beginning"), { code: "cursor_expired", param });
    }
    if (param === "changes_since" && typeof token === "string" && isClientEventToken(token)) {
      const cursor = openEventSyncToken(context, token, eventTokenKey());
      if (cursor === null) throw invalidPublicCursor(param);
      internal[param] = cursor;
      continue;
    }
    if (typeof token !== "string" || !/^pdc_[A-Za-z0-9_-]{32}$/.test(token)) throw invalidPublicCursor(param);
    const kind = param === "cursor" ? pageKind : "changes_since";
    // biome-ignore lint/performance/noAwaitInLoops: cursor and bookmark validation are ordered.
    const resolved = await resolveRsCursor({
      token, param, context: contextForKind(context, kind), accept: [kind],
    });
    let held: { cursor?: unknown; since?: unknown };
    try { held = JSON.parse(resolved.internalCursor); }
    catch { throw invalidPublicCursor(param); }
    if (!held || typeof held.cursor !== "string") throw invalidPublicCursor(param);
    internal[param] = held.cursor;
    // The `changes_since` of the first page is part of the context (Core "List records"), so leaving it out is another context.
    if (param === "cursor" && since !== (typeof held.since === "string" ? held.since : null)) throw invalidPublicCursor("cursor");
  }
  const result = await run(internal) as Record<string, unknown>;
  const response = { ...result };
  for (const key of ["next_cursor", "next_changes_since"] as const) {
    const cursor = response[key];
    if (typeof cursor !== "string") continue;
    const kind = key === "next_cursor" ? pageKind : "changes_since";
    // biome-ignore lint/performance/noAwaitInLoops: registry writes share per-scope quota accounting.
    response[key] = await issueRsCursor({
      context: contextForKind(context, kind), scope: { authority: context.authority, stream: context.stream },
      kind,
      positions: { connectorInstanceIds: context.bindings, stream: context.stream },
      internalCursor: JSON.stringify({ cursor, since: key === "next_cursor" ? since : null }),
    });
  }
  return response;
}

// Express-shaped surface, structurally typed to avoid pulling in the
// transport's `.js` ambient types. Matches the pattern established in
// `server/routes/ref-dataset.ts` / `ref-connectors.ts`.

interface RouteRequest {
  readonly method?: string;
  _pdpp_resolver_warnings?: ResolverWarning[] | undefined;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly params: Readonly<Record<string, string>>;
  readonly path: string;
  readonly query: Readonly<Record<string, unknown>>;
  // The host attaches `tokenInfo` during `requireToken`. Routes also stash
  // `_pdpp_resolver_warnings` on the request scope between resolution and
  // envelope assembly, mirroring the inline handlers.
  tokenInfo: TokenInfo;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  send: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => unknown;
  locals?: Record<string, unknown>;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

// Structural token shape. The host's `requireToken` middleware narrows the
// real object; these are the fields the read routes read.
interface TokenInfo {
  readonly client_id?: string | null;
  readonly grant?: GrantLike | null;
  readonly grant_id?: string | null;
  readonly pdpp_token_kind?: string | null;
  readonly subject_id?: string | null;
  readonly [key: string]: unknown;
}

interface GrantStreamLike {
  readonly filter_fields?: Record<string, FilterField>;
  readonly fields?: string[];
  readonly instance_ids?: string[] | null;
  readonly name?: string | null;
  readonly [key: string]: unknown;
}

interface GrantLike {
  readonly streams?: GrantStreamLike[] | null;
  readonly [key: string]: unknown;
}

interface ManifestStreamLike {
  readonly name?: string | null;
  readonly [key: string]: unknown;
}

interface ManifestLike {
  readonly streams?: ManifestStreamLike[] | null;
  readonly [key: string]: unknown;
}

interface SourceDescriptorLike {
  readonly id?: string | null;
  readonly kind?: string | null;
  readonly [key: string]: unknown;
}

interface StorageBindingLike {
  readonly connector_id?: string | null;
  readonly connector_instance_id?: string | null;
  readonly [key: string]: unknown;
}

interface OwnerScopeLike {
  readonly owner_subject_id: string | null;
  readonly source?: SourceDescriptorLike | null;
  readonly [key: string]: unknown;
}

interface ResolvedManifest {
  readonly manifest: ManifestLike;
  readonly source: SourceDescriptorLike;
  readonly storageBinding: StorageBindingLike;
  readonly [key: string]: unknown;
}

interface QueryActorContext {
  readonly actorId: string | null;
  readonly actorType: string;
  readonly scenarioId: string | null;
  readonly traceId: string | null;
}

interface ResolverWarning {
  readonly code?: string;
  readonly [key: string]: unknown;
}

interface ReadRequestBinding {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly displayName?: string | null;
  readonly [key: string]: unknown;
}

interface ReadRequestBindingsResult {
  readonly bindings: ReadRequestBinding[];
  readonly requestConnectionId?: string | null;
  readonly warnings?: ResolverWarning[];
  readonly [key: string]: unknown;
}

interface NativeManifest {
  readonly source_declaration?: { readonly source?: SourceDescriptorLike | null } | null;
  readonly storage_binding?: { connector_id?: string | null } | null;
  readonly [key: string]: unknown;
}

interface BlobBindingRow {
  readonly connector_id: string | null;
  readonly connector_instance_id: string | null;
  readonly record_key: string;
  readonly stream: string;
  readonly [key: string]: unknown;
}

interface BlobRow {
  readonly [key: string]: unknown;
}

interface BlobStoreLike {
  listBlobBindings: (
    blobId: string,
    connectorInstanceId: string,
    after?: { record_key: string; stream: string } | null
  ) => Promise<readonly BlobBindingRow[]> | readonly BlobBindingRow[];
  loadContentAddressedBlob: (blobId: string) => Promise<BlobRow | null>;
}

// The query-context object threaded through `emitQueryReceived` / `rejectQuery`.
// It is built and mutated by the handlers exactly as the inline code did;
// modeled as a permissive record so the adapter does not re-document the
// instrumentation contract.
type QueryContext = Record<string, unknown> & {
  sourceDescriptor: SourceDescriptorLike | null;
  queryData: Record<string, unknown>;
};

// Every host capability the read routes touch. These are all defined or
// imported in `server/index.js` (and are not exported there), so they are
// injected rather than imported. Signatures mirror the inline call sites; the
// permissive `unknown` returns keep the adapter from re-stating each helper's
// internal shape while still type-checking the wiring.
export interface MountRsReadContext {
  /** The key that opens the change token of an event (client-event-tokens.ts). */
  clientEventTokenKey: () => Buffer;
  aggregateRecordsAcrossBindings: (
    bindings: ReadRequestBinding[],
    stream: string,
    grant: GrantLike | null,
    params: Record<string, unknown>,
    manifest: ManifestLike,
    options: { extraWarnings: ResolverWarning[] }
  ) => Promise<unknown>;
  buildClientSourceDescriptor: (tokenInfo: TokenInfo) => SourceDescriptorLike | null;
  buildConnectorAwareFreshness: (evidence: unknown, recordLastUpdatedAt?: string | null) => unknown;

  // discovery / metadata / freshness builders
  buildConnectorDiscoveryItem: (args: {
    source: SourceDescriptorLike | null;
    storageBinding: StorageBindingLike;
    manifest: ManifestLike;
    grant?: GrantLike | null | undefined;
    person: PersonScope;
    reads?: ConnectionReads | undefined;
  }) => Promise<unknown>;
  buildConnectorSchemaItem: (args: {
    connectionId?: string | null | undefined;
    source: SourceDescriptorLike | null;
    storageBinding: StorageBindingLike;
    manifest: ManifestLike;
    grant?: GrantLike | null | undefined;
    person: PersonScope;
  }) => Promise<unknown>;
  buildOwnerQuerySourceDescriptor: (req: unknown, opts: unknown) => SourceDescriptorLike | null;
  buildOwnerReadGrant: (streamName: string) => GrantLike;
  buildRegisteredOwnerSchemaItems: typeof buildRegisteredOwnerSchemaItems;
  buildQueryActorContext: (tokenInfo: TokenInfo) => QueryActorContext;
  buildSourceDescriptor: (sourceBinding: unknown) => SourceDescriptorLike;
  buildStreamMetadataEntry: (args: {
    manifestStream: ManifestStreamLike | undefined;
    streamGrant: GrantStreamLike | null | undefined;
    grantStreams: GrantStreamLike[];
    freshness: unknown;
    manifestStreamNames?: Set<string> | null;
    moneyFields?: MoneyFields | undefined;
  }) => unknown;
  canonicalConnectorKey: (connectorId: string) => string | null;

  /**
   * Cheap, honest count of currently-dirty search-index scopes
   * (process-wide, not scoped to any one query). Used to attach an
   * additive `meta.index_maintenance` disclosure when nonzero. Optional so
   * hosts/tests that do not wire it simply omit the disclosure.
   */
  countSearchIndexDirtyScopes?: () => Promise<number>;

  // blob read
  createBlobStore: () => BlobStoreLike;
  decorateRecordBlobRefs: (record: unknown) => unknown;
  emitQueryReceived: (context: QueryContext, req: unknown) => Promise<void>;
  emitSpineEvent: (event: Record<string, unknown>) => Promise<unknown>;
  notifyAppRead?: (ownerSubjectId: string) => void;

  // request/response + instrumentation helpers
  ensureRequestId: (res: unknown) => string;
  finalizeCanonicalEnvelope: (payload: unknown, req: unknown) => unknown;
  getConnectorFreshnessEvidence: (args: {
    connectionIds?: readonly string[] | null;
    storageBinding: StorageBindingLike;
    manifest: ManifestLike;
    ownerSubjectId: string | null;
  }) => Promise<unknown>;
  getOwnerTokenSubjectId: (req: unknown) => string | null;
  getRecord: (
    storageTarget: StorageBindingLike,
    stream: string,
    recordKey: string,
    grant: GrantLike | null,
    manifest: ManifestLike
  ) => Promise<{ data?: { blob_ref?: { blob_id?: string } } } | null>;
  getRecordAcrossBindings: (
    bindings: ReadRequestBinding[],
    stream: string,
    recordId: string,
    grant: GrantLike | null,
    manifest: ManifestLike,
    params: Record<string, unknown>,
    options: { extraWarnings: ResolverWarning[] }
  ) => Promise<unknown>;
  getRecordFieldWindowAcrossBindings: (
    bindings: ReadRequestBinding[],
    stream: string,
    recordId: string,
    fieldPath: string,
    grant: GrantLike | null,
    manifest: ManifestLike,
    params: Record<string, unknown>,
    options: { extraWarnings: ResolverWarning[] }
  ) => Promise<unknown>;
  getSemanticBackend: () => { available: () => boolean } | null;
  getVisibleStreamFreshness: (args: {
    tokenInfo: TokenInfo;
    storageBinding: StorageBindingLike;
    stream: string;
  }) => Promise<unknown>;
  handleError: (res: unknown, err: unknown) => void;

  // records.js substrate reads
  listAllStreams: (storageBinding: StorageBindingLike) => Promise<unknown[]>;
  listRegisteredConnectorIds: () => Promise<string[]>;
  listStreamsAcrossBindings: (
    bindings: ReadRequestBinding[],
    grant: GrantLike | null,
    manifest: ManifestLike,
    options: { resolveBindingsForStream: (streamGrant: GrantStreamLike) => Promise<ReadRequestBinding[]> }
  ) => Promise<Record<string, unknown>[]>;
  readonly opts: Readonly<Record<string, unknown>>;
  queryRecordsAcrossBindings: (
    bindings: ReadRequestBinding[],
    stream: string,
    grant: GrantLike | null,
    params: Record<string, unknown>,
    manifest: ManifestLike,
    options: {
      connectionHandles: ReadonlyMap<string, string>;
      cursorAuthority: unknown;
      extraWarnings: ResolverWarning[];
      storedSortIsCurrent: StoredSortCheck;
    }
  ) => Promise<unknown>;
  rejectQuery: (
    res: unknown,
    req: unknown,
    context: QueryContext,
    err: unknown,
    param?: string | null
  ) => Promise<unknown>;
  readonly negotiateCoreVersion: MiddlewareHandler;
  readonly rejectUnsupportedCoreVersion: MiddlewareHandler;
  readonly requireCoreEndpointToken: MiddlewareHandler;
  readonly requireToken: MiddlewareHandler;
  resolveGrantManifest: (tokenInfo: TokenInfo, opts: unknown) => Promise<ResolvedManifest>;

  // manifest / grant / scope resolution
  resolveNativeManifest: (opts: unknown) => NativeManifest | null;
  resolveNativeStorageBinding: (opts: unknown) => StorageBindingLike | null;
  resolveOwnerManifest: (req: unknown, opts: unknown) => Promise<ResolvedManifest>;
  resolveOwnerManifestFromScope: (ownerScope: unknown, opts: unknown) => Promise<ResolvedManifest>;
  resolveOwnerReadScope: (req: unknown, opts: unknown) => Promise<OwnerScopeLike>;
  resolveReadRequestBindings: (args: {
    person: PersonScope;
    storageBinding: StorageBindingLike;
    grant: GrantLike | null;
    requestParams: Record<string, unknown>;
    streamName: string | null;
    ownerRead?: boolean;
  }) => Promise<ReadRequestBindingsResult>;
  validatePairwiseReadBindingOwnership: (args: {
    person: PersonScope;
    bindings: readonly { readonly source_id: string; readonly rs_instance: string }[];
  }) => Promise<void>;
  resolveRegisteredConnectorManifest: (connectorId: string) => Promise<ManifestLike>;
  resolveDeclaredConnectorSourceId: (connectorId: string) => Promise<string | null>;
  runHybridSearch: (args: Record<string, unknown>) => Promise<{ envelope: unknown; disclosureData: unknown }>;
  // search surfaces
  runLexicalSearch: (args: Record<string, unknown>) => Promise<{ envelope: unknown; disclosureData: unknown }>;
  runSemanticSearch: (args: Record<string, unknown>) => Promise<{ envelope: unknown; disclosureData: unknown }>;
  setReferenceTraceId: (res: unknown, traceId: string | null) => void;
  /**
   * Read-time self-heal (I3) trigger. MUST be non-blocking (fire-and-forget)
   * and internally deduplicated/cooldown-gated -- a single dirty scope's
   * backfill has no wall-clock bound, so awaiting this could hang an
   * ordinary search request. Returns void, not a Promise, specifically so a
   * caller cannot accidentally await it. Optional so tests/hosts that do not
   * wire it simply skip the self-heal (search still works, relying solely on
   * the periodic sweep for convergence).
   */
  triggerSearchIndexDirtySelfHeal?: () => void;
  validateRequestedQueryFieldParams: (
    requestParams: Record<string, unknown>,
    manifestStream: ManifestStreamLike | undefined,
    readableFields?: readonly string[],
    grant?: GrantedFieldRule
  ) => unknown[] | void;
}

function authorizationTokenId(req: RouteRequest): string | null {
  return bearerToken(req.headers.authorization);
}

// Resolve the request-time `connection_id`, honoring the deprecated
// `connector_instance_id` alias. Mirrors the inline precedence the
// `/v1/streams` handler used: explicit `connection_id` wins, then the
// alias, then null.
function resolveRequestConnectionId(query: Readonly<Record<string, unknown>>): string | null {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (typeof query?.connection_id === "string" && query.connection_id) {
    return query.connection_id;
  }
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (typeof query?.connector_instance_id === "string" && query.connector_instance_id) {
    return query.connector_instance_id;
  }
  return null;
}

function canonicalDetailUrl(req: RouteRequest, publicHandle: string): string {
  const rawUrl = (req as RouteRequest & { url?: string }).url;
  const path =
    typeof rawUrl === "string" && rawUrl.startsWith("/") ? rawUrl : req.path;
  const separator = path.indexOf("?");
  const pathname = separator < 0 ? path : path.slice(0, separator);
  const query = new URLSearchParams(
    separator < 0 ? "" : path.slice(separator + 1),
  );
  query.delete("connection_id");
  query.delete("connector_instance_id");
  query.delete("instance_id");
  query.set("instance_id", publicHandle);
  const search = query.toString();
  return search ? `${pathname}?${search}` : pathname;
}

function pairwiseSelectorPrelude(
  ctx: MountRsReadContext,
  projectError: (error: unknown) => Error & { code: string; param?: string },
): MiddlewareHandler {
  return (...args: unknown[]) => {
    const req = args[0] as RouteRequest;
    const res = args[1] as RouteResponse;
    const next = args[2];
    try {
      const handle = parsePairwiseReadSelectorSyntax(req.query ?? {});
      if (Object.hasOwn(req.query ?? {}, "connection_id")) {
        const query = { ...req.query };
        delete query.connection_id;
        if (!Object.hasOwn(query, "instance_id")) query.instance_id = handle;
        (req as RouteRequest & { query: Readonly<Record<string, unknown>> }).query = query;
      }
    } catch (error) {
      return ctx.handleError(res, projectError(error));
    }
    return typeof next === "function" ? next() : undefined;
  };
}

const PAIRWISE_SELECTOR_REFUSAL_LOCAL = "pdpp.pairwiseSelectorRefusal";
const SELECTOR_QUERY_KEYS = ["instance_id", "connection_id", "connector_instance_id"] as const;

/**
 * Selector rewrite that must run before the token check (the check reads the
 * query and must not see the public handle as a connection id), but that does
 * not answer. A malformed selector is parked on `res.locals` and the selector
 * keys are hidden from the token check; `rejectParkedPairwiseSelector` sends
 * the refusal once the caller is signed in, so sign-in is always answered first.
 */
function deferredPairwiseSelectorPrelude(
  ctx: MountRsReadContext,
  projectError: (error: unknown) => Error & { code: string; param?: string },
): MiddlewareHandler {
  return (...args: unknown[]) => {
    const req = args[0] as RouteRequest;
    const res = args[1] as RouteResponse;
    const next = args[2];
    try {
      const handle = parsePairwiseReadSelectorSyntax(req.query ?? {});
      if (Object.hasOwn(req.query ?? {}, "connection_id")) {
        const query = { ...req.query };
        delete query.connection_id;
        if (!Object.hasOwn(query, "instance_id")) query.instance_id = handle;
        (req as RouteRequest & { query: Readonly<Record<string, unknown>> }).query = query;
      }
    } catch (error) {
      // Without a place to park it, answer now rather than drop the refusal.
      if (!res.locals) return ctx.handleError(res, projectError(error));
      res.locals[PAIRWISE_SELECTOR_REFUSAL_LOCAL] = projectError(error);
      const query = { ...req.query };
      for (const key of SELECTOR_QUERY_KEYS) delete query[key];
      (req as RouteRequest & { query: Readonly<Record<string, unknown>> }).query = query;
    }
    return typeof next === "function" ? next() : undefined;
  };
}

function rejectParkedPairwiseSelector(ctx: MountRsReadContext): MiddlewareHandler {
  return (...args: unknown[]) => {
    const res = args[1] as RouteResponse;
    const next = args[2];
    const refusal = res.locals?.[PAIRWISE_SELECTOR_REFUSAL_LOCAL] as (Error & { code: string }) | undefined;
    if (refusal) return ctx.handleError(res, refusal);
    return typeof next === "function" ? next() : undefined;
  };
}

const ORIGINAL_QUERY_LOCAL = "pdpp.listOriginalQuery";

/**
 * The selector prelude of the list family. An app may select an instance by its handle (`instance_id`) or by the
 * stored id a saved link names (`connection_id`); the token check must not read either as a stored id before
 * the handler has resolved it against the app's own map. The request's query is kept so an owner read, whose
 * map and members are unchanged, gets exactly the request it sent.
 */
function listSelectorPrelude(ctx: MountRsReadContext): MiddlewareHandler {
  const rewrite = deferredPairwiseSelectorPrelude(ctx, (error) => error as Error & { code: string; param?: string });
  return (...args: unknown[]) => {
    const req = args[0] as RouteRequest;
    const res = args[1] as RouteResponse;
    if (res.locals) {
      res.locals[ORIGINAL_QUERY_LOCAL] = req.query;
    }
    // The deprecated stored-id alias is read by the token check as it always was.
    if (Object.hasOwn(req.query ?? {}, "connector_instance_id")) {
      return typeof args[2] === "function" ? (args[2] as () => unknown)() : undefined;
    }
    return rewrite(...args);
  };
}

/**
 * An owner may name a connection by the handle that rows and introspection carry; the storage layer reads the stored
 * id. Any other selector stays as sent: an ended connection has no handle, and the owner's read-scope checks decide it.
 */
function ownerSelectorQuery(query: Readonly<Record<string, unknown>>, tokenInfo: TokenInfo): Readonly<Record<string, unknown>> {
  const sent = query.connection_id ?? query.instance_id;
  if (typeof sent !== "string" || tokenInfo.pdpp_instance_bindings === undefined) return query;
  const ownerMap = pairwiseOwnerReadMap(tokenInfo);
  return ownerMap.byHandle.has(sent) ? translateClientSelector(query, ownerMap) : query;
}

/** After the token check: an owner read gets its own request back; an app's parked selector refusal is sent. */
function settleListSelector(ctx: MountRsReadContext): MiddlewareHandler {
  const reject = rejectParkedPairwiseSelector(ctx);
  return (...args: unknown[]) => {
    const req = args[0] as RouteRequest;
    const res = args[1] as RouteResponse;
    const next = args[2];
    if (req.tokenInfo?.pdpp_token_kind === "owner") {
      const original = (res.locals?.[ORIGINAL_QUERY_LOCAL] ?? req.query ?? {}) as Readonly<Record<string, unknown>>;
      try {
        (req as RouteRequest & { query: Readonly<Record<string, unknown>> }).query = ownerSelectorQuery(original, req.tokenInfo);
      } catch (error) {
        return ctx.handleError(res, error);
      }
      if (res.locals) {
        delete res.locals[PAIRWISE_SELECTOR_REFUSAL_LOCAL];
      }
      return typeof next === "function" ? next() : undefined;
    }
    return reject(...args);
  };
}

async function ownerDetailSourceId(
  ctx: MountRsReadContext,
  req: RouteRequest,
): Promise<string | null> {
  const nativeManifest = ctx.resolveNativeManifest(ctx.opts);
  const nativeSource = nativeManifest?.source_declaration?.source;
  if (nativeManifest) {
    if (typeof nativeSource?.id !== "string" || !nativeSource.id) {
      throw Object.assign(new Error("Configured owner source is unavailable"), {
        code: "not_found",
      });
    }
    return nativeSource.id;
  }
  if (!Object.hasOwn(req.query, "connector_id")) return null;
  const rawConnectorId = req.query.connector_id;
  if (typeof rawConnectorId !== "string" || !rawConnectorId.trim()) {
    throw Object.assign(
      new Error("connector_id must be a single non-empty string"),
      {
        code: "invalid_request",
        param: "connector_id",
      },
    );
  }
  const connectorId =
    ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId;
  // Use the same already-admitted source identity as owner handle issuance and verification.
  const sourceId = await ctx.resolveDeclaredConnectorSourceId(connectorId);
  if (!sourceId) {
    throw Object.assign(new Error("Registered owner source is unavailable"), {
      code: "not_found",
    });
  }
  return sourceId;
}

/** Replace every public selector alias with the one selected internal binding. */
function withInternalConnectionId(
  query: Readonly<Record<string, unknown>>,
  internalId: string
): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...query };
  delete rest.instance_id;
  delete rest.connection_id;
  delete rest.connector_instance_id;
  return { ...rest, connection_id: internalId };
}

/** The request with its instance selector resolved to the stored id storage reads. Not a spread: the host's request keeps `headers` and `path` on its prototype. */
function withClientSelector(
  incoming: RouteRequest,
  res: RouteResponse,
  readMap: PairwiseReadMap,
  options?: { acceptStoredIds?: boolean }
): RouteRequest {
  const sent = (res.locals?.[ORIGINAL_QUERY_LOCAL] as Readonly<Record<string, unknown>> | undefined) ?? incoming.query;
  return Object.create(incoming, {
    query: { value: translateClientSelector(incoming.query, readMap, sent, options), enumerable: true },
  }) as RouteRequest;
}

/**
 * The request as sent, minus its instance selector, when the app sent one; null when it sent none. Used when the
 * selector cannot be honoured: the request's own syntax is checked on this query, then the typed denial is sent
 * before any read runs, so the selector is never rejected as an unsupported `instance_id` and nothing is read or
 * recorded as served for a refused request.
 */
function sentQueryWithoutSelector(incoming: RouteRequest, res: RouteResponse): Record<string, unknown> | null {
  const sent = (res.locals?.[ORIGINAL_QUERY_LOCAL] as Readonly<Record<string, unknown>> | undefined) ?? incoming.query;
  if (!SELECTOR_QUERY_KEYS.some((key) => Object.hasOwn(sent, key))) return null;
  const query: Record<string, unknown> = { ...sent };
  for (const key of SELECTOR_QUERY_KEYS) delete query[key];
  return query;
}

/** The request without the selector it sent, or the request unchanged when it sent none. */
function withoutSentSelector(incoming: RouteRequest, res: RouteResponse): RouteRequest {
  const unselected = sentQueryWithoutSelector(incoming, res);
  if (!unselected) return incoming;
  return Object.create(incoming, { query: { value: unselected, enumerable: true } }) as RouteRequest;
}

/** A search envelope: hits and links projected, then scanned. */
function projectSearchEnvelope(body: Record<string, unknown>, scope: ClientReadScope): Record<string, unknown> {
  return projectClientPlainEnvelope(body, scope, (hit) => projectClientSearchHit(hit, scope));
}

/** The search operation's stream check: every named stream must be in the grant. */
function rejectSearchStreamsOutsideGrant(tokenInfo: TokenInfo, query: Record<string, unknown>): void {
  const raw = query.streams ?? query["streams[]"];
  const named = (Array.isArray(raw) ? raw : [raw])
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => value.length > 0);
  const granted = new Set((tokenInfo.grant?.streams ?? []).map((stream) => stream.name));
  for (const name of named) {
    if (!granted.has(name)) {
      throw Object.assign(new Error(`Stream '${name}' not in grant`), { code: "grant_stream_not_allowed" });
    }
  }
}

/** The search operation's cross-stream advertisement gate, run early so a refused selector gets the same code. */
function rejectSearchWithoutStreamsWhenCrossStreamDisabled(capabilities: unknown[], streams: string[] | null): void {
  const disabled = capabilities.some((c) => c !== null && typeof c === "object" && (c as {cross_stream?: unknown}).cross_stream === false);
  if (disabled && (streams === null || streams.length === 0)) {
    throw Object.assign(new Error("streams[] is required when cross_stream search is disabled"), { code: "invalid_request", param: "streams" });
  }
}

/**
 * The handles of the bindings that are usable on their own, for when the whole read scope cannot be built
 * because another binding is missing or unusable. A binding is usable when it names an instance of a grant
 * stream for the grant's source, carries no `grant_id`, and its handle neither is nor holds a stored id;
 * bindings that conflict over a handle or a stored id are dropped rather than guessed between. This never
 * widens what the caller may read: it only names, in a refusal, connections the grant already names, by the
 * handle the app already holds for each.
 */
function usableClientHandles(tokenInfo: TokenInfo, storedIds: readonly string[]): ReadonlyMap<string, string> {
  const byInternalId = new Map<string, string>();
  const grant = tokenInfo.grant;
  const sourceId = (grant?.source as { id?: unknown } | null | undefined)?.id;
  if (
    typeof tokenInfo.client_id !== "string" ||
    !tokenInfo.client_id ||
    typeof tokenInfo.subject_id !== "string" ||
    !tokenInfo.subject_id ||
    typeof sourceId !== "string" ||
    !sourceId ||
    !Array.isArray(grant?.streams)
  ) {
    return byInternalId;
  }
  const expected = new Set<string>();
  for (const stream of grant.streams) {
    if (!stream || typeof stream.name !== "string" || !stream.name || !Array.isArray(stream.instance_ids)) {
      continue;
    }
    for (const id of stream.instance_ids) {
      if (typeof id === "string" && id) {
        expected.add(JSON.stringify([sourceId, stream.name, id]));
      }
    }
  }
  const bindings = tokenInfo.pdpp_instance_bindings;
  if (!Array.isArray(bindings)) {
    return byInternalId;
  }
  // Collect every otherwise-usable binding first, then drop every stored id and every handle involved in
  // any conflict. Recording conflicts as bindings are scanned is order-dependent: a skipped conflicting
  // binding's handle would stay unrecorded, so a later binding could still claim that contested handle.
  const usable: { stored: string; handle: string }[] = [];
  for (const candidate of bindings) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      continue;
    }
    const binding = candidate as Record<string, unknown>;
    if (Object.hasOwn(binding, "grant_id")) {
      continue;
    }
    const handle = binding.instance_id;
    const stored = binding.rs_instance;
    const bindingSource = binding.source_id;
    const stream = binding.stream;
    if (
      typeof handle !== "string" ||
      !handle ||
      typeof stored !== "string" ||
      !stored ||
      typeof bindingSource !== "string" ||
      !bindingSource ||
      typeof stream !== "string" ||
      !stream ||
      !expected.has(JSON.stringify([bindingSource, stream, stored])) ||
      handle === stored ||
      !isSafeClientHandle(handle, storedIds)
    ) {
      continue;
    }
    usable.push({ stored, handle });
  }
  const handlesByStored = new Map<string, Set<string>>();
  const storedByHandle = new Map<string, Set<string>>();
  for (const { stored, handle } of usable) {
    if (!handlesByStored.has(stored)) handlesByStored.set(stored, new Set());
    handlesByStored.get(stored)?.add(handle);
    if (!storedByHandle.has(handle)) storedByHandle.set(handle, new Set());
    storedByHandle.get(handle)?.add(stored);
  }
  for (const { stored, handle } of usable) {
    if ((handlesByStored.get(stored)?.size ?? 0) === 1 && (storedByHandle.get(handle)?.size ?? 0) === 1) {
      byInternalId.set(stored, handle);
    }
  }
  return byInternalId;
}

/** Stored id -> this client's handle, for translating (not just filtering) error available_connections. */
function clientHandleMap(tokenInfo: TokenInfo): ReadonlyMap<string, string> {
  const storedIds = storedIdsOf(tokenInfo as never);
  try {
    return clientReadScope(tokenInfo as never).all.byInternalId;
  } catch {
    return usableClientHandles(tokenInfo, storedIds);
  }
}

/**
 * `available_connections` as the caller may see it, built from an allowlist. An owner keeps the stored
 * connection ids; a client (pairwise) token gets its own handle for each connection, through the same
 * by-stored-id map its other read replies use (`clientReadScope(...).all.byInternalId`), so the stored
 * internal id never reaches it on either the early or the handler path. When the whole scope cannot be
 * built because one binding is unusable, every usable binding still contributes its handle, so the
 * refusal the caller is told to retry with a connection id always names the handles it can retry with.
 * A source with no usable binding for this caller is named without a connection id rather than by its
 * stored id. Only `connector_key`, `stream` and `display_name` ride along, only as strings holding no
 * stored id (this grant's, any source's, or a real stored-id shape); every other member, and every
 * non-string value, is dropped, so no member can collapse the whole refusal downstream. The same
 * handle check applies on the scope and fallback paths alike.
 */
function projectAvailableConnectionsForCaller(tokenInfo: TokenInfo, sources: unknown[]): unknown[] {
  if (tokenInfo.pdpp_token_kind !== "client") {
    return sources;
  }
  const storedIds = new Set<string>(storedIdsOf(tokenInfo as never));
  for (const source of sources) {
    if (source && typeof source === "object" && !Array.isArray(source)) {
      for (const key of ["connection_id", "connector_instance_id"] as const) {
        const value = (source as Record<string, unknown>)[key];
        if (typeof value === "string" && value) storedIds.add(value);
      }
    }
  }
  let byInternalId: ReadonlyMap<string, string>;
  try {
    byInternalId = clientReadScope(tokenInfo as never).all.byInternalId;
  } catch {
    byInternalId = usableClientHandles(tokenInfo, [...storedIds]);
  }
  const knownHandles = new Set(byInternalId.values());
  return sources.map((source) => {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      return {};
    }
    const entry = source as Record<string, unknown>;
    const stored =
      typeof entry.connection_id === "string"
        ? entry.connection_id
        : typeof entry.connector_instance_id === "string"
          ? entry.connector_instance_id
          : null;
    const out: Record<string, unknown> = {};
    const handle = stored ? byInternalId.get(stored) : undefined;
    if (handle && isSafeClientHandle(handle, [...storedIds])) {
      out.connection_id = handle;
    } else if (
      typeof entry.instance_id === "string" &&
      knownHandles.has(entry.instance_id) &&
      isSafeClientHandle(entry.instance_id, [...storedIds])
    ) {
      out.instance_id = entry.instance_id;
    }
    for (const key of ["connector_key", "stream", "display_name"] as const) {
      const value = entry[key];
      if (typeof value === "string" && !holdsAnyStoredIdOrShape(value, [...storedIds])) {
        out[key] = value;
      }
    }
    return out;
  });
}

/** The one ambiguous detail=full error, early and handler alike. `availableConnections` is the explicit policy both callers share: the handler and the early check pass their schema sources, projected for the caller by `projectAvailableConnectionsForCaller`, so a client token is offered its pairwise handles and stored ids never reach it on either path. */
function buildAmbiguousSchemaDetailError(streamScope: string, sourceCount: number, availableConnections?: unknown[]): Error & {code?:string;param?:string;retry_with?:string;available_connections?:unknown[]} {
  const err = new Error(`schema detail "full" for stream "${streamScope}" matches ${sourceCount} sources; retry with connection_id to fetch one source's exhaustive schema.`) as Error & {code?:string;param?:string;retry_with?:string;available_connections?:unknown[]};
  err.code = "ambiguous_schema_detail"; err.param = "connection_id"; err.retry_with = "connection_id";
  if (availableConnections !== undefined) err.available_connections = availableConnections;
  return err;
}

/**
 * Early ambiguous detail=full check, counted over the same source set the handler counts (declared stream of live
 * granted connections, through schemaSourceOptions over the built item), but counted narrowly for the one stream:
 * no schema item is built, so no stream summaries, record counts or freshness evidence are read and their failure
 * or latency cannot change or delay the refusal. A granted instance that is retired, or whose stream the manifest
 * no longer declares, contributes no source here exactly as in the handler, so a refused selector gets the
 * no-selector answer. A caller who already sent connection_id keeps the selector denial instead of being told to
 * retry with one.
 */
/** Whether the early detail=full check can answer this request at all (see `buildEarlyFullDetailConstraintError`). */
function earlyFullDetailCheckApplies(query: Record<string, unknown>, sentSelectorKeys: readonly string[]): boolean {
  return (
    !sentSelectorKeys.includes("connection_id") &&
    readSchemaView(query) !== "compact" &&
    readSchemaDetail(query) === "full" &&
    !readSchemaConnectionScope(query)
  );
}

/**
 * The person scope and the resolved grant are the route's own, passed in by `buildClientSchemaGetPlan` (the one
 * place this route already makes its scope); this helper makes no new scope of its own.
 */
async function buildEarlyFullDetailConstraintError(tokenInfo: TokenInfo, query: Record<string, unknown>, sentSelectorKeys: readonly string[], person: PersonScope, grantResolved: ResolvedManifest): Promise<(Error & {code?:string;param?:string;retry_with?:string;available_connections?:unknown[]}) | null> {
  if (!earlyFullDetailCheckApplies(query, sentSelectorKeys)) return null;
  const streamScope = readSchemaStreamScope(query);
  if (!streamScope) return buildFullDetailConstraintError(true, null, null, null);
  const sources = await listLiveGrantedSchemaSources({
    grant: (tokenInfo.grant ?? null) as Record<string, unknown> | null,
    manifest: grantResolved.manifest as Record<string, unknown>,
    person,
    source: grantResolved.source as { kind?: string; id?: string },
    storageBinding: grantResolved.storageBinding,
    streamName: streamScope,
  });
  if (sources.length > 1) {
    return buildAmbiguousSchemaDetailError(streamScope, sources.length, projectAvailableConnectionsForCaller(tokenInfo, sources));
  }
  return null;
}

/**
 * Run `handler` for a client token with its instance selector resolved against the app's own map, and every JSON
 * reply projected before it is sent: `project` rewrites the success body, and an error body that names a stored id
 * is reduced to fixed text. A token whose bindings cannot be read is refused when a reply would be sent, not before,
 * so the request's own errors keep their place. Owner tokens run `handler` untouched.
 */
function clientProjected(
  ctx: MountRsReadContext,
  opts: {
    readonly project: (body: Record<string, unknown>, scope: ClientReadScope) => Record<string, unknown>;
    readonly stream?: boolean;
    /** The route's own syntax, value and stream checks, run on the request as sent minus its selector before a selector is refused. */
    readonly validateSyntax: (query: Record<string, unknown>, tokenInfo: TokenInfo, req: RouteRequest, sentSelectorKeys: readonly string[]) => void | Promise<void>;
    /** The route's `query.received` data block, for a refusal sent before the handler runs. */
    readonly queryData: (query: Record<string, unknown>) => Record<string, unknown>;
    readonly streamId?: (req: RouteRequest) => string | null;
  },
  handler: RouteHandler
): RouteHandler {
  return async (incoming: RouteRequest, res: RouteResponse) => {
    if (incoming.tokenInfo?.pdpp_token_kind !== "client") {
      return handler(incoming, res);
    }
    const storedIds = storedIdsOf(incoming.tokenInfo as never);
    let scope: ClientReadScope | null = null;
    let invalid: unknown = null;
    let req = incoming;
    try {
      scope = clientReadScope(incoming.tokenInfo as never);
      const streamMap = opts.stream ? scope.mapFor(incoming.params.stream as string) : undefined;
      if (!opts.stream || streamMap) {
        req = withClientSelector(incoming, res, streamMap ?? scope.all);
      }
    } catch (error) {
      invalid = error;
      scope = null;
      const unselected = sentQueryWithoutSelector(incoming, res);
      if (unselected) {
        // The refusal is sent here, before the handler, so it writes the same
        // query.received / query.rejected pair the handler's catch would: the
        // trace id on the reply resolves to this refusal in the activity trace.
        const { tokenInfo } = incoming;
        const queryId = ctx.ensureRequestId(res);
        const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
        ctx.setReferenceTraceId(res, traceId);
        const queryContext: QueryContext = {
          actorId,
          actorType,
          queryData: opts.queryData(unselected),
          queryId,
          scenarioId,
          sourceDescriptor: ctx.buildClientSourceDescriptor(tokenInfo),
          streamId: opts.streamId ? opts.streamId(incoming) : null,
          tokenInfo,
          traceId,
        };
        let refusal: unknown = invalid;
        try {
          const sentQuery = (res.locals?.[ORIGINAL_QUERY_LOCAL] as Readonly<Record<string, unknown>> | undefined) ?? incoming.query;
          await opts.validateSyntax(unselected, tokenInfo, incoming, SELECTOR_QUERY_KEYS.filter((key) => Object.hasOwn(sentQuery, key)));
        } catch (syntaxError) {
          refusal = syntaxError;
        }
        await ctx.emitQueryReceived(queryContext, incoming);
        const sanitising: RouteResponse = Object.create(res, {
          json: { value: (body: unknown) => res.json(body && typeof body === "object" && "error" in body ? sanitizeErrorBody(body, storedIds, clientHandleMap(incoming.tokenInfo as TokenInfo)) : body) },
          // pdppError replies via res.status(status).json(body) and transport status() returns the
          // closure res, so every chainable method must return this wrapper or sanitising never runs.
          status: { value: (code: number) => { (res as unknown as { status: (c: number) => unknown }).status(code); return sanitising; } },
          header: { value: (...args: unknown[]) => { (res as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>).header?.(...args); return sanitising; } },
          setHeader: { value: (...args: unknown[]) => { (res as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>).setHeader?.(...args); return sanitising; } },
          type: { value: (...args: unknown[]) => { (res as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>).type?.(...args); return sanitising; } },
          send: { value: (body: unknown) => { res.send(body && typeof body === "object" && "error" in body ? sanitizeErrorBody(body, storedIds, clientHandleMap(incoming.tokenInfo as TokenInfo)) : body); return sanitising; } },
        }) as RouteResponse;
        return await ctx.rejectQuery(sanitising, incoming, queryContext, safeClientListError(refusal, storedIds, clientHandleMap(incoming.tokenInfo as TokenInfo)));
      }
    }
    const projecting: RouteResponse = Object.create(res, {
      json: {
        value: (body: unknown) => {
          if (body && typeof body === "object" && "error" in body) {
            return res.json(sanitizeErrorBody(body, storedIds, clientHandleMap(incoming.tokenInfo as TokenInfo)));
          }
          if (invalid) {
            throw invalid;
          }
          return res.json(scope ? opts.project(body as Record<string, unknown>, scope) : body);
        },
      },
      status: { value: (code: number) => { (res as unknown as { status: (c: number) => unknown }).status(code); return projecting; } },
      header: { value: (...args: unknown[]) => { (res as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>).header?.(...args); return projecting; } },
      setHeader: { value: (...args: unknown[]) => { (res as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>).setHeader?.(...args); return projecting; } },
      type: { value: (...args: unknown[]) => { (res as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>).type?.(...args); return projecting; } },
      send: { value: (body: unknown) => { res.send(body && typeof body === "object" && "error" in body ? sanitizeErrorBody(body, storedIds, clientHandleMap(incoming.tokenInfo as TokenInfo)) : body); return projecting; } },
    }) as RouteResponse;
    return handler(req, projecting);
  };
}

/** A client token's view of one stream for a list-family read: its read map and the stored ids it must never see. */
interface ClientListScope {
  readonly readMap: PairwiseReadMap;
  readonly storedIds: readonly string[];
}

/**
 * Null for an owner token, and for a stream the grant does not name (the existing read path refuses that with its
 * own error). Throws `grant_invalid` when the token's bindings do not cover its grant: nothing is read then.
 */
function clientListScope(tokenInfo: TokenInfo, streamName: string | undefined): ClientListScope | null {
  if (tokenInfo.pdpp_token_kind !== "client" || !streamName) {
    return null;
  }
  if (!tokenInfo.grant?.streams?.some((stream) => stream.name === streamName)) {
    return null;
  }
  return { readMap: clientListReadMap(tokenInfo as never, streamName), storedIds: storedIdsOf(tokenInfo as never) };
}

interface PairwiseSingleRecordContext {
  grant: GrantLike;
  manifest: ManifestLike;
  ownerRead: boolean;
  readMap: PairwiseReadMap;
  requestParams: Record<string, unknown>;
  selection: { readonly handle: string; readonly internalId: string };
  sourceDescriptor: SourceDescriptorLike | null;
  storageBinding: StorageBindingLike;
}

/**
 * Resolve one public instance selector through the authenticated pairwise boundary: validate the shape and
 * uniqueness of every authenticated mapping, narrow to the selected instance, check live ownership of that one
 * instance and return the frozen single-instance grant. An instance retired since the token was issued does not
 * block a read of another. Storage only ever sees `requestParams.connection_id`, the selected internal binding.
 */
async function preparePairwiseSingleRecordContext(
  ctx: MountRsReadContext,
  req: RouteRequest,
  tokenInfo: TokenInfo,
  person: PersonScope,
  queryContext: QueryContext,
  streamName: string
): Promise<PairwiseSingleRecordContext> {
  const ownerRead = tokenInfo.pdpp_token_kind === "owner";
  const ownerMap = ownerRead ? pairwiseOwnerReadMap(tokenInfo) : null;
  let readMap = ownerMap;
  let selection: ReturnType<typeof parsePairwiseReadSelector> | null = null;
  let scopeReq = req;

  // `pairwiseOwnerReadMap` has already validated every mapping's shape and uniqueness; live ownership is checked
  // for the selected instance only.
  if (ownerMap) {
    const sourceId = await ownerDetailSourceId(ctx, req);
    readMap = sourceId ? pairwiseOwnerReadMapForSource(ownerMap, sourceId) : ownerMap;
    selection = parsePairwiseReadSelector(req.query, readMap);
    await ctx.validatePairwiseReadBindingOwnership({
      person,
      bindings: readMap.bindings.filter((binding) => binding.rs_instance === selection?.internalId),
    });
    scopeReq = { ...req, query: withInternalConnectionId(req.query, selection.internalId) };
  }

  const { storageBinding, manifest, sourceDescriptor } = await resolveReadScope(ctx, scopeReq, tokenInfo, queryContext);

  if (!ownerMap) {
    readMap = pairwiseClientReadMap(tokenInfo, sourceDescriptor?.id ?? "", streamName);
    selection = parsePairwiseReadSelector(req.query, readMap);
    await ctx.validatePairwiseReadBindingOwnership({
      person,
      bindings: readMap.bindings.filter((binding) => binding.rs_instance === selection?.internalId),
    });
  }
  if (!readMap || !selection) {
    throw Object.assign(new Error("Record identity is unavailable"), { code: "grant_invalid" });
  }

  const grant = ownerRead
    ? ctx.buildOwnerReadGrant(streamName)
    : (clientGrantForPairwiseDetail(
        (tokenInfo.grant ?? { streams: [] }) as unknown as Record<string, unknown>,
        streamName,
        selection.internalId
      ) as GrantLike);
  return {
    grant,
    manifest,
    ownerRead,
    readMap,
    requestParams: withInternalConnectionId(req.query, selection.internalId),
    selection,
    sourceDescriptor,
    storageBinding,
  };
}

function sourceIdentityValue(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return null;
}

function withRecordSourceIdentity(
  record: Record<string, unknown>,
  refs: {
    sourceDescriptor: SourceDescriptorLike | null;
    storageBinding: StorageBindingLike | null;
  }
): Record<string, unknown> {
  const connectorKey = sourceIdentityValue(refs.sourceDescriptor?.id, refs.storageBinding?.connector_id);
  return {
    ...(connectorKey ? { connector_key: connectorKey } : {}),
    ...(record as Record<string, unknown>),
  };
}

interface ReadScope {
  manifest: ManifestLike;
  sourceDescriptor: SourceDescriptorLike | null;
  storageBinding: StorageBindingLike;
}

// Map an operation's `*VisibilityError` to a `rejectQuery` response. The
// operation runs; if it throws a visibility error matching `errorType`, the
// route emits the canonical rejected-query response and the returned `rejected`
// flag tells the handler to stop. Any other error rethrows. Mirrors the inline
// `try { ... } catch (e) { if (e instanceof XVisibilityError) return rejectQuery(...) ; throw e }`.
async function runWithVisibilityRejection<T>(
  run: () => Promise<T>,
  errorType: new (...errArgs: never[]) => Error,
  reject: (err: Error & { code?: string }) => Promise<unknown>
): Promise<{ rejected: true } | { rejected: false; result: T }> {
  try {
    return { rejected: false, result: await run() };
  } catch (err) {
    if (err instanceof errorType) {
      const mapped = new Error((err as Error).message) as Error & { code?: string };
      // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
      const code = (err as Error & { code?: string }).code;
      if (code !== undefined) {
        mapped.code = code;
      }
      await reject(mapped);
      return { rejected: true };
    }
    throw err;
  }
}

// Build the `stream_aggregate` `query.received` data block from the raw query
// params. Behaviour-identical to the inline literal.
function buildAggregateQueryEventData(requestParams: Record<string, unknown>): Record<string, unknown> {
  const stringOrNull = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    field: stringOrNull(requestParams.field),
    granularity: stringOrNull(requestParams.granularity),
    group_by: stringOrNull(requestParams.group_by),
    group_by_time: stringOrNull(requestParams.group_by_time),
    limit: requestParams.limit ? Number(requestParams.limit) : null,
    metric: stringOrNull(requestParams.metric),
    query_shape: "stream_aggregate",
  };
}

// Integer query-param shape used by the field-window selector coercion. Hoisted
// to module scope so the route handler does not recompile it per request.
const INTEGER_PARAM_RE = /^-?\d+$/;

// Thrown by `coerceWindowSelectorParams` when a present numeric selector is not
// an integer. Carries the substrate's `invalid_window` code so the route maps
// it to the same HTTP 400 a malformed in-process call would produce.
class InvalidWindowParamError extends Error {
  code = "invalid_window";
  param: string;
  constructor(param: string) {
    super(`${param} must be an integer`);
    this.name = "InvalidWindowParamError";
    this.param = param;
  }
}

// Coerce the field-window numeric selectors (`offset_chars`, `limit_chars`) from
// HTTP query strings to integers in place. Absent/empty values are dropped so
// the substrate applies its defaults; a present non-integer is a typed
// `invalid_window` error. Keeping this at module scope (rather than inline in
// the handler) hoists the regex and keeps the handler's complexity bounded.
function coerceWindowSelectorParams(requestParams: Record<string, unknown>): void {
  for (const key of ["offset_chars", "limit_chars", "before_chars", "after_chars"]) {
    const raw = requestParams[key];
    if (raw === undefined || raw === null || raw === "") {
      delete requestParams[key];
      continue;
    }
    const text = String(raw).trim();
    if (!INTEGER_PARAM_RE.test(text)) {
      throw new InvalidWindowParamError(key);
    }
    requestParams[key] = Number.parseInt(text, 10);
  }
}

async function rejectInvalidWindowParams(
  ctx: MountRsReadContext,
  res: RouteResponse,
  req: RouteRequest,
  queryContext: QueryContext,
  requestParams: Record<string, unknown>
): Promise<boolean> {
  try {
    coerceWindowSelectorParams(requestParams);
    return false;
  } catch (err) {
    if (err instanceof InvalidWindowParamError) {
      await ctx.rejectQuery(res, req, queryContext, err);
      return true;
    }
    throw err;
  }
}

// Owner/client source + manifest + storage-binding resolution shared by the
// stream-detail, aggregate, records-list, record-detail, and blob-read routes.
// Sets `queryContext.sourceDescriptor` as a side effect (matching the inline
// handlers, which set it before any manifest work so malformed-connector
// failures stay attributable in `query.received` / `query.rejected`) and
// returns the resolved trio. Behaviour-identical to the previous inline
// branches.
async function resolveReadScope(
  ctx: MountRsReadContext,
  req: RouteRequest,
  tokenInfo: TokenInfo,
  queryContext: QueryContext
): Promise<ReadScope> {
  if (tokenInfo.pdpp_token_kind === "owner") {
    const ownerScope = await ctx.resolveOwnerReadScope(req, ctx.opts);
    const sourceDescriptor = ctx.buildSourceDescriptor(ownerScope.source);
    queryContext.sourceDescriptor = sourceDescriptor;
    const ownerResolved = await ctx.resolveOwnerManifestFromScope(ownerScope, ctx.opts);
    return { manifest: ownerResolved.manifest, sourceDescriptor, storageBinding: ownerResolved.storageBinding };
  }
  const grantResolved = await ctx.resolveGrantManifest(tokenInfo, ctx.opts);
  queryContext.sourceDescriptor = grantResolved.source;
  return {
    manifest: grantResolved.manifest,
    sourceDescriptor: grantResolved.source,
    storageBinding: grantResolved.storageBinding,
  };
}

// Shared `disclosure.served` spine emission. Owns the common event scaffold
// (actor / subject / object / token coordinates) so each route handler only
// supplies the per-query fields. Behaviour-identical to the inline
// `ctx.emitSpineEvent({ event_type: "disclosure.served", ... })` calls.
async function emitDisclosureServed(
  ctx: MountRsReadContext,
  args: {
    req: RouteRequest;
    tokenInfo: TokenInfo;
    actorType: string;
    actorId: string | null;
    traceId: string | null;
    scenarioId: string | null;
    queryId: string;
    streamId?: string | null;
    data: Record<string, unknown>;
    returnedRecords?: readonly unknown[];
  }
): Promise<unknown> {
  const { tokenInfo } = args;
  const appRead = tokenInfo.pdpp_token_kind !== "owner" && tokenInfo.client_id !== CONSOLE_OWNER_CLIENT_ID &&
    Boolean(tokenInfo.client_id && tokenInfo.grant_id);
  const sample = appRead && args.returnedRecords ? sampleReadRecords(args.returnedRecords) : undefined;
  const event: Record<string, unknown> = {
    actor_id: args.actorId,
    actor_type: args.actorType,
    client_id: tokenInfo.client_id || null,
    data: sample ? { ...args.data, ...sample } : args.data,
    event_type: "disclosure.served",
    grant_id: tokenInfo.grant_id || null,
    object_id: args.queryId,
    object_type: "query",
    scenario_id: args.scenarioId,
    status: "succeeded",
    subject_id: tokenInfo.subject_id || null,
    subject_type: "subject",
    token_id: authorizationTokenId(args.req),
    trace_id: args.traceId,
  };
  if (args.streamId !== undefined) {
    event.stream_id = args.streamId;
  }
  const stored = await ctx.emitSpineEvent(event);
  if (stored && sample?.records_sample?.length && tokenInfo.subject_id) {
    ctx.notifyAppRead?.(tokenInfo.subject_id);
  }
  return stored;
}

// Only these coordinates cross from a read response into its durable event.
function sampleReadRecords(items: readonly unknown[]) {
  const records_sample: ReadRecordReference[] = [];
  const sources = new Set<string>();
  const sampledSources = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const connection_id = sourceIdentityValue(record.connection_id, record.connector_instance_id);
    const record_id = sourceIdentityValue(record.record_id, record.record_key, record.id);
    if (!(connection_id && record_id && typeof record.stream === "string")) {
      continue;
    }
    sources.add(connection_id);
    if (records_sample.length >= READ_RECORD_SAMPLE_LIMIT) {
      continue;
    }
    records_sample.push({ connection_id, stream: record.stream, record_id });
    sampledSources.add(connection_id);
  }
  const other_record_source_ids = [...sources].filter(id => !sampledSources.has(id));
  return {
    ...(records_sample.length ? { records_sample } : {}),
    ...(other_record_source_ids.length ? { other_record_source_ids } : {}),
  };
}

// Fold resolver-level warnings into a list body's `meta.warnings[]`, preserving
// any pre-existing meta/warnings. Behaviour-identical to the inline merge the
// `/v1/streams` handler used.
function mergeResolverWarningsIntoBody(body: Record<string, unknown>, resolverWarnings: unknown): void {
  if (!(Array.isArray(resolverWarnings) && resolverWarnings.length)) {
    return;
  }
  const existingMeta =
    body.meta && typeof body.meta === "object" && !Array.isArray(body.meta)
      ? (body.meta as Record<string, unknown>)
      : null;
  const existingWarnings = existingMeta && Array.isArray(existingMeta.warnings) ? existingMeta.warnings : [];
  body.meta = {
    ...(existingMeta || {}),
    warnings: [...existingWarnings, ...resolverWarnings],
  };
}

// The owner/client actor block shared by the record-reading routes.
function buildReadActor(tokenInfo: TokenInfo): Record<string, unknown> {
  return tokenInfo.pdpp_token_kind === "owner"
    ? { kind: "owner", subject_id: tokenInfo.subject_id || null }
    : {
        client_id: tokenInfo.client_id || null,
        grant_id: tokenInfo.grant_id || null,
        kind: "client",
        subject_id: tokenInfo.subject_id || null,
      };
}

// GET /v1/connectors — bearer-scoped connector/source discovery
export function mountRsConnectors(app: AppLike, ctx: MountRsReadContext): void {
  app.get(
    "/v1/connectors",
    { contract: "listConnectors" },
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    async (req: RouteRequest, res: RouteResponse) => {
      let queryContext: QueryContext | null = null;
      try {
        const { tokenInfo } = req;
        const queryId = ctx.ensureRequestId(res);
        const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
        ctx.setReferenceTraceId(res, traceId);

        queryContext = {
          actorId,
          actorType,
          queryData: { query_shape: "connector_list" },
          queryId,
          scenarioId,
          sourceDescriptor:
            tokenInfo.pdpp_token_kind === "owner"
              ? ctx.buildOwnerQuerySourceDescriptor(req, ctx.opts)
              : ctx.buildClientSourceDescriptor(tokenInfo),
          tokenInfo,
          traceId,
        };

        validateReadQueryKeys("connectors", req.query);
        const reads = connectionReadsForOneRequest();

        let operationInput: Record<string, unknown>;
        let dependencies: Record<string, unknown>;
        if (tokenInfo.pdpp_token_kind === "owner") {
          operationInput = {
            actor: { kind: "owner", subject_id: tokenInfo.subject_id || null },
          };
          const nativeManifest = ctx.resolveNativeManifest(ctx.opts);
          const nativeStorageBinding = ctx.resolveNativeStorageBinding(ctx.opts);
          if (nativeManifest && nativeStorageBinding) {
            const source = ctx.buildSourceDescriptor(nativeManifest.source_declaration?.source);
            queryContext.sourceDescriptor = source;
            dependencies = {
              getSourceDescriptor: () => source,
              listConnectorItems: async () => {
                const item = await ctx.buildConnectorDiscoveryItem({
                  manifest: nativeManifest,
                  person: personScopeFromBearer(tokenInfo),
                  reads,
                  source,
                  storageBinding: nativeStorageBinding,
                });
                return [item];
              },
            };
          } else {
            // Multiple registered connectors: no single source descriptor; the
            // disclosure event has historically emitted `source: null` for this
            // branch. The operation propagates `null` through verbatim.
            dependencies = {
              getSourceDescriptor: () => null,
              listConnectorItems: async () => {
                const connectorIds = await ctx.listRegisteredConnectorIds();
                return Promise.all(
                  connectorIds.map(async (connectorId) => {
                    const manifest = await ctx.resolveRegisteredConnectorManifest(connectorId);
                    return ctx.buildConnectorDiscoveryItem({
                      manifest,
                      person: personScopeFromBearer(tokenInfo),
                      reads,
                      source: ctx.buildSourceDescriptor({ id: connectorId, kind: "connector" }),
                      storageBinding: { connector_id: connectorId },
                    });
                  })
                );
              },
            };
          }
        } else {
          operationInput = {
            actor: {
              client_id: tokenInfo.client_id || null,
              grant_id: tokenInfo.grant_id || null,
              kind: "client",
              subject_id: tokenInfo.subject_id || null,
            },
          };
          // Eagerly resolve the grant so the rejected-query path has the
          // correct source descriptor even if connector-item assembly throws.
          const grantResolved = await ctx.resolveGrantManifest(tokenInfo, ctx.opts);
          // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
          const source = grantResolved.source;
          queryContext.sourceDescriptor = source;
          dependencies = {
            getSourceDescriptor: () => source,
            listConnectorItems: async () => {
              const item = await ctx.buildConnectorDiscoveryItem({
                grant: tokenInfo.grant,
                manifest: grantResolved.manifest,
                person: personScopeFromBearer(tokenInfo),
                reads,
                source,
                storageBinding: grantResolved.storageBinding,
              });
              return [item];
            },
          };
        }

        const result = await executeConnectorsList(
          operationInput as unknown as ConnectorsListInput,
          dependencies as unknown as ConnectorsListDependencies
        );

        await ctx.emitQueryReceived(queryContext, req);

        await emitDisclosureServed(ctx, {
          actorId,
          actorType,
          data: {
            connector_count: result.disclosureTotals.connector_count,
            query_shape: "connector_list",
            source: result.sourceDescriptor,
            stream_count: result.disclosureTotals.stream_count,
          },
          queryId,
          req,
          scenarioId,
          tokenInfo,
          traceId,
        });

        return res.json(result.envelope);
      } catch (err) {
        if (queryContext) {
          await ctx.emitQueryReceived(queryContext, req);
          return await ctx.rejectQuery(res, req, queryContext, err);
        }
        return ctx.handleError(res, err);
      }
    }
  );
}

// Read the `view` selector off the schema query. `qs.parse` may produce a
// string, an array (repeated params), or an object (bracketed params); only a
// plain string is meaningful here, and it is compared case-insensitively after
// trimming. Anything else is treated as "no view" so the full body is served.
function readSchemaView(query: Readonly<Record<string, unknown>>): string | null {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const raw = query?.view;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

// Explicit detail selector for agent-facing schema discovery. The legacy REST
// default remains full/current-compatible when this selector is omitted.
function readSchemaDetail(query: Readonly<Record<string, unknown>>): string | null {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const raw = query?.detail;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

// Read the optional `stream` scope off the schema query. Only a non-empty
// plain string narrows the document; any other shape leaves the document
// unscoped.
function readSchemaStreamScope(query: Readonly<Record<string, unknown>>): string | null {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const raw = query?.stream;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Read the optional canonical source scope off the schema query. This mirrors
// the public read selector used by records/search without accepting the
// deprecated alias on this discovery path.
function readSchemaConnectionScope(query: Readonly<Record<string, unknown>>): string | null {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const raw = query?.connection_id;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

interface SchemaGetPlan {
  dependencies: Record<string, unknown>;
  /** The early detail=full refusal, when the caller asked the plan to run that check (refused-selector path). */
  fullDetailError?: (Error & { code?: string; param?: string; retry_with?: string; available_connections?: unknown[] }) | null;
  operationInput: Record<string, unknown>;
}

// Owner branch: native single-connector binding when present, else fan out over
// every registered connector with a null source descriptor (the historical
// shape). Mutates `queryContext.sourceDescriptor` for the native case.
function buildOwnerSchemaGetPlan(
  ctx: MountRsReadContext,
  tokenInfo: TokenInfo,
  queryContext: QueryContext,
  connectionId: string | null
): SchemaGetPlan {
  const operationInput = {
    actor: { kind: "owner", subject_id: tokenInfo.subject_id || null },
  };
  const person = personScopeFromBearer(tokenInfo);
  const nativeManifest = ctx.resolveNativeManifest(ctx.opts);
  const nativeStorageBinding = ctx.resolveNativeStorageBinding(ctx.opts);
  if (nativeManifest && nativeStorageBinding) {
    const source = ctx.buildSourceDescriptor(nativeManifest.source_declaration?.source);
    queryContext.sourceDescriptor = source;
    return {
      dependencies: {
        getSourceDescriptor: () => source,
        listConnectorItems: async () => [
          await ctx.buildConnectorSchemaItem({
            connectionId,
            manifest: nativeManifest,
            person,
            source,
            storageBinding: nativeStorageBinding,
          }),
        ],
      },
      operationInput,
    };
  }
  // Multiple registered connectors: no single source descriptor, the disclosure
  // event has historically emitted `source: null` for this branch. Operation
  // propagates `null` through verbatim.
  return {
    dependencies: {
      getSourceDescriptor: () => null,
      listConnectorItems: async () => {
        const connectorIds = await ctx.listRegisteredConnectorIds();
        if (!connectionId) {
          return ctx.buildRegisteredOwnerSchemaItems({
            connectorIds,
            describeSource: ctx.buildSourceDescriptor,
            person,
            resolveManifest: ctx.resolveRegisteredConnectorManifest,
          });
        }
        return Promise.all(connectorIds.map(async (connectorId) => {
          const manifest = await ctx.resolveRegisteredConnectorManifest(connectorId);
          return ctx.buildConnectorSchemaItem({
            connectionId,
            manifest,
            person,
            source: ctx.buildSourceDescriptor({ id: connectorId, kind: "connector" }),
            storageBinding: { connector_id: connectorId },
          });
        }));
      },
    },
    operationInput,
  };
}

// Client branch: resolve the grant eagerly so the rejected-query path has the
// correct source descriptor even if connector-item assembly throws. Mutates
// `queryContext.sourceDescriptor`.
async function buildClientSchemaGetPlan(
  ctx: MountRsReadContext,
  tokenInfo: TokenInfo,
  queryContext: QueryContext,
  connectionId: string | null,
  earlyFullDetail?: { query: Record<string, unknown>; sentSelectorKeys: readonly string[] }
): Promise<SchemaGetPlan> {
  const operationInput = {
    actor: {
      client_id: tokenInfo.client_id || null,
      grant_id: tokenInfo.grant_id || null,
      kind: "client",
      subject_id: tokenInfo.subject_id || null,
    },
  };
  const grantResolved = await ctx.resolveGrantManifest(tokenInfo, ctx.opts);
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const source = grantResolved.source;
  queryContext.sourceDescriptor = source;
  const person = personScopeFromBearer(tokenInfo);
  // The refused-selector path runs its early detail=full check here, with this route's own person scope and
  // resolved grant, instead of making a second scope in the early helper.
  const fullDetailError = earlyFullDetail
    ? await buildEarlyFullDetailConstraintError(tokenInfo, earlyFullDetail.query, earlyFullDetail.sentSelectorKeys, person, grantResolved)
    : null;
  return {
    dependencies: {
      getSourceDescriptor: () => source,
      listConnectorItems: async () => [
        await ctx.buildConnectorSchemaItem({
          connectionId,
          grant: tokenInfo.grant,
          manifest: grantResolved.manifest,
          person,
          source,
          storageBinding: grantResolved.storageBinding,
        }),
      ],
    },
    ...(fullDetailError ? { fullDetailError } : {}),
    operationInput,
  };
}

function buildSchemaGetPlan(
  ctx: MountRsReadContext,
  tokenInfo: TokenInfo,
  queryContext: QueryContext,
  connectionId: string | null
): Promise<SchemaGetPlan> {
  return tokenInfo.pdpp_token_kind === "owner"
    ? Promise.resolve(buildOwnerSchemaGetPlan(ctx, tokenInfo, queryContext, connectionId))
    : buildClientSchemaGetPlan(ctx, tokenInfo, queryContext, connectionId);
}

// Derive the connector/stream counts that match the body actually served. When
// the compact view scopes to a stream (or omits connectors), the served counts
// differ from the operation's full-body counts; this recomputes them from the
// served body and falls back to the operation counts for a non-list shape.
function deriveServedSchemaCounts(
  responseBody: { connectors?: unknown },
  fallback: { connector_count: number; stream_count: number }
): { connector_count: number; stream_count: number } {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const connectors = responseBody?.connectors;
  if (!Array.isArray(connectors)) {
    return fallback;
  }
  const stream_count = connectors.reduce((sum: number, connector) => {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    const streams = (connector as { streams?: unknown })?.streams;
    return sum + (Array.isArray(streams) ? streams.length : 0);
  }, 0);
  return { connector_count: connectors.length, stream_count };
}

// Returns a structured error if `detail=full` constraints are violated, null otherwise.
function buildFullDetailConstraintError(
  explicitFullDetail: boolean,
  streamScope: string | null,
  connectionScope: string | null,
  schemaResponse: unknown,
  tokenInfo?: TokenInfo
): (Error & { code?: string; param?: string; retry_with?: string; available_connections?: unknown[] }) | null {
  if (!explicitFullDetail) {
    return null;
  }
  if (!streamScope) {
    const err = new Error(
      'schema detail "full" requires `stream`; call /v1/schema?view=compact for global discovery, then /v1/schema?stream=<name>&connection_id=<cin>&detail=full for exhaustive detail.'
    ) as Error & { code?: string; param?: string };
    err.code = "invalid_request";
    err.param = "detail";
    return err;
  }
  if (!connectionScope) {
    const sources = schemaSourceOptions(schemaResponse as Parameters<typeof schemaSourceOptions>[0], {
      stream: streamScope,
    });
    if (sources.length > 1) {
      return buildAmbiguousSchemaDetailError(
        streamScope,
        sources.length,
        tokenInfo ? projectAvailableConnectionsForCaller(tokenInfo, sources) : sources
      );
    }
  }
  return null;
}

// Request-shaping selectors read off the `/v1/schema` query string. Grouped so
// the route handler resolves them in one call and stays under the complexity bar.
interface SchemaRequestSelectors {
  compactView: boolean;
  connectionScope: string | null;
  explicitFullDetail: boolean;
  streamScope: string | null;
}

// Pure: the additive `query_shape: "schema"` telemetry body for the request.
// Only present selectors are attached, mirroring the prior inline spreads.
function buildSchemaQueryData(selectors: SchemaRequestSelectors): Record<string, unknown> {
  const { compactView, explicitFullDetail, streamScope, connectionScope } = selectors;
  return {
    query_shape: "schema",
    ...(compactView ? { requested_view: "compact" } : {}),
    ...(explicitFullDetail ? { requested_detail: "full" } : {}),
    ...(streamScope ? { requested_stream: streamScope } : {}),
    ...(connectionScope ? { requested_connection_id: connectionScope } : {}),
  };
}

// GET /v1/schema — one-shot capability/schema discovery for the bearer
export function mountRsSchema(app: AppLike, ctx: MountRsReadContext): void {
  app.get("/v1/schema", { contract: "getSchema" }, listSelectorPrelude(ctx), ctx.requireToken, ctx.requireCoreEndpointToken, settleListSelector(ctx), clientProjected(ctx, { project: projectClientSchema, queryData: (query) => buildSchemaQueryData({ compactView: readSchemaView(query) === "compact", connectionScope: null, explicitFullDetail: readSchemaView(query) !== "compact" && readSchemaDetail(query) === "full", streamScope: readSchemaStreamScope(query) }), validateSyntax: async (query, tokenInfo, _req, sentSelectorKeys) => { validateReadQueryKeys("schema", query); if (!earlyFullDetailCheckApplies(query, sentSelectorKeys)) return; if (!readSchemaStreamScope(query)) throw buildFullDetailConstraintError(true, null, null, null); const plan = await buildClientSchemaGetPlan(ctx, tokenInfo, { queryData: {}, sourceDescriptor: null }, null, { query, sentSelectorKeys }); if (plan.fullDetailError) throw plan.fullDetailError; } }, async (req: RouteRequest, res: RouteResponse) => {
    let queryContext: QueryContext | null = null;
    try {
      const { tokenInfo } = req;
      const queryId = ctx.ensureRequestId(res);
      const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
      ctx.setReferenceTraceId(res, traceId);

      // `view=compact` selects the additive, token-efficient schema projection;
      // any other (or omitted) `view` preserves the current full body. `stream`
      // narrows the document to one stream for the cheap `schema(stream)`
      // discovery middle step. `connection_id` narrows common stream names to
      // one configured source. These are read-only request shaping selectors:
      // they never change visibility, only the rendered detail level / scope.
      const compactView = readSchemaView(req.query) === "compact";
      const explicitFullDetail = !compactView && readSchemaDetail(req.query) === "full";
      const streamScope = readSchemaStreamScope(req.query);
      const connectionScope = readSchemaConnectionScope(req.query);
      const selectors: SchemaRequestSelectors = { compactView, connectionScope, explicitFullDetail, streamScope };

      queryContext = {
        actorId,
        actorType,
        queryData: buildSchemaQueryData(selectors),
        queryId,
        scenarioId,
        sourceDescriptor:
          tokenInfo.pdpp_token_kind === "owner"
            ? ctx.buildOwnerQuerySourceDescriptor(req, ctx.opts)
            : ctx.buildClientSourceDescriptor(tokenInfo),
        tokenInfo,
        traceId,
      };

      validateReadQueryKeys("schema", req.query);

      // Build the actor input + connector-item dependencies for this bearer.
      // Mutates `queryContext.sourceDescriptor` to the resolved source (mirrors
      // the inline behavior the route previously had and the `resolveReadScope`
      // convention used by the records routes).
      const { operationInput, dependencies } = await buildSchemaGetPlan(ctx, tokenInfo, queryContext, connectionScope);

      const result = await executeSchemaGet(
        operationInput as unknown as SchemaGetInput,
        dependencies as unknown as SchemaGetDependencies
      );

      const fullDetailErr = buildFullDetailConstraintError(
        explicitFullDetail,
        streamScope,
        connectionScope,
        result.response,
        tokenInfo
      );
      if (fullDetailErr) {
        await ctx.emitQueryReceived(queryContext, req);
        return await ctx.rejectQuery(res, req, queryContext, fullDetailErr);
      }

      // Apply the compact projection (and optional stream scope) as a pure,
      // post-operation transform. The operation owns visibility/grant scope and
      // emits the full body; the route only down-projects the rendered detail.
      const responseBody = compactView
        ? projectSchemaCompactView(result.response, { connectionId: connectionScope, stream: streamScope })
        : projectSchemaStreamScope(result.response, { connectionId: connectionScope, stream: streamScope });
      const servedCounts = deriveServedSchemaCounts(responseBody, result.counts);

      await ctx.emitQueryReceived(queryContext, req);

      await emitDisclosureServed(ctx, {
        actorId,
        actorType,
        data: {
          connector_count: servedCounts.connector_count,
          query_shape: "schema",
          source: result.sourceDescriptor,
          stream_count: servedCounts.stream_count,
          ...(compactView ? { requested_view: "compact" } : {}),
          ...(streamScope ? { requested_stream: streamScope } : {}),
          ...(connectionScope ? { requested_connection_id: connectionScope } : {}),
        },
        queryId,
        req,
        scenarioId,
        tokenInfo,
        traceId,
      });

      return res.json(ctx.finalizeCanonicalEnvelope(responseBody, req));
    } catch (err) {
      if (queryContext) {
        await ctx.emitQueryReceived(queryContext, req);
        return await ctx.rejectQuery(res, req, queryContext, err);
      }
      return ctx.handleError(res, err);
    }
  }));
}

// The owner/client branch of `/v1/streams` builds the operation input and
// dependencies; extracted to module-level helpers so the route handler stays
// under the cognitive-complexity bar.
interface StreamsListPlan {
  dependencies: Record<string, unknown>;
  operationInput: Record<string, unknown>;
  /** The `freshness` array of one listed stream, or null when the token's scope names no instance for it. */
  freshnessEntries: (summary: Record<string, unknown>) => Promise<RsFreshnessEntry[] | null>;
}

/**
 * Owner scope: every instance the owner reads the stream from, the same source the detail route uses. Neither the
 * request's selector nor the rows the page holds narrow it (Core "Freshness metadata": one entry for each
 * instance the query context authorizes, whatever the page contains).
 */
function ownerFreshnessReader(
  person: PersonScope,
  defaultConnectorId: string | null
): StreamsListPlan["freshnessEntries"] {
  const runs = sharedRunPages();
  return async (summary) => {
    const connectorId = typeof summary.connector_id === "string" ? summary.connector_id : defaultConnectorId;
    if (!connectorId || typeof summary.name !== "string") {
      return null;
    }
    const instanceIds = await listOwnerStreamInstanceIds({
      person,
      storageBinding: { connector_id: connectorId },
      streamName: summary.name,
    });
    return instanceIds.length === 0
      ? null
      : readRsFreshness({ audience: "owner", connectorId, instanceIds, person, runs, stream: { name: summary.name } });
  };
}

function hasExplicitOwnerConnectorScope(query: Readonly<Record<string, unknown>>): boolean {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  return Object.hasOwn(query || {}, "connector_id");
}

function buildOwnerReadGrantForManifest(manifest: ManifestLike): GrantLike {
  return {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    streams: (manifest?.streams || [])
      .map((stream) => (typeof stream?.name === "string" && stream.name ? { name: stream.name } : null))
      .filter(Boolean) as GrantStreamLike[],
  };
}

/** The person of an owner's request, from the token that was checked. The only place here that makes this scope. */
export function ownerTokenScope(req: Pick<RouteRequest, "tokenInfo">): PersonScope {
  return personScopeFromOwnerToken(req);
}

function buildPolyfillOwnerScope(ctx: MountRsReadContext, req: RouteRequest, connectorId: string): OwnerScopeLike {
  const connectorKey = ctx.canonicalConnectorKey(connectorId) ?? connectorId;
  return {
    owner_subject_id: ctx.getOwnerTokenSubjectId(req),
    public_scope: "polyfill",
    source: { id: connectorKey, kind: "connector" },
    storage_binding: { connector_id: connectorKey },
  };
}

async function listOwnerStreamsForConnector(
  ctx: MountRsReadContext,
  req: RouteRequest,
  connectorId: string
): Promise<Record<string, unknown>[]> {
  const requestParams = (req.query as Record<string, unknown>) || {};
  const person = ownerTokenScope(req);
  const ownerScope = buildPolyfillOwnerScope(ctx, req, connectorId);
  const ownerResolved = await ctx.resolveOwnerManifestFromScope(ownerScope, ctx.opts);
  const source = ctx.buildSourceDescriptor(ownerScope.source);
  const grant = buildOwnerReadGrantForManifest(ownerResolved.manifest);
  const firstStream = Array.isArray(grant.streams) ? grant.streams[0]?.name : null;
  const { bindings, warnings: resolverWarnings } = await ctx.resolveReadRequestBindings({
    grant,
    ownerRead: true,
    person,
    requestParams,
    storageBinding: ownerResolved.storageBinding,
    streamName: firstStream ?? null,
  });
  req._pdpp_resolver_warnings = [...(req._pdpp_resolver_warnings || []), ...(resolverWarnings || [])];
  const summaries = await ctx.listStreamsAcrossBindings(bindings, grant, ownerResolved.manifest, {
    resolveBindingsForStream: async (streamGrant: GrantStreamLike) => {
      const { bindings: streamBindings } = await ctx.resolveReadRequestBindings({
        grant,
        ownerRead: true,
        person,
        requestParams,
        storageBinding: ownerResolved.storageBinding,
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        streamName: streamGrant?.name || null,
      });
      return streamBindings;
    },
  });
  return summaries.map((summary) => ({
    ...summary,
    connector_id: connectorId,
    source,
  }));
}

async function listExplicitPolyfillOwnerStreams(
  ctx: MountRsReadContext,
  req: RouteRequest,
  ownerResolved: ResolvedManifest
): Promise<Record<string, unknown>[]> {
  const requestParams = (req.query as Record<string, unknown>) || {};
  const person = ownerTokenScope(req);
  const grant = buildOwnerReadGrantForManifest(ownerResolved.manifest);
  const firstStream = Array.isArray(grant.streams) ? grant.streams[0]?.name : null;
  const { bindings, warnings: resolverWarnings } = await ctx.resolveReadRequestBindings({
    grant,
    ownerRead: true,
    person,
    requestParams,
    storageBinding: ownerResolved.storageBinding,
    streamName: firstStream ?? null,
  });
  req._pdpp_resolver_warnings = [...(req._pdpp_resolver_warnings || []), ...(resolverWarnings || [])];
  return await ctx.listStreamsAcrossBindings(bindings, grant, ownerResolved.manifest, {
    resolveBindingsForStream: async (streamGrant: GrantStreamLike) => {
      const { bindings: streamBindings } = await ctx.resolveReadRequestBindings({
        grant,
        ownerRead: true,
        person,
        requestParams,
        storageBinding: ownerResolved.storageBinding,
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        streamName: streamGrant?.name || null,
      });
      return streamBindings;
    },
  });
}

async function listOwnerStreamsAcrossRegisteredConnectors(
  ctx: MountRsReadContext,
  req: RouteRequest
): Promise<Record<string, unknown>[]> {
  const connectorIds = await ctx.listRegisteredConnectorIds();
  const requestedConnectionId = resolveRequestConnectionId(req.query);
  const skippedConnectionErrors: Error[] = [];
  const streamsByConnector = await Promise.all(
    connectorIds.map(async (connectorId) => {
      try {
        return await listOwnerStreamsForConnector(ctx, req, connectorId);
      } catch (err) {
        if (err instanceof Error && (err as Error & { code?: string }).code === "connection_not_found") {
          skippedConnectionErrors.push(err);
          return [];
        }
        throw err;
      }
    })
  );
  if (
    requestedConnectionId &&
    skippedConnectionErrors.length > 0 &&
    skippedConnectionErrors.length === connectorIds.length
  ) {
    throw skippedConnectionErrors[0];
  }
  return streamsByConnector.flat();
}

async function buildStreamsListOwnerPlan(
  ctx: MountRsReadContext,
  req: RouteRequest,
  queryContext: QueryContext,
  tokenInfo: TokenInfo
): Promise<StreamsListPlan> {
  const nativeManifest = ctx.resolveNativeManifest(ctx.opts);
  const nativeStorageBinding = ctx.resolveNativeStorageBinding(ctx.opts);
  const person = personScopeFromBearer(tokenInfo);
  if (!((nativeManifest && nativeStorageBinding) || hasExplicitOwnerConnectorScope(req.query))) {
    queryContext.sourceDescriptor = null;
    return {
      dependencies: {
        getSourceDescriptor: () => null,
        listSummaries: async () => listOwnerStreamsAcrossRegisteredConnectors(ctx, req),
      },
      operationInput: {
        actor: { kind: "owner", subject_id: tokenInfo.subject_id || null },
        connection_id: resolveRequestConnectionId(req.query),
      },
      freshnessEntries: ownerFreshnessReader(person, null),
    };
  }

  const ownerScope = await ctx.resolveOwnerReadScope(req, ctx.opts);
  // Set source before manifest resolution so malformed connector failures
  // remain attributable in query.received/query.rejected.
  queryContext.sourceDescriptor = ctx.buildSourceDescriptor(ownerScope.source);
  const ownerResolved = await ctx.resolveOwnerManifest(req, ctx.opts);
  return {
    dependencies: {
      getSourceDescriptor: () => queryContext.sourceDescriptor,
      listSummaries: () => listExplicitPolyfillOwnerStreams(ctx, req, ownerResolved),
    },
    operationInput: {
      actor: { kind: "owner", subject_id: tokenInfo.subject_id || null },
      connection_id: resolveRequestConnectionId(req.query),
    },
    freshnessEntries: ownerFreshnessReader(
      person,
      (ownerResolved.storageBinding as { connector_id?: string | null }).connector_id ?? null
    ),
  };
}

async function buildStreamsListClientPlan(
  ctx: MountRsReadContext,
  req: RouteRequest,
  queryContext: QueryContext,
  tokenInfo: TokenInfo
): Promise<StreamsListPlan> {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const grant = tokenInfo.grant;
  const grantResolved = await ctx.resolveGrantManifest(tokenInfo, ctx.opts);
  const streamCountLimit = Array.isArray(grant?.streams) ? grant.streams.length : null;
  queryContext.sourceDescriptor = grantResolved.source;
  queryContext.queryData.stream_count_limit = streamCountLimit;
  const person = personScopeFromBearer(tokenInfo);
  const runs = sharedRunPages();
  const requestParams = (req.query as Record<string, unknown>) || {};
  return {
    dependencies: {
      getSourceDescriptor: () => queryContext.sourceDescriptor,
      listSummaries: async () => {
        // The grant's closed instance_ids are the fan-in upper bound. A
        // request-time connection_id may only narrow that set. Resolve each
        // stream independently because its authorized instance set may differ.
        const { bindings, warnings: resolverWarnings } = await ctx.resolveReadRequestBindings({
          grant: grant ?? null,
          ownerRead: tokenInfo.pdpp_token_kind === "owner",
          person,
          requestParams,
          storageBinding: grantResolved.storageBinding,
          streamName: null,
        });
        // Stash resolver warnings on the request scope so the route body can
        // thread them into `meta.warnings` (P3 fix).
        req._pdpp_resolver_warnings = resolverWarnings;
        return await ctx.listStreamsAcrossBindings(bindings, grant ?? null, grantResolved.manifest, {
          resolveBindingsForStream: (streamGrant: GrantStreamLike) =>
            resolveClientStreamListBindingsOrEmpty(() =>
              ctx.resolveReadRequestBindings({
                grant: grant ?? null,
                ownerRead: tokenInfo.pdpp_token_kind === "owner",
                person,
                requestParams,
                storageBinding: grantResolved.storageBinding,
                // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
                streamName: streamGrant?.name || null,
              })
            ),
        });
      },
    },
    operationInput: {
      actor: {
        client_id: tokenInfo.client_id || null,
        grant_id: tokenInfo.grant_id || null,
        kind: "client",
        stream_count_limit: streamCountLimit,
        subject_id: tokenInfo.subject_id || null,
      },
      connection_id: resolveRequestConnectionId(req.query),
    },
    // Every instance the grant lists for the stream, whatever the request's selector or the page holds (Core
    // "Freshness metadata"). Stored ids here; the client projection turns them into the app's handles.
    freshnessEntries: (summary) => {
      const streamGrant = grant?.streams?.find((entry) => entry.name === summary.name);
      const instanceIds = Array.isArray(streamGrant?.instance_ids) ? (streamGrant.instance_ids as string[]) : [];
      return instanceIds.length === 0
        ? Promise.resolve(null)
        : readRsFreshness({
            audience: "client",
            connectorId: (grantResolved.storageBinding as { connector_id?: string | null }).connector_id ?? null,
            instanceIds,
            person,
            runs,
            stream: grantReadScope(String(summary.name), streamGrant),
          });
    },
  };
}

export async function resolveClientStreamListBindingsOrEmpty(
  resolve: () => Promise<{ bindings: ReadRequestBinding[] }>
): Promise<ReadRequestBinding[]> {
  try {
    return (await resolve()).bindings;
  } catch (error) {
    if (error instanceof Error && (error as Error & { code?: string }).code === "connection_not_found") {
      return [];
    }
    throw error;
  }
}

// GET /v1/streams — list streams (client or owner)
export function mountRsStreamsList(app: AppLike, ctx: MountRsReadContext): void {
  app.get(
    "/v1/streams",
    { contract: "listStreams" },
    ctx.negotiateCoreVersion,
    listSelectorPrelude(ctx),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    ctx.rejectUnsupportedCoreVersion,
    settleListSelector(ctx),
    async (incoming: RouteRequest, res: RouteResponse) => {
      let queryContext: QueryContext | null = null;
      let req = incoming;
      let scope: ClientReadScope | null = null;
      let scopeInvalid: unknown = null;
      let unselectedQuery: Record<string, unknown> | null = null;
      try {
        if (incoming.tokenInfo.pdpp_token_kind === "client") {
          try {
            scope = clientReadScope(incoming.tokenInfo as never);
            req = withClientSelector(incoming, res, scope.all);
          } catch (invalid) {
            scopeInvalid = invalid;
            unselectedQuery = sentQueryWithoutSelector(incoming, res);
            req = withoutSentSelector(incoming, res);
          }
        }
        const { tokenInfo } = req;
        const queryId = ctx.ensureRequestId(res);
        const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
        ctx.setReferenceTraceId(res, traceId);

        queryContext = {
          actorId,
          actorType,
          queryData: { query_shape: "stream_list" },
          queryId,
          scenarioId,
          sourceDescriptor:
            tokenInfo.pdpp_token_kind === "owner"
              ? ctx.buildOwnerQuerySourceDescriptor(req, ctx.opts)
              : ctx.buildClientSourceDescriptor(tokenInfo),
          tokenInfo,
          traceId,
        };

        validateReadQueryKeys("streams", req.query);
        // A selector the app cannot use is refused once the request's own syntax has passed, before anything is read.
        if (unselectedQuery) throw scopeInvalid;

        const plan =
          tokenInfo.pdpp_token_kind === "owner"
            ? await buildStreamsListOwnerPlan(ctx, req, queryContext, tokenInfo)
            : await buildStreamsListClientPlan(ctx, req, queryContext, tokenInfo);
        const { operationInput, dependencies, freshnessEntries } = plan;

        const result = await executeStreamsList(
          operationInput as unknown as StreamsListInput,
          dependencies as unknown as StreamsListDependencies
        );

        await ctx.emitQueryReceived(queryContext, req);

        await emitDisclosureServed(ctx, {
          actorId,
          actorType,
          data: {
            query_shape: "stream_list",
            source: result.sourceDescriptor,
            stream_count: result.streams.length,
          },
          queryId,
          req,
          scenarioId,
          tokenInfo,
          traceId,
        });

        const streamsListBody: Record<string, unknown> = {
          data: await Promise.all(
            (result.streams as unknown as Record<string, unknown>[]).map(async (summary) => {
              const freshness = await freshnessEntries(summary);
              return freshness
                ? { ...summary, freshness: tokenInfo.pdpp_token_kind === "owner"
                    ? projectOwnerFreshnessHandles(freshness, ownerConnectionReadHandles(tokenInfo))
                    : freshness }
                : summary;
            })
          ),
          has_more: false,
          object: "list",
        };
        mergeResolverWarningsIntoBody(streamsListBody, req._pdpp_resolver_warnings);
        if (scopeInvalid) {
          throw scopeInvalid;
        }
        const streamsEnvelope = ctx.finalizeCanonicalEnvelope(streamsListBody, req) as Record<string, unknown>;
        return res.json(
          scope
            ? projectClientPlainEnvelope(streamsEnvelope, scope, (row) => projectClientStreamSummary(row, scope as ClientReadScope))
            : streamsEnvelope
        );
      } catch (rawErr) {
        const err = scope || scopeInvalid ? safeClientListError(rawErr, storedIdsOf(incoming.tokenInfo as never), clientHandleMap(incoming.tokenInfo)) : rawErr;
        if (queryContext) {
          await ctx.emitQueryReceived(queryContext, req);
          return await ctx.rejectQuery(res, req, queryContext, err);
        }
        return ctx.handleError(res, err);
      }
    }
  );
}

// GET /v1/streams/:stream — stream metadata
export function mountRsStreamDetail(app: AppLike, ctx: MountRsReadContext): void {
  app.get(
    "/v1/streams/:stream",
    { contract: "getStreamMetadata" },
    ctx.negotiateCoreVersion,
    listSelectorPrelude(ctx),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    ctx.rejectUnsupportedCoreVersion,
    settleListSelector(ctx),
    clientProjected(ctx, { project: projectClientStreamMetadata, queryData: () => ({ query_shape: "stream_metadata" }), stream: true, streamId: (req) => req.params.stream as string, validateSyntax: (query) => validateReadQueryKeys("stream", query) }, async (req: RouteRequest, res: RouteResponse) => {
      let queryContext: QueryContext | null = null;
      try {
        const { tokenInfo } = req;
        const queryId = ctx.ensureRequestId(res);
        const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
        ctx.setReferenceTraceId(res, traceId);

        let manifest: ManifestLike;
        let storageBinding: StorageBindingLike;
        let sourceDescriptor: SourceDescriptorLike | null =
          tokenInfo.pdpp_token_kind === "owner"
            ? ctx.buildOwnerQuerySourceDescriptor(req, ctx.opts)
            : ctx.buildClientSourceDescriptor(tokenInfo);

        queryContext = {
          actorId,
          actorType,
          queryData: { query_shape: "stream_metadata" },
          queryId,
          scenarioId,
          sourceDescriptor,
          streamId: req.params.stream,
          tokenInfo,
          traceId,
        };

        validateReadQueryKeys("stream", req.query);

        ({ storageBinding, manifest, sourceDescriptor } = await resolveReadScope(ctx, req, tokenInfo, queryContext));

        await ctx.emitQueryReceived(queryContext, req);

        const operationInput = {
          actor: buildReadActor(tokenInfo),
          streamName: req.params.stream,
        };

        const dependencies = {
          buildStreamMetadata: async (name: string) => {
            const manifestStream = manifest.streams?.find((s) => s.name === name);
            const streamGrant =
              tokenInfo.pdpp_token_kind === "client" ? tokenInfo.grant?.streams?.find((s) => s.name === name) : null;
            const person = personScopeFromBearer(tokenInfo);
            if (streamGrant?.instance_ids?.length) {
              // The reply names the stream's instances: one whose connection was deleted refuses it, as a record read does.
              await ctx.resolveReadRequestBindings({
                grant: tokenInfo.grant ?? null,
                ownerRead: false,
                person,
                requestParams: req.query as Record<string, unknown>,
                storageBinding,
                streamName: name,
              });
            }
            const moneyFields = streamGrant
              ? (await readGrantedMoneyFields(tokenInfo.grant, name)).get(name)
              : undefined;
            const rawFreshness = consoleAsks(req, SKIP_FRESHNESS_HEADER)
              ? null
              : await ctx.getVisibleStreamFreshness({ storageBinding, stream: name, tokenInfo });
            const freshness = tokenInfo.pdpp_token_kind === "owner"
              ? projectOwnerFreshnessHandles(rawFreshness, ownerConnectionReadHandles(tokenInfo))
              : rawFreshness;
            return ctx.buildStreamMetadataEntry({
              // Null, so no member, when no instance is in scope or the console asked for none.
              freshness,
              grantStreams: tokenInfo.grant?.streams || [],
              // An app's answer here names no search fields (projectClientStreamMetadata); GET /v1/schema does.
              manifestStream:
                manifestStream && tokenInfo.pdpp_token_kind === "owner"
                  ? await withOwnerSemanticFields(manifestStream, { person, storageBinding })
                  : manifestStream,
              manifestStreamNames: new Set(
                (manifest.streams || [])
                  .map((s: ManifestStreamLike) => s.name)
                  // biome-ignore lint/suspicious/noShadow: The local name follows the external payload vocabulary at this boundary.
                  .filter((name): name is string => typeof name === "string")
              ),
              moneyFields,
              streamGrant,
            });
          },
          getSourceDescriptor: () => sourceDescriptor,
          hasManifestStream: async (name: string) =>
            // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
            Array.isArray(manifest?.streams) && manifest.streams.some((s) => s.name === name),
          isStreamInGrant: (name: string) =>
            Array.isArray(tokenInfo.grant?.streams) && tokenInfo.grant.streams.some((s) => s.name === name),
        };

        let result: Awaited<ReturnType<typeof executeStreamDetail>>;
        try {
          result = await executeStreamDetail(
            operationInput as unknown as StreamDetailInput,
            dependencies as unknown as StreamDetailDependencies
          );
        } catch (err) {
          if (err instanceof StreamDetailVisibilityError) {
            const visibilityErr = new Error(err.message) as Error & { code?: string };
            visibilityErr.code = err.code;
            return await ctx.rejectQuery(res, req, queryContext, visibilityErr);
          }
          throw err;
        }

        const metadataBody = result.metadata as unknown as {
          views: unknown[];
          relationships: unknown[];
        } & Record<string, unknown>;

        await emitDisclosureServed(ctx, {
          actorId,
          actorType,
          data: {
            query_shape: "stream_metadata",
            relationship_count: metadataBody.relationships.length,
            source: result.sourceDescriptor,
            view_count: metadataBody.views.length,
          },
          queryId,
          req,
          scenarioId,
          // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
          streamId: req.params.stream ?? null,
          tokenInfo,
          traceId,
        });

        return res.json(ctx.finalizeCanonicalEnvelope(metadataBody, req));
      } catch (err) {
        if (queryContext) {
          await ctx.emitQueryReceived(queryContext, req);
          return await ctx.rejectQuery(res, req, queryContext, err);
        }
        return ctx.handleError(res, err);
      }
    })
  );
}

// GET /v1/streams/:stream/aggregate
// Aggregate dependency object, extracted so the route handler stays under the
// cognitive-complexity bar. Accessors are passed as thunks because the route
// resolves `manifest` / `storageBinding` / `sourceDescriptor` / `grant` across
// the owner/client branch after this object would otherwise be built.
function buildStreamAggregateDeps(
  ctx: MountRsReadContext,
  tokenInfo: TokenInfo,
  refs: {
    streamName: string;
    manifest: ManifestLike;
    storageBinding: StorageBindingLike;
    sourceDescriptor: SourceDescriptorLike | null;
    grant: GrantLike | null;
  }
): Record<string, unknown> {
  const { streamName, manifest, storageBinding, sourceDescriptor, grant } = refs;
  return {
    aggregate: async (params: Record<string, unknown>) => {
      const { bindings, warnings: resolverWarnings } = await ctx.resolveReadRequestBindings({
        grant,
        ownerRead: tokenInfo.pdpp_token_kind === "owner",
        person: personScopeFromBearer(tokenInfo),
        requestParams: params,
        storageBinding,
        streamName,
      });
      // P3: thread resolver-level warnings (deprecated alias) into the
      // multi-binding aggregate envelope. The helper folds them into
      // `meta.warnings[]` whether the dispatch hits the single-binding fast
      // path or the multi-binding fan-in path.
      return await ctx.aggregateRecordsAcrossBindings(bindings, streamName, grant, params, manifest, {
        extraWarnings: resolverWarnings || [],
      });
    },
    getSourceDescriptor: () => sourceDescriptor,
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    hasManifestStream: (candidate: string) => Boolean(manifest?.streams?.find((stream) => stream.name === candidate)),
    validateRequest: (params: Record<string, unknown>) => {
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      const mStream = manifest?.streams?.find((stream) => stream.name === streamName);
      // A frozen grant is checked against itself, never the current declaration.
      ctx.validateRequestedQueryFieldParams(
        params,
        frozenFilterStream(tokenInfo, streamName) ? undefined : mStream,
        callerReadableFields(tokenInfo, mStream)
      );
    },
  };
}

export function mountRsStreamAggregate(app: AppLike, ctx: MountRsReadContext): void {
  app.get(
    "/v1/streams/:stream/aggregate",
    { contract: "aggregateStream" },
    listSelectorPrelude(ctx),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    settleListSelector(ctx),
    clientProjected(ctx, { project: (body, scope) => projectClientPlainEnvelope(body, scope), queryData: (query) => buildAggregateQueryEventData(query), stream: true, streamId: (req) => req.params.stream as string, validateSyntax: (query, tokenInfo, req) => { validateReadQueryKeys("aggregate", query); validateClientListFilters(tokenInfo, req.params.stream as string, { ...query }); } }, async (req: RouteRequest, res: RouteResponse) => {
      let queryContext: QueryContext | null = null;
      try {
        const { tokenInfo } = req;
        const queryId = ctx.ensureRequestId(res);
        const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
        ctx.setReferenceTraceId(res, traceId);

        const isOwner = tokenInfo.pdpp_token_kind === "owner";
        // The `:stream` segment is always present for this route; capture it as
        // a non-optional string so the downstream operation/binding calls keep
        // their `string` contracts under `noUncheckedIndexedAccess`.
        const streamName = req.params.stream as string;
        const requestParams = { ...req.query } as Record<string, unknown>;
        // Pre-emit query data block matches the operation's shape so the
        // rejected-query path emits the same fields whether the failure happens
        // before or after the operation runs.
        const queryEventData = buildAggregateQueryEventData(requestParams);
        queryContext = {
          actorId,
          actorType,
          queryData: { ...queryEventData },
          queryId,
          scenarioId,
          sourceDescriptor: isOwner
            ? ctx.buildOwnerQuerySourceDescriptor(req, ctx.opts)
            : ctx.buildClientSourceDescriptor(tokenInfo),
          streamId: streamName,
          tokenInfo,
          traceId,
        };

        validateReadQueryKeys("aggregate", req.query);

        validateClientListFilters(tokenInfo, req.params.stream as string, requestParams);

        const scope = await resolveReadScope(ctx, req, tokenInfo, queryContext);
        const { storageBinding, manifest } = scope;
        // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
        const sourceDescriptor = scope.sourceDescriptor;
        // Owner aggregate runs against a synthetic single-stream read grant;
        // client aggregate uses the bearer's grant.
        const grant: GrantLike | null = isOwner ? ctx.buildOwnerReadGrant(streamName) : (tokenInfo.grant ?? null);

        const operationInput = {
          actor: buildReadActor(tokenInfo),
          requestParams,
          streamName,
        };

        await ctx.emitQueryReceived(queryContext, req);

        const dependencies = buildStreamAggregateDeps(ctx, tokenInfo, {
          grant,
          manifest,
          sourceDescriptor,
          storageBinding,
          streamName,
        });

        const outcome = await runWithVisibilityRejection(
          () =>
            executeStreamsAggregate(
              operationInput as unknown as StreamsAggregateInput,
              dependencies as unknown as StreamsAggregateDependencies
            ),
          StreamsAggregateVisibilityError,
          (mapped) => ctx.rejectQuery(res, req, queryContext as QueryContext, mapped)
        );
        if (outcome.rejected) {
          return;
        }
        // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
        const result = outcome.result;

        await emitDisclosureServed(ctx, {
          actorId,
          actorType,
          data: {
            field: result.disclosureTotals.field,
            filtered_record_count: result.disclosureTotals.filtered_record_count,
            group_by: result.disclosureTotals.group_by,
            group_count: result.disclosureTotals.group_count,
            metric: result.disclosureTotals.metric,
            query_shape: "stream_aggregate",
            source: result.sourceDescriptor,
          },
          queryId,
          req,
          scenarioId,
          streamId: streamName,
          tokenInfo,
          traceId,
        });

        return res.json(ctx.finalizeCanonicalEnvelope(result.result, req));
      } catch (err) {
        if (queryContext) {
          await ctx.emitQueryReceived(queryContext, req);
          return await ctx.rejectQuery(res, req, queryContext, err);
        }
        return ctx.handleError(res, err);
      }
    })
  );
}

// GET /v1/streams/:stream/records
// Records-list dependency object, extracted so the route handler stays under
// the cognitive-complexity bar. Behaviour-identical to the previous inline
// object; manifest / storage-binding / source-descriptor are read through
// thunks because the route resolves them across the owner/client branch.
function buildRecordsListDeps(
  ctx: MountRsReadContext,
  tokenInfo: TokenInfo,
  fieldWarnings: unknown[],
  refs: {
    manifest: ManifestLike;
    storageBinding: StorageBindingLike;
    sourceDescriptor: SourceDescriptorLike | null;
    rawView: unknown;
    version: unknown;
    recordKeys: readonly string[] | null;
  }
): Record<string, unknown> {
  const { manifest, storageBinding, sourceDescriptor, recordKeys } = refs;
  return {
    decorateRecord: (record: unknown) => ctx.decorateRecordBlobRefs(record),
    getGrant: () => tokenInfo.grant || { streams: [] },
    getManifest: () => manifest,
    getSourceDescriptor: () => sourceDescriptor,
    queryRecords: async (stream: string, grant: GrantLike | null, params: Record<string, unknown>, m: ManifestLike) => {
      const person = personScopeFromBearer(tokenInfo);
      const { bindings, warnings: resolverWarnings } = await ctx.resolveReadRequestBindings({
        grant,
        ownerRead: tokenInfo.pdpp_token_kind === "owner",
        person,
        requestParams: params,
        storageBinding,
        streamName: stream,
      });
      const declaredStream = m.streams?.find((entry) => entry.name === stream);
      const context = recordListCursorContext(tokenInfo, grant, stream, params, bindings,
        declaredStream, sourceDescriptor, refs.rawView, refs.version);
      // The console names one connection and a bounded set of exact keys. Reuse the owner list's existing
      // resource constraint in both storage engines. There is no continuation for this read.
      const scopedGrant = recordKeys && grant ? {
        ...grant,
        streams: grant.streams?.map(entry => entry.name === stream ? { ...entry, resources: recordKeys } : entry) ?? [],
      } : grant;
      const listParams = recordKeys ? { ...params, count: "none", limit: String(recordKeys.length) } : params;
      return readBoundRecordsPage(context, listParams, ctx.clientEventTokenKey, (internal) => ctx.queryRecordsAcrossBindings(bindings, stream, scopedGrant, internal, m, {
        connectionHandles:
          tokenInfo.pdpp_token_kind === "owner"
            ? ownerConnectionReadHandles(tokenInfo)
            : clientListReadMap(tokenInfo, stream).byInternalId,
        cursorAuthority: context.authority,
        extraWarnings: resolverWarnings || [],
        storedSortIsCurrent: async (client, connectionId, name, field) =>
          (await connectionsWithOneSortField(person, [connectionId], name, { client, field })).has(connectionId),
      }));
    },
    validateRequestFields: (params: Record<string, unknown>, manifestStream: ManifestStreamLike | undefined) => {
      const warnings = ctx.validateRequestedQueryFieldParams(
        params,
        manifestStream,
        callerReadableFields(tokenInfo, manifestStream),
        grantedFieldRule(tokenInfo, manifestStream?.name)
      );
      if (Array.isArray(warnings)) {
        fieldWarnings.push(...warnings);
      }
    },
  };
}

/** Serve each `resource_ref` of a reply's records resolved or redacted, by what this caller could read as a record. */
async function serveReferences(
  ctx: MountRsReadContext,
  tokenInfo: TokenInfo,
  scope: { readonly manifest: ManifestLike; readonly storageBinding: StorageBindingLike },
  records: readonly unknown[],
  selectedInstanceId: string | null = null
): Promise<void> {
  const bindingsOf = new Map<string, Promise<ReadRequestBindingsResult>>();
  await serveRecordReferences(records, {
    manifest: scope.manifest,
    readRecord: async (grant, stream, storedInstanceId, recordId) => {
      const known = bindingsOf.get(`${stream}\u0000${storedInstanceId}`);
      const resolving = known ?? ctx.resolveReadRequestBindings({
        grant: grant as GrantLike,
        ownerRead: tokenInfo.pdpp_token_kind === "owner",
        person: personScopeFromBearer(tokenInfo),
        requestParams: { connection_id: storedInstanceId },
        storageBinding: scope.storageBinding,
        streamName: stream,
      });
      bindingsOf.set(`${stream}\u0000${storedInstanceId}`, resolving);
      const { bindings } = await resolving;
      return await ctx.getRecordAcrossBindings(bindings, stream, recordId, grant as GrantLike, scope.manifest, {}, { extraWarnings: [] });
    },
    tokenInfo: tokenInfo as never,
  }, selectedInstanceId);
}

/** Whether the console, and no other caller, sent `header`. These headers are not part of the public API. */
function consoleAsks(req: RouteRequest, header: string): boolean {
  return consoleHeader(req, header) === "1";
}

/** What the console sent in `header`, or null when it sent none or when another caller did. */
function consoleHeader(req: RouteRequest, header: string): string | null {
  const value = req.headers[header];
  return req.tokenInfo.pdpp_token_kind === "owner" && req.tokenInfo.client_id === CONSOLE_OWNER_CLIENT_ID &&
    typeof value === "string" ? value : null;
}

/** An optional console read can name a small set of stored keys from exactly one connection. */
function consoleRecordKeys(req: RouteRequest): readonly string[] | null {
  const header = consoleHeader(req, "x-dc-record-list-keys");
  if (header === null) return null;
  const { connection_id, changes_since, cursor, expand, expand_limit, window } = req.query;
  if (header.length <= 4096 && typeof connection_id === "string" && connection_id.trim() &&
    changes_since === undefined && cursor === undefined && expand === undefined && expand_limit === undefined && window === undefined) {
    try {
      const keys: unknown = JSON.parse(decodeURIComponent(header));
      if (Array.isArray(keys) && keys.length > 0 && keys.length <= 40 &&
        keys.every((key): key is string => typeof key === "string" && key.trim().length > 0)) {
        return [...new Set(keys)];
      }
    } catch {
      // The list refuses malformed keys rather than returning an unfiltered page.
    }
  }
  throw Object.assign(new Error("A record key list requires up to 40 keys and one connection"), { code: "invalid_request" });
}

export function mountRsRecordsList(app: AppLike, ctx: MountRsReadContext): void {
  app.get(
    "/v1/streams/:stream/records",
    { contract: "listRecords" },
    ctx.negotiateCoreVersion,
    listSelectorPrelude(ctx),
    syntaxBeforeStreamGrant(rejectMalformedListQuery),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    ctx.rejectUnsupportedCoreVersion,
    settleListSelector(ctx),
    async (incoming: RouteRequest, res: RouteResponse) => {
      let queryContext: QueryContext | null = null;
      let req = incoming;
      let clientRead: ClientListScope | null = null;
      let clientReadInvalid: unknown = null;
      let selectorInvalid: unknown = null;
      let unselectedQuery: Record<string, unknown> | null = null;
      try {
        // A token whose bindings cannot be read is refused when a reply would be sent, not before: the request's
        // own errors (an unsupported parameter, a stream outside the grant) keep their place.
        try {
          clientRead = clientListScope(incoming.tokenInfo, incoming.params.stream);
        } catch (invalid) {
          clientReadInvalid = invalid;
          unselectedQuery = sentQueryWithoutSelector(incoming, res);
          req = withoutSentSelector(incoming, res);
        }
        if (clientRead) {
          try {
            req = withClientSelector(incoming, res, clientRead.readMap);
          } catch (invalid) {
            // A selector naming a connection the app cannot read is refused
            // before the other parameters are read, as before; it is sent
            // below, once the trace and query context exist, so the refusal
            // is findable in the activity trace like every other rejection.
            selectorInvalid = invalid;
            req = withoutSentSelector(incoming, res);
          }
        }
        const { tokenInfo } = req;
        const queryId = ctx.ensureRequestId(res);
        const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
        ctx.setReferenceTraceId(res, traceId);

        const browseText = consoleAsks(req, BROWSE_TEXT_HEADER);
        const budgetHeader = consoleHeader(req, "x-dc-record-list-budget-ms");
        const budgetMs = budgetHeader && /^[1-9][0-9]{0,3}$/.test(budgetHeader) ? Number(budgetHeader) : 0;
        const requestParams = {
          ...req.query,
          ...(budgetMs > 0 && { [RECORD_LIST_DEADLINE]: performance.now() + Math.min(budgetMs, 1_000) }),
          ...(browseText && { [BROWSE_TEXT_INTERNAL]: true }),
          ...(browseText && req.headers[BROWSE_PLACEMENT_HEADER] === "1" && { [BROWSE_PLACEMENT_INTERNAL]: true }),
        } as Record<string, unknown>;
        const rawView = req.query.view;
        const queryEventData = {
          has_changes_since: !!requestParams.changes_since,
          limit: requestParams.limit ? Number(requestParams.limit) : null,
          query_shape: "record_list",
          ...(typeof rawView === "string" && rawView.trim() ? { requested_view: rawView.trim() } : {}),
        };
        queryContext = {
          actorId,
          actorType,
          queryData: { ...queryEventData },
          queryId,
          scenarioId,
          sourceDescriptor:
            tokenInfo.pdpp_token_kind === "owner"
              ? ctx.buildOwnerQuerySourceDescriptor(req, ctx.opts)
              : ctx.buildClientSourceDescriptor(tokenInfo),
          streamId: req.params.stream,
          tokenInfo,
          traceId,
        };

        if (selectorInvalid) throw selectorInvalid;

        validateReadQueryKeys("records", req.query);

        rejectMalformedListQuery(requestParams, tokenInfo.pdpp_token_kind === "client");

        validateClientListFilters(tokenInfo, req.params.stream as string, requestParams);
        // A selector the app cannot use is refused once the request's own syntax has passed, before anything is read.
        if (unselectedQuery) throw clientReadInvalid;


        // Self-export: owner can query without a client grant. `resolveReadScope`
        // sets `queryContext.sourceDescriptor` and returns the resolved trio.
        const { storageBinding, manifest, sourceDescriptor } = await resolveReadScope(
          ctx,
          req,
          tokenInfo,
          queryContext
        );

        await ctx.emitQueryReceived(queryContext, req);

        const operationInput = {
          actor: buildReadActor(tokenInfo),
          rawQueryFields: req.query.fields,
          // Forward the raw `view` / `fields` values without coercion so the
          // operation can apply the previous native truthiness test
          // (`if (req.query.view && req.query.fields)`). `qs.parse` may
          // produce strings, arrays (repeated params), or objects (bracketed
          // params); the operation handles each shape per its boundary
          // contract.
          rawQueryView: req.query.view,
          requestParams,
          streamName: req.params.stream,
        };

        const fieldWarnings: unknown[] = [];
        const dependencies = buildRecordsListDeps(ctx, tokenInfo, fieldWarnings, {
          manifest,
          sourceDescriptor,
          storageBinding,
          rawView,
          version: req.headers["pdpp-version"],
          recordKeys: consoleRecordKeys(req),
        });

        let result: Awaited<ReturnType<typeof executeRecordsList>>;
        try {
          result = await executeRecordsList(
            operationInput as unknown as RecordsListInput,
            dependencies as unknown as RecordsListDependencies
          );
        } catch (err) {
          if (err instanceof RecordsListVisibilityError) {
            const mappedErr = new Error(err.message) as Error & { code?: string };
            mappedErr.code = err.code;
            return await ctx.rejectQuery(res, req, queryContext, mappedErr);
          }
          throw err;
        }
        if (!clientReadInvalid) {
          await serveReferences(ctx, tokenInfo, { manifest, storageBinding }, result.result.data);
        }

        await emitDisclosureServed(ctx, {
          actorId,
          actorType,
          data: { source: result.sourceDescriptor, ...result.disclosureData },
          queryId,
          req,
          returnedRecords: result.result.data,
          scenarioId,
          // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
          streamId: req.params.stream ?? null,
          tokenInfo,
          traceId,
        });


        mergeResolverWarningsIntoBody(result.result, fieldWarnings);
        const moneyMetadata = await recordMoneyMetadata(
          tokenInfo.grant,
          req.params.stream,
          result.result.data,
          result.result.meta
        );

        const envelope = ctx.finalizeCanonicalEnvelope(
          withTokenKindRecordShape(
            {
              ...result.result,
              ...moneyMetadata,
              url: req.path,
            },
            tokenInfo
          ) as Record<string, unknown>,
          req
        ) as Record<string, unknown>;
        if (clientReadInvalid) {
          throw clientReadInvalid;
        }
        return res.json(
          clientRead ? projectClientListEnvelope(envelope, clientRead.readMap, clientRead.storedIds)
            : tokenInfo.pdpp_token_kind === "owner" ? projectOwnerListHandles(envelope, tokenInfo) : envelope
        );
      } catch (rawErr) {
        const err = clientRead || clientReadInvalid ? safeClientListError(rawErr, storedIdsOf(incoming.tokenInfo as never), clientHandleMap(incoming.tokenInfo)) : rawErr;
        if (queryContext) {
          await ctx.emitQueryReceived(queryContext, req);
          return await ctx.rejectQuery(res, req, queryContext, err);
        }
        return ctx.handleError(res, err);
      }
    }
  );
}

// GET /v1/streams/:stream/records/:id
export function mountRsRecordDetail(app: AppLike, ctx: MountRsReadContext): void {
  app.get(
    "/v1/streams/:stream/records/:id",
    { contract: "getRecord" },
    ctx.negotiateCoreVersion,
    deferredPairwiseSelectorPrelude(ctx, safePairwiseDetailError),
    syntaxBeforeStreamGrant(rejectMalformedFieldSelection),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    ctx.rejectUnsupportedCoreVersion,
    rejectParkedPairwiseSelector(ctx),
    async (req: RouteRequest, res: RouteResponse) => {
      let queryContext: QueryContext | null = null;
      try {
        const { tokenInfo } = req;
        const person = personScopeFromBearer(tokenInfo);
        const queryId = ctx.ensureRequestId(res);
        const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
        ctx.setReferenceTraceId(res, traceId);
        let storageBinding: StorageBindingLike | null = null;
        let sourceDescriptor: SourceDescriptorLike | null =
          tokenInfo.pdpp_token_kind === "owner"
            ? ctx.buildOwnerQuerySourceDescriptor(req, ctx.opts)
            : ctx.buildClientSourceDescriptor(tokenInfo);
        const streamName = req.params.stream as string;
        const requestedRecordId = req.params.id as string;
        queryContext = {
          actorId,
          actorType,
          queryData: {
            has_changes_since: false,
            limit: null,
            query_shape: "record_detail",
            requested_record_id: requestedRecordId,
          },
          queryId,
          scenarioId,
          sourceDescriptor,
          streamId: req.params.stream,
          tokenInfo,
          traceId,
        };

        validateReadQueryKeys("record", req.query);

        rejectMalformedFieldSelection(req.query as Record<string, unknown>, tokenInfo.pdpp_token_kind === "client");
        rejectUnsupportedClientQuery(tokenInfo.pdpp_token_kind, req.query);
        refuseUngrantedClientFields(tokenInfo, streamName, req.query);

        const pairwiseContext = await preparePairwiseSingleRecordContext(
          ctx,
          req,
          tokenInfo,
          person,
          queryContext,
          streamName
        );
        const { manifest } = pairwiseContext;
        ({ sourceDescriptor, storageBinding } = pairwiseContext);
        const { grant: detailGrant, ownerRead, readMap, requestParams, selection } = pairwiseContext;
        await ctx.emitQueryReceived(queryContext, req);

        const operationInput = {
          actor: buildReadActor(tokenInfo),
          expandOptions: {
            expand: req.query.expand,
            expand_limit: req.query.expand_limit,
            fields: req.query.fields,
          },
          recordId: requestedRecordId,
          streamName,
        };

        const dependencies = {
          decorateRecord: (record: unknown) => ctx.decorateRecordBlobRefs(record),
          getGrant: () => detailGrant,
          getManifest: () => manifest,
          getRecord: async (
            stream: string,
            recordId: string,
            grant: GrantLike | null,
            m: ManifestLike,
            options: Record<string, unknown>
          ) => {
            // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
            const mergedParams = { ...requestParams, ...(options || {}) };
            const { bindings, warnings: resolverWarnings } = await ctx.resolveReadRequestBindings({
              grant,
              ownerRead,
              person,
              requestParams: mergedParams,
              storageBinding: storageBinding as StorageBindingLike,
              streamName: stream,
            });
            return await ctx.getRecordAcrossBindings(bindings, stream, recordId, grant, m, mergedParams, {
              extraWarnings: resolverWarnings || [],
            });
          },
          getSourceDescriptor: () => sourceDescriptor,
          validateRequestFields: (requestParams: Record<string, unknown>, manifestStream: ManifestStreamLike | null) => {
            return ctx.validateRequestedQueryFieldParams(
              requestParams,
              manifestStream ?? undefined,
              callerReadableFields(tokenInfo, manifestStream),
              grantedFieldRule(tokenInfo, manifestStream?.name, "serve")
            );
          },
        };

        // The native `getRecord` capability throws an `Error` carrying
        // `code: 'not_found'` for missing or grant-filtered records, so the
        // operation's null-record check is unreachable here — that branch
        // only fires for hosts whose `getRecord` returns null on miss
        // (e.g., the sandbox fixture). Native `not_found` errors flow
        // through the existing outer catch into `rejectQuery`.
        let result: Awaited<ReturnType<typeof executeRecordDetail>>;
        try {
          result = await executeRecordDetail(
            operationInput as unknown as RecordDetailInput,
            dependencies as unknown as RecordDetailDependencies
          );
        } catch (err) {
          if (err instanceof RecordDetailVisibilityError) {
            const mappedErr = new Error(err.message) as Error & { code?: string };
            mappedErr.code = err.code;
            return await ctx.rejectQuery(res, req, queryContext, safePairwiseDetailError(mappedErr));
          }
          throw err;
        }

        await serveReferences(ctx, tokenInfo, { manifest, storageBinding: pairwiseContext.storageBinding }, [result.record], selection.internalId);
        const projectedRecord = projectPairwiseDetailRecord(result.record, readMap);
        if (
          !projectedRecord ||
          typeof projectedRecord !== "object" ||
          (projectedRecord as Record<string, unknown>).instance_id !== selection.handle
        ) {
          throw Object.assign(new Error("Stored record is outside its selected instance"), { code: "grant_invalid" });
        }

        const record = withRecordSourceIdentity(projectedRecord as Record<string, unknown>, { sourceDescriptor, storageBinding });
        const moneyMetadata = await recordMoneyMetadata(tokenInfo.grant, req.params.stream, [record], record.meta);
        await emitDisclosureServed(ctx, {
          actorId,
          actorType,
          data: { source: result.sourceDescriptor, ...result.disclosureData },
          queryId,
          req,
          returnedRecords: [record],
          scenarioId,
          // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
          streamId: req.params.stream ?? null,
          tokenInfo,
          traceId,
        });
        return res.json(
          ctx.finalizeCanonicalEnvelope(withTokenKindRecordShape({ ...record, ...moneyMetadata }, tokenInfo) as Record<string, unknown>, {
            ...req,
            query: { ...req.query, instance_id: selection.handle },
            url: canonicalDetailUrl(req, selection.handle),
          })
        );
      } catch (err) {
        if (queryContext) {
          await ctx.emitQueryReceived(queryContext, req);
          return await ctx.rejectQuery(res, req, queryContext, safePairwiseDetailError(err));
        }
        return ctx.handleError(res, safePairwiseDetailError(err));
      }
    }
  );
}

// GET /v1/streams/:stream/records/:id/field-window
//
// Bounded field-window read — the HTTP surface of the MCP content-ladder
// substrate (`getRecordFieldWindow`). Returns a grant-enforced character window
// of one top-level string field WITHOUT hydrating the whole field into a
// response: the resource server is the authority that clamps the window and
// enforces stream/field/resource/time/connection scope before any field bytes
// are read.
//
// This route deliberately mirrors `mountRsRecordDetail`'s auth, scope
// resolution, binding resolution, spine emission, and error-> HTTP mapping. It
// adds only the field-window selector (`field`, `offset_chars`, `limit_chars`)
// and a window-shaped envelope. It does NOT recompute visibility — every
// authorization decision lives inside the injected
// `getRecordFieldWindowAcrossBindings` capability.
//
// Spec: openspec/changes/add-mcp-content-ladder/specs/mcp-adapter/spec.md
//       (#"MCP bounded field reads SHALL be served by a grant-enforced
//        resource-server path")
export function mountRsRecordFieldWindow(app: AppLike, ctx: MountRsReadContext): void {
  app.get(
    "/v1/streams/:stream/records/:id/field-window",
    // No `contract` op-id yet: the field-window operation is not in
    // `@pdpp/reference-contract`, and registering an unknown op-id throws at
    // startup (see transport.registerRoute). Adding the contract operation +
    // its request/response JSON Schema is a follow-up tracked in the MCP
    // content-ladder change; this route does its own selector validation and
    // returns through the shared canonical envelope until then.
    pairwiseSelectorPrelude(ctx, safePairwiseFieldWindowError),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    async (req: RouteRequest, res: RouteResponse) => {
      let queryContext: QueryContext | null = null;
      try {
        const { tokenInfo } = req;
        const person = personScopeFromBearer(tokenInfo);
        const queryId = ctx.ensureRequestId(res);
        const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
        ctx.setReferenceTraceId(res, traceId);

        const streamName = req.params.stream as string;
        const requestedRecordId = req.params.id as string;
        const rawField = req.query.field;
        const fieldPath = typeof rawField === "string" ? rawField : "";

        queryContext = {
          actorId,
          actorType,
          queryData: {
            field_path: fieldPath || null,
            has_changes_since: false,
            limit: null,
            query_shape: "field_window",
            requested_record_id: requestedRecordId,
          },
          queryId,
          scenarioId,
          sourceDescriptor:
            tokenInfo.pdpp_token_kind === "owner"
              ? ctx.buildOwnerQuerySourceDescriptor(req, ctx.opts)
              : ctx.buildClientSourceDescriptor(tokenInfo),
          streamId: streamName,
          tokenInfo,
          traceId,
        };

        validateReadQueryKeys("fieldWindow", req.query);

        // `field` is required and selector-shaped before we resolve any scope,
        // so a malformed request fails fast with the same typed-error vocabulary
        // the substrate uses (`invalid_field_path` -> 400).
        if (!fieldPath) {
          const err = new Error("field is required and must be a non-empty string") as Error & {
            code?: string;
            param?: string;
          };
          err.code = "invalid_field_path";
          err.param = "field";
          await ctx.emitQueryReceived(queryContext, req);
          return await ctx.rejectQuery(res, req, queryContext, err);
        }

        // The same selector path as record detail: a public handle, or a stored id the caller's own scope holds,
        // is resolved to the one selected instance, and storage sees only that.
        const pairwiseContext = await preparePairwiseSingleRecordContext(
          ctx,
          req,
          tokenInfo,
          person,
          queryContext,
          streamName
        );
        const { grant, manifest, ownerRead, requestParams, selection, sourceDescriptor, storageBinding } = pairwiseContext;

        await ctx.emitQueryReceived(queryContext, req);

        // `grant` is the owner read grant for an owner token and, for a client token, its grant narrowed to the
        // selected instance; `getRecordFieldWindowAcrossBindings` fails closed on any field outside it.
        if (await rejectInvalidWindowParams(ctx, res, req, queryContext, requestParams)) {
          return;
        }

        const { bindings, warnings: resolverWarnings } = await ctx.resolveReadRequestBindings({
          grant,
          ownerRead,
          person,
          requestParams,
          storageBinding,
          streamName,
        });

        const windowResult = (await ctx.getRecordFieldWindowAcrossBindings(
          bindings,
          streamName,
          requestedRecordId,
          fieldPath,
          grant,
          manifest,
          requestParams,
          { extraWarnings: resolverWarnings || [] }
        )) as {
          record_key: string;
          field_path: string;
          field_type: string;
          window: Record<string, unknown>;
          warnings?: unknown[];
        };

        await emitDisclosureServed(ctx, {
          actorId,
          actorType,
          data: {
            field_path: windowResult.field_path,
            query_shape: "field_window",
            source: sourceDescriptor,
          },
          queryId,
          req,
          scenarioId,
          streamId: streamName,
          tokenInfo,
          traceId,
        });

        const responseBody: Record<string, unknown> = {
          field: { path: windowResult.field_path, type: windowResult.field_type },
          object: "field_window",
          record_id: requestedRecordId,
          stream: streamName,
          url: req.path,
          window: windowResult.window,
        };
        mergeResolverWarningsIntoBody(responseBody, windowResult.warnings);

        return res.json(
          ctx.finalizeCanonicalEnvelope(responseBody, {
            ...req,
            query: { ...req.query, instance_id: selection.handle },
            url: canonicalDetailUrl(req, selection.handle),
          })
        );
      } catch (err) {
        if (queryContext) {
          await ctx.emitQueryReceived(queryContext, req);
          return await ctx.rejectQuery(res, req, queryContext, safePairwiseFieldWindowError(err));
        }
        return ctx.handleError(res, safePairwiseFieldWindowError(err));
      }
    }
  );
}

// Shared owner-mode search wiring. The three search routes pass an identical
// set of owner/client resolver closures into their respective `run*Search`
// helper; this keeps the duplication to one place exactly as the inline
// handlers expressed it (per-route literal objects).
function buildSearchHelpers(req: RouteRequest, ctx: MountRsReadContext): Record<string, unknown> {
  const header = consoleHeader(req, SEARCH_SCOPE_HEADER);
  const scope = header === null ? null : parseOwnerSearchScope(header);
  return {
    // Synthetic owner read grant covering every stream of the manifest;
    // fields = undefined ⇒ "all fields authorized" per
    // buildSearchPlanForGrant semantics.
    buildOwnerReadGrantForManifest: (manifest: ManifestLike) => ({
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      streams: (manifest?.streams || [])
        .filter((s) => scope === null || streamInSearchScope(scope, String(s.name)))
        .map((s) => ({ name: s.name })),
    }),
    getOwnerSubjectId: () => ctx.getOwnerTokenSubjectId(req),
    ...(req.tokenInfo.pdpp_token_kind === "owner" && { ownerPerson: ownerTokenScope(req) }),
    ...(scope && { searchScope: scope }),
    // Client-mode resolver
    resolveGrantManifest: (info: TokenInfo) => ctx.resolveGrantManifest(info, ctx.opts),
    resolveOwnerManifestFromScope: (ownerScope: unknown) => ctx.resolveOwnerManifestFromScope(ownerScope, ctx.opts),
    resolveOwnerScopeForConnector: (connectorId: string) => ({
      owner_subject_id: ctx.getOwnerTokenSubjectId(req),
      public_scope: "polyfill",
      source: { id: connectorId, kind: "connector" },
      storage_binding: { connector_id: connectorId },
    }),
    resolveOwnerVisibleConnectorIds: async () => {
      const native = ctx.resolveNativeManifest(ctx.opts);
      if (native?.storage_binding?.connector_id) {
        // Native mode: a single owner-visible connector identity.
        return [native.storage_binding.connector_id];
      }
      // Polyfill mode: every registered connector is owner-visible.
      return await ctx.listRegisteredConnectorIds();
    },
  };
}

// Shared inner handler for all three search routes (lexical, semantic, hybrid).
// The only differences between the three are the `query_shape` label stored in
// `queryContext.queryData` and the `ctx.run*Search` method invoked — both are
// supplied via `opts`.  Everything else (header setup, queryContext construction,
// emitQueryReceived, emitDisclosureServed, res.json, catch block) is identical.
async function runSearchRouteHandler(
  ctx: MountRsReadContext,
  req: RouteRequest,
  res: RouteResponse,
  opts: {
    queryShape: string;
    runSearch: (args: Record<string, unknown>) => Promise<{ envelope: unknown; disclosureData: unknown }>;
  }
): Promise<unknown> {
  let queryContext: QueryContext | null = null;
  try {
    const { tokenInfo } = req;
    const queryId = ctx.ensureRequestId(res);
    const { actorType, actorId, traceId, scenarioId } = ctx.buildQueryActorContext(tokenInfo);
    ctx.setReferenceTraceId(res, traceId);

    const isOwner = tokenInfo.pdpp_token_kind === "owner";
    queryContext = {
      actorId,
      actorType,
      queryData: { query_shape: opts.queryShape },
      queryId,
      scenarioId,
      sourceDescriptor: isOwner ? null : ctx.buildClientSourceDescriptor(tokenInfo),
      streamId: null,
      tokenInfo,
      traceId,
    };
    rejectUnsupportedClientQuery(tokenInfo.pdpp_token_kind, req.query);
    await ctx.emitQueryReceived(queryContext, req);

    // I3 read-time self-heal: fire-and-forget, cooldown- and in-flight-
    // deduplicated. MUST NOT be awaited -- a single dirty scope's backfill
    // has no internal wall-clock bound (only the reconcile ROUND checks a
    // deadline BETWEEN scopes, not within one), so awaiting this here could
    // block an ordinary search request for an unbounded duration. The
    // periodic maintenance sweep is still the authoritative convergence
    // path; this only accelerates it opportunistically.
    ctx.triggerSearchIndexDirtySelfHeal?.();

    const { envelope, disclosureData } = await opts.runSearch({
      opts: ctx.opts,
      req,
      tokenInfo,
      ...buildSearchHelpers(req, ctx),
    });

    await emitDisclosureServed(ctx, {
      actorId,
      actorType,
      data: disclosureData as Record<string, unknown>,
      queryId,
      req,
      returnedRecords: (envelope as { data?: readonly unknown[] }).data ?? [],
      scenarioId,
      streamId: null,
      tokenInfo,
      traceId,
    });

    // Honest global-backlog disclosure: a nonzero search_index_dirty
    // backlog means SOME scope somewhere may be under-indexed right now.
    // This is deliberately coarse (process-wide, not scoped to this
    // query's specific connector instances/streams -- doing that
    // precisely would require the search execution path itself to report
    // which scopes it actually touched, which it does not today) but it
    // is never wrong in the direction that matters: it only ever ADDS a
    // "results may be incomplete" signal, never removes one, and it never
    // fires when the backlog is actually empty. Silence is not a claim of
    // completeness on its own (see the existing count_accuracy/recall
    // disclosure for the query-scoped signal); this augments that with
    // the one honest thing this layer can cheaply prove. Only the owner
    // gets it: the count moves with every source on the server, also those
    // that an app may not see.
    const envelopeWithMeta = envelope as { meta?: Record<string, unknown> };
    if (envelopeWithMeta.meta && tokenInfo.pdpp_token_kind === "owner") {
      const dirtyCount = await ctx.countSearchIndexDirtyScopes?.().catch(() => 0);
      if (dirtyCount) {
        envelopeWithMeta.meta.index_maintenance = {
          note: "a background index-maintenance backlog exists somewhere on this server; some results elsewhere may be temporarily under-indexed. This is not scoped to this specific query.",
          pending_scopes: dirtyCount,
        };
      }
    }

    return res.json(ctx.finalizeCanonicalEnvelope(envelope, req));
  } catch (err) {
    if (queryContext) {
      return await ctx.rejectQuery(res, req, queryContext, err);
    }
    return ctx.handleError(res, err);
  }
}

// GET /v1/search — public lexical retrieval extension.
export function mountRsSearchLexical(app: AppLike, ctx: MountRsReadContext): void {
  app.get(
    "/v1/search",
    { contract: "searchRecordsLexical" },
    listSelectorPrelude(ctx),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    settleListSelector(ctx),
    clientProjected(ctx, { project: projectSearchEnvelope, queryData: () => ({ query_shape: "search" }), streamId: () => null, validateSyntax: (query, tokenInfo) => { rejectUnsupportedClientQuery("client", query); rejectSearchWithoutStreamsWhenCrossStreamDisabled([ctx.opts.lexicalRetrievalCapability], parseSearchLexicalParams(query).streams); rejectSearchStreamsOutsideGrant(tokenInfo, query); } }, (req: RouteRequest, res: RouteResponse) =>
      runSearchRouteHandler(ctx, req, res, {
        queryShape: "search",
        runSearch: (args) => ctx.runLexicalSearch(args),
      }))
  );
}

// GET /v1/search/semantic — experimental public semantic retrieval. Unstable.
//
// Only registered when a real embedding backend is configured. When no
// backend is configured, the advertisement is also omitted (see the RS
// metadata route handler) and requests fall through to the default 404 —
// which is what the spec scenario "A client encounters a server that does
// not advertise the extension" expects. The gate is evaluated here at mount
// time, identical to the inline `if (...) { app.get(...) }` guard.
export function mountRsSearchSemantic(app: AppLike, ctx: MountRsReadContext): void {
  const semanticBackendAtRegistration = ctx.getSemanticBackend();
  if (!(semanticBackendAtRegistration?.available() && ctx.opts.semanticRetrievalSupported !== false)) {
    return;
  }
  app.get(
    "/v1/search/semantic",
    { contract: "searchRecordsSemantic" },
    listSelectorPrelude(ctx),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    settleListSelector(ctx),
    clientProjected(ctx, { project: projectSearchEnvelope, queryData: () => ({ query_shape: "search_semantic" }), streamId: () => null, validateSyntax: (query, tokenInfo) => { rejectUnsupportedClientQuery("client", query); rejectSearchWithoutStreamsWhenCrossStreamDisabled([ctx.opts.semanticRetrievalCapability], parseSearchSemanticParams(query).streams); rejectSearchStreamsOutsideGrant(tokenInfo, query); } }, (req: RouteRequest, res: RouteResponse) =>
      runSearchRouteHandler(ctx, req, res, {
        queryShape: "search_semantic",
        runSearch: (args) => ctx.runSemanticSearch(args),
      }))
  );
}

// GET /v1/search/hybrid — experimental public hybrid retrieval. Composes
// lexical + semantic under the same grant; deduplicates by
// (connector_id, stream, record_key); emits per-source provenance and score
// objects. Registered only when BOTH underlying surfaces are active on this
// server. The gate is evaluated here at mount time, identical to the inline
// guard.
export function mountRsSearchHybrid(app: AppLike, ctx: MountRsReadContext): void {
  const hybridBackendAtRegistration = ctx.getSemanticBackend();
  const hybridSemanticAvailable = !!(
    hybridBackendAtRegistration?.available() && ctx.opts.semanticRetrievalSupported !== false
  );
  const hybridLexicalAvailable = ctx.opts.lexicalRetrievalSupported !== false;
  if (!(ctx.opts.hybridRetrievalSupported !== false && hybridLexicalAvailable && hybridSemanticAvailable)) {
    return;
  }
  app.get(
    "/v1/search/hybrid",
    { contract: "searchRecordsHybrid" },
    listSelectorPrelude(ctx),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    settleListSelector(ctx),
    clientProjected(ctx, { project: projectSearchEnvelope, queryData: () => ({ query_shape: "search_hybrid" }), streamId: () => null, validateSyntax: (query, tokenInfo) => { rejectUnsupportedClientQuery("client", query); rejectSearchWithoutStreamsWhenCrossStreamDisabled([ctx.opts.lexicalRetrievalCapability, ctx.opts.semanticRetrievalCapability], parseSearchHybridParams(query).streams); rejectSearchStreamsOutsideGrant(tokenInfo, query); } }, (req: RouteRequest, res: RouteResponse) =>
      runSearchRouteHandler(ctx, req, res, {
        queryShape: "search_hybrid",
        runSearch: (args) => ctx.runHybridSearch(args),
      }))
  );
}

interface BlobActorScope {
  manifest: ManifestLike;
  storageBinding: StorageBindingLike;
}

// Owner/client scope resolution for the blob route. Unlike `resolveReadScope`,
// the blob route does not thread `queryContext` because it has no
// `query.received` instrumentation.
async function resolveBlobActorScope(
  ctx: MountRsReadContext,
  req: RouteRequest,
  tokenInfo: TokenInfo
): Promise<BlobActorScope> {
  if (tokenInfo.pdpp_token_kind === "owner") {
    const ownerScope = await ctx.resolveOwnerReadScope(req, ctx.opts);
    const ownerResolved = await ctx.resolveOwnerManifestFromScope(ownerScope, ctx.opts);
    return {
      manifest: ownerResolved.manifest,
      storageBinding: ownerResolved.storageBinding,
    };
  }
  const grantResolved = await ctx.resolveGrantManifest(tokenInfo, ctx.opts);
  return {
    manifest: grantResolved.manifest,
    storageBinding: grantResolved.storageBinding,
  };
}

// Walk every blob binding and collect the unique connector instances that
// expose a visible record referencing this blob. Owns the per-stream
// addressable-id resolution (with its closed grant `instance_ids` check and
// connection_not_found / invalid_argument tolerance) and the visibility scan.
// Behaviour-identical to the previous inline loop + `resolveAddressableForStream`
// closure.
/** Bounds the work of one request: a file whose first 8,192 records in a connection are all out of reach is not found. */
const BLOB_BINDING_PAGES_PER_CONNECTION = 8;

async function scanBlobBindingMatches(
  ctx: MountRsReadContext,
  args: {
    req: RouteRequest;
    tokenInfo: TokenInfo;
    blobId: string;
    blobStore: Pick<BlobStoreLike, "listBlobBindings">;
    storageBinding: StorageBindingLike;
    manifest: ManifestLike;
    actorConnectorId: string | null;
    defaultAddressableInstanceIds: Set<string>;
  }
): Promise<Map<string, { binding: BlobBindingRow; record: unknown }>> {
  const {
    req,
    tokenInfo,
    blobId,
    blobStore,
    storageBinding,
    manifest,
    actorConnectorId,
    defaultAddressableInstanceIds,
  } = args;
  const grantStreams = Array.isArray(tokenInfo.grant?.streams) ? tokenInfo.grant.streams : [];
  const ownerMode = tokenInfo.pdpp_token_kind === "owner";
  const requestParams = (req.query as Record<string, unknown>) || {};

  // Owner-mode addressable cache: owner can read any active connection and
  // there is no grant-scoped instance constraint. Client mode resolves
  // `(stream → bindings)` lazily from per-stream `grant.streams[].instance_ids`.
  const streamBindingCache = new Map<string, Set<string>>();
  async function resolveAddressableForStream(streamName: string): Promise<Set<string>> {
    if (ownerMode) {
      // Owner mode: no grant scoping; the default fan-in set already captures
      // every active connection under the actor's connector, narrowed only by
      // request-time `connection_id` (or alias).
      return defaultAddressableInstanceIds;
    }
    if (streamBindingCache.has(streamName)) {
      return streamBindingCache.get(streamName) as Set<string>;
    }
    try {
      const { bindings: streamBindings } = await ctx.resolveReadRequestBindings({
        grant: tokenInfo.grant || { streams: [] },
        ownerRead: ownerMode,
        person: personScopeFromBearer(tokenInfo),
        requestParams,
        storageBinding,
        streamName,
      });
      const ids = new Set(streamBindings.map((b) => b.connectorInstanceId).filter(Boolean) as string[]);
      streamBindingCache.set(streamName, ids);
      return ids;
    } catch (err) {
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      const code = (err as { code?: string })?.code;
      if (code === "connection_not_found" || code === "invalid_argument") {
        // The request supplied an addressable id outside the grant for this
        // stream, or the stored grant is malformed.
        // Treat the stream as inaccessible for the blob-visibility check.
        const empty = new Set<string>();
        streamBindingCache.set(streamName, empty);
        return empty;
      }
      throw err;
    }
  }

  // Is this binding addressable by the caller for its stream? Owner mode and
  // the owner fan-in case use the default set; grant-scoped clients
  // resolve per-stream.
  async function bindingIsAddressable(binding: BlobBindingRow): Promise<boolean> {
    const addressable =
      grantStreams.length || ownerMode
        ? await resolveAddressableForStream(binding.stream)
        : defaultAddressableInstanceIds;
    return Boolean(binding.connector_instance_id && addressable.has(binding.connector_instance_id));
  }

  // Load the record this binding points at (under the binding's own connection
  // when set), returning it only if it actually references the blob. `null`
  // means "not a match" (missing record, grant-filtered, or different blob).
  async function loadMatchingRecord(
    binding: BlobBindingRow
  ): Promise<{ data?: { blob_ref?: { blob_id?: string } } } | null> {
    const grant = ownerMode ? ctx.buildOwnerReadGrant(binding.stream) : tokenInfo.grant;
    const bindingStorageTarget = binding.connector_instance_id
      ? { connector_id: binding.connector_id, connector_instance_id: binding.connector_instance_id }
      : storageBinding;
    let record: { data?: { blob_ref?: { blob_id?: string } } } | null;
    try {
      record = await ctx.getRecord(bindingStorageTarget, binding.stream, binding.record_key, grant ?? null, manifest);
    } catch (err) {
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      if ((err as { code?: string })?.code === "not_found") {
        return null;
      }
      throw err;
    }
    return record?.data?.blob_ref?.blob_id === blobId ? record : null;
  }

  const matchedByInstance = new Map<string, { binding: BlobBindingRow; record: unknown }>();
  // Each connection's references are read apart, so the records of others that share the file cannot hide this caller's.
  for (const instanceId of [...defaultAddressableInstanceIds].sort()) {
    let after: BlobBindingRow | null = null;
    for (let page = 0; page < BLOB_BINDING_PAGES_PER_CONNECTION && !matchedByInstance.has(instanceId); page += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: a page starts after the last row of the one before.
      const bindings: readonly BlobBindingRow[] = await blobStore.listBlobBindings(blobId, instanceId, after);
      for (const binding of bindings) {
        if (!actorConnectorId || binding.connector_id !== actorConnectorId || !(await bindingIsAddressable(binding))) {
          continue;
        }
        const record = await loadMatchingRecord(binding);
        if (record) {
          // The first visible record of a connection answers for it.
          matchedByInstance.set(instanceId, { binding, record });
          break;
        }
      }
      if (bindings.length < BLOB_BINDING_PAGE) break;
      after = bindings.at(-1) ?? null;
    }
  }
  return matchedByInstance;
}

// Pipe the resolved (single) binding through the canonical `executeBlobsRead`
// operation and write the response: content headers, the deprecated-alias
// warning header (P3 — the raw-bytes response has no JSON envelope to carry
// `meta.warnings[]`), and the bytes. Behaviour-identical to the previous inline
// tail.
const INLINE_BLOB_MEDIA_TYPES = new Set([
  "application/pdf",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/tiff",
  "image/webp",
  "image/x-icon",
]);

async function serveResolvedBlob(
  res: RouteResponse,
  person: PersonScope,
  args: {
    blobId: string;
    blobRow: BlobRow;
    head: boolean;
    actorConnectorId: string | null;
    resolvedMatch: { binding: BlobBindingRow; record: unknown };
    resolverWarnings: ResolverWarning[] | undefined;
  }
): Promise<void> {
  const { blobId, blobRow, actorConnectorId, resolvedMatch, resolverWarnings } = args;
  const dependencies = {
    getActorConnectorId: () => actorConnectorId,
    getVisibleRecord: () => resolvedMatch.record,
    loadBindings: () => [resolvedMatch.binding],
    loadBlob: () => blobRow,
  };
  let output: Awaited<ReturnType<typeof executeBlobsRead>>;
  try {
    output = await executeBlobsRead(
      { blobId } as unknown as BlobsReadInput,
      dependencies as unknown as BlobsReadDependencies
    );
  } catch (opErr) {
    if (opErr instanceof BlobsReadNotFoundError) {
      const mapped = new Error(opErr.message) as Error & { code?: string };
      mapped.code = opErr.code;
      throw mapped;
    }
    throw opErr;
  }
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const blob = output.blob;
  res.setHeader("Content-Type", blob.mime_type);
  res.setHeader("Content-Length", String(blob.size_bytes));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const mediaType = blob.mime_type.split(";", 1)[0]?.trim().toLowerCase();
  if (!INLINE_BLOB_MEDIA_TYPES.has(mediaType ?? "")) {
    res.setHeader("Content-Disposition", "attachment");
  }
  // P3: when the resolver observed deprecated alias use, surface it as a
  // structured response header so callers see migration signal.
  if (Array.isArray(resolverWarnings) && resolverWarnings.some((w) => w?.code === "deprecated_alias_used")) {
    res.setHeader("PDPP-Warning", "deprecated_alias_used: connector_instance_id");
  }
  if (args.head) {
    // The HEAD hook drains a stream but replaces the length for an undefined body.
    res.send(Readable.from([]));
  } else if (blob.data === null) {
    // The matched instance may differ from the one that first stored these bytes.
    const instance = resolvedMatch.binding.connector_instance_id;
    if (!instance) throw blobNotFound();
    const uploadId = typeof blobRow.upload_id === "string" ? blobRow.upload_id : null;
    res.send(streamBlob(blobId, uploadId, Number(blob.size_bytes), instance, person));
  } else {
    res.send(Buffer.isBuffer(blob.data) ? blob.data : Buffer.from(blob.data || ""));
  }
}

/** What a blob request says when the instance it names is not one the caller may read: the answer for an unknown blob. */
function blobNotFound(): Error & { code: string } {
  return Object.assign(new Error("Blob not found"), { code: "blob_not_found" });
}

/**
 * The blob request with its `instance_id` turned into the selector storage reads (`connection_id`, a stored id).
 * An app's handle goes through the same translation as on the list routes. An instance the caller may not read,
 * and one that does not exist, are answered exactly as a blob nobody may read (Core, "Get a blob"). An owner's
 * instance id is the stored id or the owner's own handle.
 */
function resolveBlobInstanceSelector(incoming: RouteRequest, res: RouteResponse): RouteRequest {
  const sent = incoming.query as Record<string, unknown>;
  // Core: every blob request carries `instance_id`, an owner's too; one without it is refused before the blob is looked
  // up. Another selector key does not stand in for it (the assistant tools never call this route, and the console and
  // the owner's own tools follow `blob_ref.fetch_url`). A saved link without one is fixed by reading the record again.
  // Read from the request as sent: the selector prelude has already turned a handle under `connection_id` into `instance_id`.
  const asSent = (res.locals?.[ORIGINAL_QUERY_LOCAL] as Readonly<Record<string, unknown>> | undefined) ?? sent;
  if (!Object.hasOwn(asSent, "instance_id")) {
    throw Object.assign(
      new Error(
        "A file request must name the instance it belongs to. Read the record again: its blob_ref.fetch_url carries instance_id."
      ),
      { code: "invalid_request", param: "instance_id" }
    );
  }
  if (incoming.tokenInfo.pdpp_token_kind === "owner") {
    if (typeof asSent.instance_id !== "string" || !asSent.instance_id) {
      throw Object.assign(new Error("instance_id must be a non-empty string"), { code: "invalid_request", param: "instance_id" });
    }
    // The owner's own handle has already been turned into `connection_id`.
    if (!Object.hasOwn(sent, "instance_id")) return incoming;
    const { instance_id: instanceId, ...rest } = sent;
    return Object.create(incoming, { query: { value: { ...rest, connection_id: instanceId }, enumerable: true } }) as RouteRequest;
  }
  const scope = clientReadScope(incoming.tokenInfo as never);
  try {
    // Handles only: a file link has always been written with the app's handle, so there is no saved stored-id link to
    // honour here. A stored id answers like an unknown instance.
    return withClientSelector(incoming, res, scope.all, { acceptStoredIds: false });
  } catch (error) {
    if ((error as { code?: string }).code === "grant_instance_not_allowed") throw blobNotFound();
    throw error;
  }
}

// GET /v1/blobs/:blob_id — per-binding blob-visibility read. Storage reads
// flow through the `BlobStore` capability (server/stores/blob-store.ts),
// constructed once via `ctx.createBlobStore()` at mount time exactly as the
// inline `const blobStore = createBlobStore()` did. The route owns the
// binding scan and the per-stream closed `instance_ids` re-check (P1/P2
// fixes); `executeBlobsRead` owns the 404 / 200 shape and error mapping.
export function mountRsBlobRead(app: AppLike, ctx: MountRsReadContext): void {
  const blobStore = ctx.createBlobStore();
  app.get(
    "/v1/blobs/:blob_id",
    { contract: "getBlob" },
    ctx.negotiateCoreVersion,
    listSelectorPrelude(ctx),
    ctx.requireToken,
    ctx.requireCoreEndpointToken,
    ctx.rejectUnsupportedCoreVersion,
    settleListSelector(ctx),
    async (incoming: RouteRequest, res: RouteResponse) => {
      let storedIds: readonly string[] = [];
      try {
        validateReadQueryKeys("blob", incoming.query);
        const blobId = decodeURIComponent(incoming.params.blob_id as string);
        const { tokenInfo } = incoming;
        if (tokenInfo.pdpp_token_kind === "client") storedIds = storedIdsOf(tokenInfo as never);
        const req = resolveBlobInstanceSelector(incoming, res);
        const person = personScopeFromBearer(tokenInfo);
        const { storageBinding, manifest } = await resolveBlobActorScope(ctx, req, tokenInfo);

        // The request names one instance (`resolveBlobInstanceSelector`), so
        // the resolver narrows to it. The blob route does not know the stream
        // yet — that comes from per-binding records — so we resolve without a
        // stream constraint here and re-check the per-stream closed
        // `instance_ids` constraint per binding below.
        const {
          bindings: defaultBindings,
          warnings: resolverWarnings,
        } = await ctx.resolveReadRequestBindings({
          grant: tokenInfo.grant || { streams: [] },
          ownerRead: tokenInfo.pdpp_token_kind === "owner",
          person,
          requestParams: (req.query as Record<string, unknown>) || {},
          storageBinding,
          streamName: null,
        });
        const defaultAddressableInstanceIds = new Set(
          defaultBindings.map((b) => b.connectorInstanceId).filter(Boolean) as string[]
        );

        // Pre-load the blob and its bindings ourselves so we can apply the
        // per-stream grant-scope `connection_id` constraint per blob binding
        // (P2 fix: blobs cannot
        // borrow the connector-wide addressable set when the grant pins a
        // specific connection on the binding's stream).
        const blobRow = await blobStore.loadContentAddressedBlob(blobId);
        if (!blobRow) {
          const notFound = new Error("Blob not found") as Error & { code?: string };
          notFound.code = "blob_not_found";
          throw notFound;
        }
        // Blob bindings are stored under the canonical connector key at ingest.
        // The grant/owner storage binding may still carry a legacy URL-shaped
        // connector id, so canonicalize before matching binding.connector_id or
        // the visibility scan never matches and the read fails blob_not_found.
        // See canonicalize-connector-keys Decision 1.
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        const rawActorConnectorId = storageBinding?.connector_id ?? null;
        const actorConnectorId = rawActorConnectorId
          ? (ctx.canonicalConnectorKey(rawActorConnectorId) ?? rawActorConnectorId)
          : null;

        // Iterate every blob binding and collect the unique connector instances
        // that expose a visible record referencing this blob.
        const matchedByInstance = await scanBlobBindingMatches(ctx, {
          actorConnectorId,
          blobId,
          blobStore,
          defaultAddressableInstanceIds,
          manifest,
          req,
          storageBinding,
          tokenInfo,
        });

        if (matchedByInstance.size === 0) {
          const notFound = new Error("Blob not found") as Error & { code?: string };
          notFound.code = "blob_not_found";
          throw notFound;
        }

        // Single visible binding: serve the blob bytes. The selected match is
        // piped through the canonical `executeBlobsRead` operation and written
        // out by `serveResolvedBlob` (headers, deprecated-alias warning header,
        // and the raw bytes). `matchedByInstance.size === 0` was handled above,
        // so the iterator yields at least one entry here.
        const [selectedMatch] = matchedByInstance.values() as IterableIterator<{
          binding: BlobBindingRow;
          record: unknown;
        }>;
        const resolvedMatch = selectedMatch as { binding: BlobBindingRow; record: unknown };
        await serveResolvedBlob(res, person, {
          actorConnectorId,
          blobId,
          blobRow,
          head: incoming.method === "HEAD",
          resolvedMatch,
          resolverWarnings,
        });
      } catch (err) {
        // An instance the caller has no connection to is a blob nobody may read, not a different error.
        const code = (err as { code?: string }).code;
        const unreadable = code === "connection_not_found" || code === "connector_instance_not_found";
        const answered = unreadable ? blobNotFound() : err;
        ctx.handleError(res, storedIds.length > 0 ? safeClientListError(answered, storedIds, clientHandleMap(incoming.tokenInfo)) : answered);
      }
    }
  );
}

// Mount the entire RS read family in the same registration order the inline
// handlers used in `buildRsApp`: connectors, schema, streams list, stream
// detail, aggregate, records list, record detail, lexical search,
// semantic search (gated), hybrid search (gated). The blob-read route mounts
// last because in `server/index.js` it is registered immediately after the
// `POST /v1/blobs` mutation route (§4); the host call site mounts it at that
// same point.
export function mountRsReadQueries(app: AppLike, ctx: MountRsReadContext): void {
  mountRsConnectors(app, ctx);
  mountRsSchema(app, ctx);
  mountRsStreamsList(app, ctx);
  mountRsStreamDetail(app, ctx);
  mountRsStreamAggregate(app, ctx);
  mountRsRecordsList(app, ctx);
  mountRsRecordDetail(app, ctx);
  mountRsRecordFieldWindow(app, ctx);
  mountRsSearchLexical(app, ctx);
  mountRsSearchSemantic(app, ctx);
  mountRsSearchHybrid(app, ctx);
}
