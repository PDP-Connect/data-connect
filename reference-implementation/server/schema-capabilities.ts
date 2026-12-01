// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseFeedRole } from "@pdpp/connector-protocol";

import type { FilterField } from "./client-request-filters.ts";
import { resolveConfiguredExpandLimits } from "./record-expand-helpers.ts";

/**
 * Stream schema capability introspection.
 *
 * Concept: derives field-level filter/search/aggregation capabilities, plus
 * expand and discovery capabilities, from a manifest stream schema.
 *
 * Scope (honest, per §B/R5 which REVISED an earlier overclaim): this module owns
 * the schema/discovery capability PROJECTION for field, expand, and discovery
 * responses — deriving capability METADATA from a manifest stream schema + grant
 * inputs. It does NOT own the complete protocol/runtime implementation of field
 * types or aggregation operators: a genuinely NEW aggregation operator also
 * touches validation (connector-manifest-validation.ts) and execution
 * (records.js). What lands ENTIRELY here is a change to how
 * existing capabilities are PROJECTED into responses.
 *
 * Invariant: pure schema analysis — capability projection is centralised here.
 * No startServer-internal reach-back; no import from index.js.
 */

interface Schema {
  type?: string | string[];
  [key: string]: unknown;
}
interface ManifestStream {
  fields?: FieldDeclaration[];
  name: string;
  query?: {
    range_filters?: Record<string, string[]>;
    search?: { lexical_fields?: string[]; semantic_fields?: string[] };
    aggregations?: Record<string, boolean | string[]>;
    expand?: ExpandCapability[];
  };
  relationships?: Relationship[];
  schema?: { properties?: Record<string, Schema>; fields?: FieldDeclaration[] };
}
interface FieldDeclaration {
  name: string;
  semantic_class?: string;
  type: string;
}
interface Relationship {
  cardinality: string;
  foreign_key?: string;
  name: string;
  stream: string;
}
interface ExpandCapability {
  default_limit?: unknown;
  max_limit?: unknown;
  name: string;
}
interface StreamGrant {
  fields?: string[];
  filter_fields?: Record<string, FilterField>;
  grantStreams?: Array<{ name: string }>;
}
interface CapabilityContext {
  aggregations: Record<string, boolean | string[]>;
  fieldDeclarations: Map<string, string>;
  grantedFields: Set<string> | null;
  lexicalFields: Set<string>;
  rangeFilters: Record<string, string[]>;
  semanticFields: Set<string>;
}

function rangeOperatorsFor(rangeFilters: Record<string, string[]>, field: string): string[] | null {
  const operators = rangeFilters[field];
  return Array.isArray(operators) && operators.length > 0 ? operators : null;
}

function getNonNullSchemaTypes(schema: Schema | null | undefined): Set<string> {
  const rawType = schema?.type;
  if (!rawType) {
    return new Set();
  }
  const types = Array.isArray(rawType) ? rawType : [rawType];
  return new Set(types.filter((type) => type !== "null"));
}

function isExactFilterableSchema(schema: Schema): boolean {
  const types = getNonNullSchemaTypes(schema);
  if (types.size !== 1) {
    return false;
  }
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const type = [...types][0];
  return type !== undefined && ["boolean", "integer", "number", "string"].includes(type);
}

function buildFieldCapabilityFlag({
  declared,
  granted,
  operators = null,
}: {
  declared: boolean;
  granted: boolean;
  operators?: string[] | null | undefined;
}): Record<string, unknown> {
  const flag: Record<string, unknown> = {
    declared,
    usable: declared && granted,
  };
  if (operators) {
    flag.operators = operators;
  }
  if (declared && !granted) {
    flag.reason = "field_not_granted";
  }
  return flag;
}

function buildFieldAggregationCapabilities(
  aggregations: Record<string, boolean | string[]>,
  field: string,
  granted: boolean
): Record<string, unknown> {
  return {
    count_distinct: buildFieldCapabilityFlag({
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      declared: Array.isArray(aggregations?.count_distinct) && aggregations.count_distinct.includes(field),
      granted,
    }),
    group_by: buildFieldCapabilityFlag({
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      declared: Array.isArray(aggregations?.group_by) && aggregations.group_by.includes(field),
      granted,
    }),
    group_by_time: buildFieldCapabilityFlag({
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      declared: Array.isArray(aggregations?.group_by_time) && aggregations.group_by_time.includes(field),
      granted,
    }),
    max: buildFieldCapabilityFlag({
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      declared: Array.isArray(aggregations?.max) && aggregations.max.includes(field),
      granted,
    }),
    min: buildFieldCapabilityFlag({
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      declared: Array.isArray(aggregations?.min) && aggregations.min.includes(field),
      granted,
    }),
    sum: buildFieldCapabilityFlag({
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      declared: Array.isArray(aggregations?.sum) && aggregations.sum.includes(field),
      granted,
    }),
  };
}

// Build one `[field, capability]` field_capabilities entry. The six per-stream
// lookup structures the enclosing `.map` used to capture from its closure —
// grantedFields, rangeFilters, fieldDeclarations, lexicalFields, semanticFields,
// aggregations — are now an EXPLICIT `ctx` parameter (canon: hidden state →
// explicit), so this is a pure per-field projection: the grant decision, declared
// presentation type/role, and the exact/range/lexical/semantic/aggregation
// capability flags are all derived here byte-for-byte as before. Separated from the
// Object.entries traversal so the per-field shape has a single-entry surface.
// Filter capabilities come from the current declaration for an owner read,
// from the grant's frozen `filter_fields` for a 0.2.0 client grant, and are
// absent for any other client grant, whose reads reject filters.
type FilterCapabilitySource = "declared" | Record<string, FilterField> | null;

function buildFilterCapabilities(
  field: string,
  schema: Schema,
  rangeOperators: string[] | null,
  granted: boolean,
  source: FilterCapabilitySource
): Record<string, unknown> {
  if (source === null) {
    return {};
  }
  if (source === "declared") {
    return {
      exact_filter: buildFieldCapabilityFlag({ declared: isExactFilterableSchema(schema), granted }),
      range_filter: buildFieldCapabilityFlag({
        declared: Boolean(rangeOperators),
        granted,
        operators: rangeOperators || undefined,
      }),
    };
  }
  const frozen = Object.hasOwn(source, field) ? source[field] : undefined;
  return {
    ...(frozen ? { filter_type: frozen.type } : {}),
    exact_filter: buildFieldCapabilityFlag({ declared: Boolean(frozen), granted }),
    range_filter: buildFieldCapabilityFlag({
      declared: Boolean(frozen?.range.length),
      granted,
      operators: frozen?.range ?? [],
    }),
  };
}

function buildFieldCapabilityEntry(
  field: string,
  schema: Schema,
  ctx: CapabilityContext,
  filterSource: FilterCapabilitySource
): [string, Record<string, unknown>] {
  const { grantedFields, rangeFilters, fieldDeclarations, lexicalFields, semanticFields, aggregations } = ctx;
  const granted = !grantedFields || grantedFields.has(field);
  const rangeOperators = rangeOperatorsFor(rangeFilters, field);
  // Optional declared presentation type, sourced either from the JSON
  // Schema extension (`schema.properties[field].x_pdpp_type`) or from a
  // sandbox-shaped field declaration (`fields[]` or `schema.fields[]`,
  // with `{ name, type, semantic_class }`). Surfaced as an additive `type`
  // on the field_capabilities entry only; it does not influence any filter,
  // search, aggregation, grant, or retrieval decision below.
  const declaredType =
    schema &&
    typeof schema === "object" &&
    typeof schema.x_pdpp_type === "string" &&
    schema.x_pdpp_type.trim().length > 0
      ? schema.x_pdpp_type.trim()
      : fieldDeclarations.get(field) || null;
  const declaredRole =
    schema &&
    typeof schema === "object" &&
    typeof schema.x_pdpp_role === "string" &&
    schema.x_pdpp_role.trim().length > 0
      ? schema.x_pdpp_role.trim()
      : null;
  return [
    field,
    {
      ...(declaredType ? { type: declaredType } : {}),
      ...(typeof schema?.x_pdpp_currency === "string" ? {currency: schema.x_pdpp_currency} : {}),
      ...(typeof schema?.x_pdpp_currency_field === "string" ? {currency_field: schema.x_pdpp_currency_field} : {}),
      ...(declaredRole ? { role: declaredRole } : {}),
      aggregation: buildFieldAggregationCapabilities(aggregations, field, granted),
      granted,
      lexical_search: buildFieldCapabilityFlag({
        declared: lexicalFields.has(field),
        granted,
      }),
      schema,
      semantic_search: buildFieldCapabilityFlag({
        declared: semanticFields.has(field),
        granted,
      }),
      ...buildFilterCapabilities(field, schema, rangeOperators, granted, filterSource),
    },
  ];
}

export function buildFieldCapabilities(
  manifestStream: ManifestStream,
  streamGrant: StreamGrant | null = null
): Record<string, Record<string, unknown>> {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const properties = manifestStream?.schema?.properties || {};
  const fieldDeclarations = new Map();
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  for (const declarations of [manifestStream?.fields, manifestStream?.schema?.fields]) {
    if (!Array.isArray(declarations)) {
      continue;
    }
    for (const declaration of declarations) {
      if (
        declaration &&
        typeof declaration === "object" &&
        typeof declaration.name === "string" &&
        declaration.name.trim().length > 0 &&
        typeof declaration.type === "string" &&
        declaration.type.trim().length > 0
      ) {
        fieldDeclarations.set(declaration.name, declaration.type.trim());
      }
    }
  }
  const grantedFields =
    Array.isArray(streamGrant?.fields) && streamGrant.fields.length > 0 ? new Set(streamGrant.fields) : null;
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const rangeFilters = manifestStream?.query?.range_filters || {};
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const lexicalFields = new Set(manifestStream?.query?.search?.lexical_fields || []);
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const semanticFields = new Set(manifestStream?.query?.search?.semantic_fields || []);
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const aggregations = manifestStream?.query?.aggregations || {};

  const fieldCapabilityContext = {
    aggregations,
    fieldDeclarations,
    grantedFields,
    lexicalFields,
    rangeFilters,
    semanticFields,
  };
  const filterSource: FilterCapabilitySource = streamGrant === null ? "declared" : (streamGrant.filter_fields ?? null);
  return Object.fromEntries(
    Object.entries(properties).map(([field, schema]) =>
      buildFieldCapabilityEntry(field, schema, fieldCapabilityContext, filterSource)
    )
  );
}

// Emit one `expand_capabilities` entry per enabled parent-stream relation (a
// `query.expand[]` capability backed by a `relationships[]` declaration),
// including relations whose target stream is unreadable under the current
// request. Declared-but-unreadable relations stay visible with `usable: false`
// and a `reason` enum value so a console can tell "no relation declared" apart
// from "relation declared but not readable here".
//
// `manifestStreamNames`, when provided, is the set of streams the loaded
// manifest declares; a relation pointing at a stream outside that set is
// surfaced as `related_stream_unknown` rather than silently dropped.
// Reachability of one declared relation under the current request: `known` (its
// target stream is inside the loaded manifest) and `granted` (readable under the
// grant). Kept as an explicit, named fact so the entry-builder below reads as
// shape-assembly, not interleaved policy. `grantedStreams === null` means "no
// grant scoping in effect" (owner/unfiltered), so everything known is granted.
function resolveExpandRelationReachability(
  targetStream: string,
  grantedStreams: Set<string> | null,
  manifestStreamNames: Set<string> | null
): { known: boolean; granted: boolean; usable: boolean } {
  const known = !manifestStreamNames || manifestStreamNames.has(targetStream);
  const granted = known && (!grantedStreams || grantedStreams.has(targetStream));
  return { granted, known, usable: known && granted };
}

// Build one `expand_capabilities` entry from a declared `query.expand[]`
// capability and its backing relationship. The closure environment that used to
// be captured implicitly (the relationship map + the reachability sets) is now
// passed EXPLICITLY, so this is a pure function of its inputs. Returns null when
// no relationship backs the capability or its configured limits are
// invalid (the caller filters those out).
function buildExpandCapabilityEntry(
  capability: ExpandCapability,
  relationships: Map<string, Relationship>,
  grantedStreams: Set<string> | null,
  manifestStreamNames: Set<string> | null
): Record<string, unknown> | null {
  const relationship = relationships.get(capability.name);
  // A relation a read would reject for its configured limits is not offered.
  if (!relationship || resolveConfiguredExpandLimits(capability) === null) {
    return null;
  }
  const targetStream = relationship.stream;
  const { known, granted, usable } = resolveExpandRelationReachability(
    targetStream,
    grantedStreams,
    manifestStreamNames
  );
  const entry: Record<string, unknown> = {
    cardinality: relationship.cardinality,
    granted,
    name: capability.name,
    // `stream` (back-compat) and `target_stream` both name the related child
    // stream; the canonical, self-describing name is `target_stream`.
    stream: targetStream,
    target_stream: targetStream,
    usable,
  };
  if (relationship.foreign_key) {
    // The field on the child carrying the parent's key. `child_parent_key_field`
    // is the canonical name; `foreign_key` stays as a back-compat alias with
    // the identical value.
    entry.child_parent_key_field = relationship.foreign_key;
    entry.foreign_key = relationship.foreign_key;
  }
  if (capability.default_limit !== undefined) {
    entry.default_limit = capability.default_limit;
  }
  if (capability.max_limit !== undefined) {
    entry.max_limit = capability.max_limit;
  }
  if (!usable) {
    entry.reason = known ? "related_stream_not_granted" : "related_stream_unknown";
  }
  return entry;
}

// Emit one `expand_capabilities` entry per enabled parent-stream relation (a
// `query.expand[]` capability backed by a `relationships[]` declaration),
// including relations whose target stream is unreadable under the current
// request. Declared-but-unreadable relations stay visible with `usable: false`
// and a `reason` enum value so a console can tell "no relation declared" apart
// from "relation declared but not readable here".
//
// `manifestStreamNames`, when provided, is the set of streams the loaded
// manifest declares; a relation pointing at a stream outside that set is
// surfaced as `related_stream_unknown` rather than silently dropped.
export function buildExpandCapabilities(
  manifestStream: ManifestStream,
  streamGrant: StreamGrant | null = null,
  manifestStreamNames: Set<string> | null = null
): Record<string, unknown>[] {
  const relationships = new Map(
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    (manifestStream?.relationships || []).map((relationship) => [relationship.name, relationship])
  );
  const grantedStreams = Array.isArray(streamGrant?.grantStreams)
    ? new Set(streamGrant.grantStreams.map((stream) => stream.name))
    : null;

  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  return (manifestStream?.query?.expand || [])
    .map((capability) => buildExpandCapabilityEntry(capability, relationships, grantedStreams, manifestStreamNames))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
}

function buildDiscoveryUrl(path: string, connectorId: string | null = null): string {
  const connectorQuery = connectorId ? `?connector_id=${encodeURIComponent(connectorId)}` : "";
  return `${path}${connectorQuery}`;
}

export function buildStreamDiscoveryCapabilities({
  connectorId = null,
  stream,
}: {
  connectorId?: string | null;
  stream: ManifestStream;
}): Record<string, unknown> {
  const encodedStream = encodeURIComponent(stream.name);
  const fields = Object.keys(stream.schema?.properties ?? {});
  const rangeFilters = stream.query?.range_filters ?? {};
  const aggregations = stream.query?.aggregations ?? {};
  // Count is stream-wide; the remaining operators must map to a detailed field capability.
  const hasAggregations = aggregations.count === true || fields.some((field) =>
    Object.values(buildFieldAggregationCapabilities(aggregations, field, true)).some(
      (flag) => (flag as Record<string, unknown>).usable === true
    )
  );
  const hasExpand = Array.isArray(stream.query?.expand) &&
    buildExpandCapabilities(stream).some((entry) => entry.usable === true);

  return {
    aggregate: hasAggregations,
    aggregate_url: hasAggregations ? buildDiscoveryUrl(`/v1/streams/${encodedStream}/aggregate`, connectorId) : null,
    changes_since: true,
    exact_filters: true,
    expand: hasExpand,
    metadata_url: buildDiscoveryUrl(`/v1/streams/${encodedStream}`, connectorId),
    range_filters: fields.some((field) => rangeOperatorsFor(rangeFilters, field) !== null),
    records: true,
    records_url: buildDiscoveryUrl(`/v1/streams/${encodedStream}/records`, connectorId),
    stream_metadata: true,
  };
}

/** Authored placement, separate from grant and query capabilities. */
export function buildStreamDisplay(stream: { display?: unknown }) {
  const display = stream.display as { feed_role?: unknown; sensitive?: boolean } | undefined;
  const feed_role = parseFeedRole(display?.feed_role);
  const sensitive = display?.sensitive;
  return feed_role || sensitive !== undefined ? { ...(feed_role ? { feed_role } : {}), ...(sensitive !== undefined ? { sensitive } : {}) } : undefined;
}
