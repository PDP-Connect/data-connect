// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from "node:module";
import {
  type ResolvedGrant,
  type FilterField,
  ResolvedGrantSchema,
  type SelectionRequest,
  SelectionRequestSchema,
  type SourceDeclaration,
  validateResolvedGrantSemantics,
  validateSelectionRequestSemantics,
} from "@pdpp/reference-contract/public/source";
import { compareRecordBounds, passesGrantRecordConstraints, readBoundOfType } from "./record-filters.ts";
import { isCanonicalCompoundKey } from "./record-key.ts";
import { requireSourceDeclaration, snapshotSourceDeclaration } from "./source-declaration.ts";

type JsonObject = Record<string, unknown>;

export interface CoreSourceBinding {
  id: string;
  kind: "connector" | "provider_native";
}

export interface CoreSelectionMinimum {
  readonly fields?: readonly string[];
  readonly time_range?: { readonly since: string; readonly until: string };
}

export interface CoreStreamSelection {
  minimum?: CoreSelectionMinimum | undefined;
  fields?: string[] | undefined;
  instance_ids?: string[] | undefined;
  name: string;
  resources?: string[] | undefined;
  sort_field?: string | undefined;
  time_constraint?: { field: string; since?: string; type?: "date" | "date-time"; until?: string } | undefined;
  time_range?: { since?: string; until?: string } | undefined;
  view?: string | undefined;
}

export interface CoreSelection {
  grant_version?: "0.1.0" | "0.2.0";
  access_mode: string;
  purpose_code: string;
  purpose_description?: string | undefined;
  retention?: unknown | undefined;
  selection_preset?: string | undefined;
  streams?: CoreStreamSelection[] | undefined;
  type: string;
}

export interface RetainedCoreConsentSnapshot {
  declaration: SourceDeclaration;
  declaration_version: string;
  resolved_streams: CoreStreamSelection[];
  snapshot_version: "reference.source-declaration-snapshot.v1";
  source: CoreSourceBinding;
  source_sensitivity: string;
}

interface SchemaError {
  instancePath?: string;
  message?: string;
}

interface SchemaValidator {
  errors?: SchemaError[] | null;
  (value: unknown): boolean;
}

interface AjvInstance {
  compile: (schema: object) => SchemaValidator;
}

interface PrecollectedRecord {
  data: JsonObject;
  instance_id: string;
  key: string;
  stream: string;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    fail("Retained consent evidence must contain only JSON values");
  }
  return encoded;
}

const requireFromContract = createRequire(import.meta.resolve("@pdpp/reference-contract"));
const Ajv2020 = requireFromContract("ajv/dist/2020.js") as new (options?: JsonObject) => AjvInstance;
const addFormats = requireFromContract("ajv-formats") as (ajv: AjvInstance) => void;
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validateResolvedGrantSchema = ajv.compile(ResolvedGrantSchema);
const validateSelectionRequestSchema = ajv.compile(SelectionRequestSchema);

export class CoreSourceAuthorizationError extends Error {
  /**
   * Stream names implicated by this error, in structured form. Populated so
   * a client can act on the failure programmatically instead of parsing
   * `message` prose — e.g. the hosted MCP picker re-render or an
   * authorization_details retry that narrows to the streams that remain
   * resolvable.
   */
  readonly streams?: readonly string[];
  readonly code: "source.authorization_details_invalid" | "access_denied";

  constructor(
    message: string,
    streams?: readonly string[],
    code: "source.authorization_details_invalid" | "access_denied" = "source.authorization_details_invalid"
  ) {
    super(message);
    this.code = code;
    if (streams) {
      this.streams = streams;
    }
  }
}

/**
 * The app named no account and more than one is eligible. PDPP Core never reads that as all of them: the owner has to
 * choose one. A flow that cannot ask keeps the refusal this error carries.
 */
export class CoreAccountChoiceRequiredError extends CoreSourceAuthorizationError {
  readonly eligibleInstanceIds: readonly string[];

  constructor(message: string, streams: readonly string[], eligibleInstanceIds: readonly string[]) {
    super(message, streams);
    this.eligibleInstanceIds = eligibleInstanceIds;
  }
}

function fail(message: string, streams?: readonly string[]): never {
  throw new CoreSourceAuthorizationError(message, streams);
}

function cloneJson<T>(value: T): T {
  return structuredClone(value);
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

function hasExactKeys(value: unknown, expected: readonly string[]): boolean {
  if (!isObject(value)) {
    return false;
  }
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && wanted.every((key, index) => actual[index] === key);
}

function requireSourceBinding(value: unknown): CoreSourceBinding {
  if (!hasExactKeys(value, ["id", "kind"])) {
    fail("Source must include only kind and id");
  }
  const source = value as JsonObject;
  if (!isNonEmptyString(source.id) || (source.kind !== "connector" && source.kind !== "provider_native")) {
    fail("Source kind and id are invalid");
  }
  return { id: source.id, kind: source.kind };
}

function manifestStreams(declaration: SourceDeclaration): SourceDeclaration["streams"] {
  return declaration.streams;
}

function requiredFields(stream: SourceDeclaration["streams"][number]): string[] {
  const required = stream.schema.required ?? [];
  if (!(Array.isArray(required) && required.every(isNonEmptyString)) || new Set(required).size !== required.length) {
    fail(`Stream '${stream.name}' schema.required must contain unique field names`, [stream.name]);
  }
  return required;
}

export function coreSchemaRequiredFields(stream: SourceDeclaration["streams"][number]): string[] {
  return requiredFields(stream);
}

function includeRequiredFields(fields: string[], stream: SourceDeclaration["streams"][number]): string[] {
  return [...new Set([...fields, ...requiredFields(stream)])];
}

function resolveFields(
  request: CoreStreamSelection,
  stream: SourceDeclaration["streams"][number]
): Pick<CoreStreamSelection, "fields" | "view"> {
  if ((request.view === undefined) === (request.fields === undefined)) {
    fail(`Stream '${stream.name}' requires exactly one of fields or view`, [stream.name]);
  }
  if (request.view && request.fields) {
    fail(`Stream '${stream.name}' view and fields are mutually exclusive`, [stream.name]);
  }
  if (request.view) {
    const view = stream.views?.find((candidate) => candidate.id === request.view);
    if (!(view && isNonEmptyStringArray(view.fields))) {
      fail(`Unknown view '${request.view}' on stream '${stream.name}'`, [stream.name]);
    }
    return { fields: includeRequiredFields(view.fields, stream), view: request.view };
  }
  const properties = isObject(stream.schema.properties) ? stream.schema.properties : {};
  if (Array.isArray(request.fields) && request.fields.length === 1 && request.fields[0] === "*") {
    // JSONB does not preserve object-key insertion order. Field sets must
    // resolve identically after a pending snapshot round-trips through either
    // persistence backend.
    const fields = Object.keys(properties).sort();
    if (fields.length === 0) {
      fail(`Stream '${stream.name}' snapshot has no fields to authorize`, [stream.name]);
    }
    return { fields };
  }
  if (!(stream.selection.fields && isNonEmptyStringArray(request.fields))) {
    fail(`Stream '${stream.name}' does not support the requested field selection`, [stream.name]);
  }
  const unknown = request.fields.filter((field) => !Object.hasOwn(properties, field));
  if (unknown.length > 0) {
    fail(`Unknown fields on stream '${stream.name}': ${unknown.join(", ")}`, [stream.name]);
  }
  return { fields: includeRequiredFields(request.fields, stream) };
}

function resolveResources(
  resources: string[] | undefined,
  stream: SourceDeclaration["streams"][number]
): string[] | undefined {
  if (resources === undefined) {
    return;
  }
  if (
    !(stream.selection.resources && isNonEmptyStringArray(resources)) ||
    new Set(resources).size !== resources.length
  ) {
    fail(`Stream '${stream.name}' resources are not a supported unique non-empty selection`, [stream.name]);
  }
  if (stream.primary_key.length === 1) {
    return [...resources];
  }
  for (const resource of resources) {
    if (!isCanonicalCompoundKey(resource, stream.primary_key.length)) {
      fail(`Stream '${stream.name}' compound resource key has the wrong shape`, [stream.name]);
    }
  }
  return [...resources];
}


/**
 * Core: each bound has the type of the stream's `consent_time_field`, a
 * full-date for a `date` field and a date-time for a `date-time` field, and the
 * server never converts one into the other. The request schema accepts either
 * type; this is where it is held to the field's own.
 */
function requireBoundsOfFieldType(
  timeRange: NonNullable<CoreStreamSelection["time_range"]>,
  stream: SourceDeclaration["streams"][number]
): "date" | "date-time" {
  const fieldSchema = (stream.schema.properties as Record<string, { format?: string }> | undefined)?.[
    stream.consent_time_field as string
  ];
  // Fail closed: only a `date` or `date-time` field can carry a time_range. A missing field schema, a missing
  // format or any other format has no bound type to hold the request to.
  if (fieldSchema?.format !== "date" && fieldSchema?.format !== "date-time") {
    fail(
      `Stream '${stream.name}' time_range needs a consent_time_field of format date or date-time, and '${stream.consent_time_field}' declares neither`,
      [stream.name]
    );
  }
  const type = fieldSchema.format;
  const expected = type === "date" ? "full-date" : "date-time";
  for (const [name, bound] of [
    ["since", timeRange.since],
    ["until", timeRange.until],
  ] as const) {
    if (bound !== undefined && readBoundOfType(bound, type) === null) {
      fail(
        `Stream '${stream.name}' time_range.${name} must be a ${expected}, the type of its consent_time_field '${stream.consent_time_field}'`,
        [stream.name]
      );
    }
  }
  return type;
}

function resolveTimeConstraint(
  timeRange: CoreStreamSelection["time_range"],
  stream: SourceDeclaration["streams"][number]
): CoreStreamSelection["time_constraint"] {
  if (timeRange === undefined) {
    return;
  }
  if (!stream.consent_time_field) {
    fail(`Stream '${stream.name}' does not support time_range`, [stream.name]);
  }
  const type = requireBoundsOfFieldType(timeRange, stream);
  // Core: `since` must be before `until`; equal bounds select nothing.
  if (timeRange.since && timeRange.until && compareRecordBounds(timeRange.since, timeRange.until, type) !== -1) {
    fail(`Stream '${stream.name}' time_range.since must be before time_range.until`, [stream.name]);
  }
  return {
    field: stream.consent_time_field,
    type,
    ...(timeRange.since ? { since: timeRange.since } : {}),
    ...(timeRange.until ? { until: timeRange.until } : {}),
  };
}

/** Requirements on a retained stream, not the declaration's independently frozen schema floor. */
export function readCoreSelectionMinimum(value: unknown): CoreSelectionMinimum {
  if (!isObject(value) || Object.keys(value).length === 0 ||
    Object.keys(value).some((key) => key !== "fields" && key !== "time_range")) {
    fail("Stream minimum must contain fields or time_range and no other members");
  }
  const fields = value.fields;
  const bounds = value.time_range;
  if (Object.hasOwn(value, "fields") && (!isNonEmptyStringArray(fields) || new Set(fields).size !== fields.length ||
    fields.some((field) => field === "*"))) {
    fail("Stream minimum.fields must contain unique concrete field names");
  }
  if (Object.hasOwn(value, "time_range") &&
    (!hasExactKeys(bounds, ["since", "until"]) || !isObject(bounds) ||
      !isNonEmptyString(bounds.since) || !isNonEmptyString(bounds.until))) {
    fail("Stream minimum.time_range needs both since and until");
  }
  if (fields === undefined && bounds === undefined) fail("Stream minimum is empty");
  if (isObject(bounds) && isNonEmptyString(bounds.since) && isNonEmptyString(bounds.until) &&
    compareRecordBounds(bounds.since, bounds.until, "date") !== -1 &&
    compareRecordBounds(bounds.since, bounds.until, "date-time") !== -1) {
    fail("Stream minimum.time_range must have matching valid bounds with since before until");
  }
  return value as CoreSelectionMinimum;
}

export function meetsCoreSelectionMinimum(
  minimum: CoreSelectionMinimum,
  stream: Pick<CoreStreamSelection, "fields" | "time_constraint">,
  type?: "date" | "date-time"
): boolean {
  if (minimum.fields?.some((field) => !stream.fields?.includes(field))) return false;
  const window = minimum.time_range;
  if (!window) return true;
  const actual = stream.time_constraint;
  const boundType = actual?.type ?? type ?? (/^\d{4}-\d{2}-\d{2}$/u.test(window.since) ? "date" : "date-time");
  if (compareRecordBounds(window.since, window.until, boundType) !== -1) return false;
  const lower = actual?.since === undefined ? -1 : compareRecordBounds(actual.since, window.since, boundType);
  const upper = actual?.until === undefined ? 1 : compareRecordBounds(actual.until, window.until, boundType);
  return lower !== null && lower <= 0 && upper !== null && upper >= 0;
}

/** Freeze sort field at issuance: declared cursor_field only when date/date-time and granted. */
function resolveSortField(fields: readonly string[], stream: SourceDeclaration["streams"][number]): string | undefined {
  const cursor = (stream as { cursor_field?: unknown }).cursor_field;
  if (!isNonEmptyString(cursor) || !fields.includes(cursor)) return undefined;
  const format = (stream.schema.properties as Record<string, { format?: string }> | undefined)?.[cursor]?.format;
  return format === "date" || format === "date-time" ? cursor : undefined;
}

function projectResolvedStream(stream: CoreStreamSelection, requireInstances: boolean): CoreStreamSelection {
  if (!isNonEmptyString(stream.name) || stream.name === "*" || !isNonEmptyStringArray(stream.fields)) {
    fail("Resolved stream name and fields must be concrete and non-empty");
  }
  const instanceIds = stream.instance_ids ?? [];
  if (
    !Array.isArray(instanceIds) ||
    instanceIds.some((id) => !isNonEmptyString(id)) ||
    new Set(instanceIds).size !== instanceIds.length ||
    (requireInstances && instanceIds.length === 0)
  ) {
    fail(`Resolved stream '${stream.name}' has invalid instance_ids`);
  }
  if (stream.sort_field !== undefined && (!isNonEmptyString(stream.sort_field) || !stream.fields.includes(stream.sort_field))) {
    fail(`Resolved stream '${stream.name}' sort_field must be a granted field`);
  }
  return {
    fields: [...stream.fields],
    instance_ids: [...instanceIds],
    name: stream.name,
    ...(stream.resources ? { resources: cloneJson(stream.resources) } : {}),
    ...(stream.sort_field ? { sort_field: stream.sort_field } : {}),
    ...(stream.time_constraint ? { time_constraint: cloneJson(stream.time_constraint) } : {}),
  };
}

export function projectResolvedCoreGrantStream(stream: CoreStreamSelection): CoreStreamSelection {
  return projectResolvedStream(stream, true);
}

export function projectResolvedCoreGrantStreams(streams: CoreStreamSelection[]): CoreStreamSelection[] {
  return streams.map(projectResolvedCoreGrantStream);
}

export function resolveCoreSelection(
  selection: Pick<CoreSelection, "selection_preset" | "streams">,
  declarationInput: unknown
): CoreStreamSelection[] {
  const declaration = requireSourceDeclaration(declarationInput);
  let requests = selection.streams ?? [];
  if (selection.selection_preset) {
    const preset = declaration.selection_presets?.find((candidate) => candidate.id === selection.selection_preset);
    if (!preset) {
      fail(`Unknown selection_preset '${selection.selection_preset}'`);
    }
    requests = cloneJson(preset.streams) as CoreStreamSelection[];
  }
  if (requests.length === 1 && requests[0]?.name === "*") {
    // Core §6 wildcard note (spec-core.md "Note on wildcards") and §5 selection rules: the requested parameters apply to every expanded
    // stream and each expansion is validated like a concrete request, so a
    // stream that cannot honor a constraint rejects the request instead of
    // being silently broadened.
    const wildcard = requests[0];
    requests = manifestStreams(declaration).map((stream) => ({
      ...(wildcard.fields ? { fields: [...wildcard.fields] } : {}),
      ...(wildcard.instance_ids ? { instance_ids: [...wildcard.instance_ids] } : {}),
      ...(wildcard.minimum ? { minimum: cloneJson(wildcard.minimum) } : {}),
      name: stream.name,
      ...(wildcard.resources ? { resources: [...wildcard.resources] } : {}),
      ...(wildcard.time_range ? { time_range: { ...wildcard.time_range } } : {}),
      ...(wildcard.view ? { view: wildcard.view } : {}),
    }));
  }
  return requests.map((request) => {
    const stream = declaration.streams.find((candidate) => candidate.name === request.name);
    if (!stream) {
      fail(`Unknown stream: ${request.name}`);
    }
    const fields = resolveFields(request, stream);
    const instanceIds = request.instance_ids ?? [];
    if (instanceIds.some((id) => !isNonEmptyString(id)) || new Set(instanceIds).size !== instanceIds.length) {
      fail(`Stream '${stream.name}' instance_ids must be unique opaque handles`, [stream.name]);
    }
    const resources = resolveResources(request.resources, stream);
    const timeConstraint = resolveTimeConstraint(request.time_range, stream);
    const sortField = resolveSortField(fields.fields ?? [], stream);
    if (request.minimum !== undefined) {
      const minimum = readCoreSelectionMinimum(request.minimum);
      const minTime = minimum.time_range ? resolveTimeConstraint(minimum.time_range, stream) : undefined;
      if (!meetsCoreSelectionMinimum(minimum, { fields: fields.fields, time_constraint: timeConstraint }, minTime?.type)) {
        fail(`Stream '${stream.name}' minimum does not fit the requested selection`, [stream.name]);
      }
    }
    return projectResolvedStream(
      {
        ...fields,
        instance_ids: [...instanceIds],
        name: stream.name,
        ...(resources ? { resources } : {}),
        ...(sortField ? { sort_field: sortField } : {}),
        ...(timeConstraint ? { time_constraint: timeConstraint } : {}),
      },
      false
    );
  });
}

type CoreSelectionRequest = Omit<SelectionRequest, "streams"> & {
  readonly streams?: Array<NonNullable<SelectionRequest["streams"]>[number] & { readonly minimum?: CoreSelectionMinimum }>;
};

export function validateCoreSelectionRequest(value: unknown): CoreSelectionRequest {
  const candidate = cloneJson(value);
  const minima = new Map<number, CoreSelectionMinimum>();
  // Validate the newly standardized member, then use the existing pinned schema for every other field.
  if (isObject(candidate) && Array.isArray(candidate.streams)) {
    for (const [index, stream] of candidate.streams.entries()) {
      if (!isObject(stream)) continue;
      if (Object.hasOwn(stream, "fields") === Object.hasOwn(stream, "view")) {
        fail("Each stream request must contain exactly one of fields or view");
      }
      if (Object.hasOwn(stream, "minimum")) {
        const minimum = readCoreSelectionMinimum(stream.minimum);
        minima.set(index, minimum);
        delete stream.minimum;
      }
    }
  }
  // The pinned contract predates processing permissions. Empty is ordinary
  // access; every non-empty permission set is unsupported until a profile exists.
  if (isObject(candidate) && Object.hasOwn(candidate, "processing_permissions")) {
    if (!Array.isArray(candidate.processing_permissions) || candidate.processing_permissions.length !== 0) {
      fail("This server does not support processing permissions, including AI training");
    }
    delete candidate.processing_permissions;
  }
  if (isObject(candidate)) {
    // Core Appendix A purposes; any other code needs a description the owner can read (Core section 6).
    const appendixAPurposes = new Set([
      "https://pdpp.dev/purpose/personalization",
      "https://pdpp.dev/purpose/analytics",
      "https://pdpp.dev/purpose/export",
      "https://pdpp.dev/purpose/agent_context",
      "https://pdpp.dev/purpose/research",
    ]);
    if (
      typeof candidate.purpose_code === "string" &&
      !appendixAPurposes.has(candidate.purpose_code) &&
      !isNonEmptyString(candidate.purpose_description)
    ) {
      fail("purpose_description is required for a purpose_code outside Appendix A");
    }
    // Core section 7: retention.max_duration is PnD, n a positive whole number of days.
    if (
      isObject(candidate.retention) &&
      Object.hasOwn(candidate.retention, "max_duration") &&
      !(typeof candidate.retention.max_duration === "string" && /^P[1-9]\d*D$/.test(candidate.retention.max_duration))
    ) {
      fail("retention.max_duration must be PnD with n a positive whole number of days");
    }
  }
  if (!validateSelectionRequestSchema(candidate)) {
    const details = (validateSelectionRequestSchema.errors ?? [])
      .map((error) => `${error.instancePath || "/"} ${error.message || "is invalid"}`)
      .join("; ");
    fail(`Selection request is invalid: ${details}`);
  }
  const request = candidate as SelectionRequest;
  // Bound ordering is request grammar, independent of the source declaration.
  // Keep declaration-specific format checks in resolveTimeConstraint.
  for (const [index, stream] of (request.streams ?? []).entries()) {
    if (stream.fields && stream.fields.length > 1 && stream.fields.includes("*")) {
      fail('"*" must be the only entry in fields');
    }
    // Core "Selection request": record keys are only meaningful within one account.
    if (stream.resources && (stream.instance_ids?.length ?? 0) > 1) {
      fail("Stream resources need exactly one instance");
    }
    // A minimum period outside the requested period is wrong in itself, whatever the declaration says.
    const minimumRange = minima.get(index)?.time_range;
    if (minimumRange && stream.time_range &&
      !meetsCoreSelectionMinimum({ time_range: minimumRange }, { time_constraint: { field: "", ...stream.time_range } })) {
      fail("Stream minimum.time_range must lie inside the requested time_range");
    }
    const { since, until } = stream.time_range ?? {};
    if (since && until) {
      const comparison = compareRecordBounds(since, until, "date") ?? compareRecordBounds(since, until, "date-time");
      if (comparison !== null && comparison !== -1) {
        fail("Selection request semantics are invalid: source.selection.invalid_time_range (since must be before until)");
      };
    }
  }
  const semantic = validateSelectionRequestSemantics(request);
  if (!semantic.ok) {
    fail(`Selection request semantics are invalid: ${semantic.failures.map((item) => item.code).join(", ")}`);
  }
  return {
    ...request,
    ...(request.streams && { streams: request.streams.map((stream, index) => {
      const minimum = minima.get(index);
      return minimum === undefined ? stream : { ...stream, minimum };
    }) }),
  };
}

export function createRetainedCoreConsentSnapshot({
  declaration: declarationInput,
  selection,
  source,
  sourceSensitivity,
}: {
  declaration: unknown;
  selection: CoreSelection;
  source: unknown;
  sourceSensitivity: string;
}): RetainedCoreConsentSnapshot {
  const declaration = snapshotSourceDeclaration(declarationInput);
  const retainedSource = requireSourceBinding(source);
  if (declaration.source.id !== retainedSource.id || declaration.source.kind !== retainedSource.kind) {
    fail("SourceDeclaration does not match the requested source");
  }
  if (!isNonEmptyString(sourceSensitivity)) {
    fail("Source sensitivity is required for consent display");
  }
  return {
    declaration,
    declaration_version: declaration.declaration_version,
    resolved_streams: resolveCoreSelection(selection, declaration),
    snapshot_version: "reference.source-declaration-snapshot.v1",
    source: retainedSource,
    source_sensitivity: sourceSensitivity,
  };
}

export function readRetainedCoreConsentSnapshot({
  selection,
  snapshot: snapshotInput,
  source,
}: {
  selection: CoreSelection;
  snapshot: unknown;
  source: unknown;
}): RetainedCoreConsentSnapshot {
  if (!isObject(snapshotInput)) {
    fail("Pending consent declaration snapshot is missing");
  }
  if (
    !hasExactKeys(snapshotInput, [
      "declaration",
      "declaration_version",
      "resolved_streams",
      "snapshot_version",
      "source",
      "source_sensitivity",
    ])
  ) {
    fail("Pending consent declaration snapshot shape is unsupported");
  }
  const snapshot = snapshotInput as unknown as RetainedCoreConsentSnapshot;
  if (snapshot.snapshot_version !== "reference.source-declaration-snapshot.v1") {
    fail("Pending consent declaration snapshot version is unsupported");
  }
  if (!(Array.isArray(snapshot.resolved_streams) && isNonEmptyString(snapshot.source_sensitivity))) {
    fail("Pending consent resolved declaration snapshot is incomplete");
  }
  const declaration = requireSourceDeclaration(snapshot.declaration);
  const retainedSource = requireSourceBinding(snapshot.source);
  const requestSource = requireSourceBinding(source);
  if (
    retainedSource.id !== requestSource.id ||
    retainedSource.kind !== requestSource.kind ||
    declaration.source.id !== retainedSource.id ||
    declaration.source.kind !== retainedSource.kind
  ) {
    fail("Pending consent declaration snapshot source does not match the request");
  }
  if (snapshot.declaration_version !== declaration.declaration_version) {
    fail("Pending consent declaration snapshot metadata does not match its bytes");
  }
  const derivedStreams = resolveCoreSelection(selection, declaration);
  // A consent staged before `time_constraint.type` existed has none. The type comes only from the retained
  // declaration, so derive it for such a stream the same way the resolver does: a person who had the consent
  // page open across an upgrade can still finish approving. A retained type is never replaced; it is compared.
  const derivedTypes = new Map(derivedStreams.map((stream) => [stream.name, stream.time_constraint?.type]));
  const derivedSort = new Map(derivedStreams.map((stream) => [stream.name, stream.sort_field]));
  const retainedStreams = snapshot.resolved_streams.map((stream) => {
    let projected = projectResolvedStream(stream, false);
    const type = derivedTypes.get(projected.name);
    if (projected.time_constraint && projected.time_constraint.type === undefined && type) {
      projected = { ...projected, time_constraint: { ...projected.time_constraint, type } };
    }
    // Same upgrade bridge for sort_field staged before it existed; retained value never replaced.
    const sortField = derivedSort.get(projected.name);
    if (projected.sort_field === undefined && sortField) projected = { ...projected, sort_field: sortField };
    return projected;
  });
  if (canonicalJson(retainedStreams) !== canonicalJson(derivedStreams)) {
    fail("Resolved streams are not derivable from the retained declaration and request");
  }
  return cloneJson({
    ...snapshot,
    declaration,
    resolved_streams: retainedStreams,
    source: retainedSource,
  });
}

export function renderRetainedCoreConsent(args: Parameters<typeof readRetainedCoreConsentSnapshot>[0]) {
  const snapshot = readRetainedCoreConsentSnapshot(args);
  return {
    display: cloneJson(snapshot.declaration.display),
    resolvedStreams: cloneJson(snapshot.resolved_streams),
    source: cloneJson(snapshot.source),
  };
}

// Sentinel distinguishing "this stream has zero eligible instances, drop it"
// from every other outcome of resolving one stream's instance_ids.
const ZERO_ELIGIBLE_INSTANCES = Symbol("zero_eligible_instances");

export function resolveCoreEligibleInstanceIds({
  eligibleInstanceIdsByStream,
  streams,
  requireAllStreams = false,
}: {
  eligibleInstanceIdsByStream: Readonly<Record<string, readonly string[]>>;
  streams: CoreStreamSelection[];
  requireAllStreams?: boolean;
}): CoreStreamSelection[] {
  const droppedStreamNames: string[] = [];
  const resolved = streams.map((stream) => {
    const eligible = new Set(eligibleInstanceIdsByStream[stream.name] ?? []);
    const requested = stream.instance_ids ?? [];
    if (requested.length === 0) {
      // Zero eligible instances is not the same failure as genuine ambiguity
      // (eligible.size > 1, handled below — that case MUST keep failing: the
      // owner must disambiguate). Zero means no installed connector can serve
      // this stream at all, so it is dropped from the resolved set rather
      // than detonating authorization for every other requested stream.
      if (eligible.size === 0) {
        droppedStreamNames.push(stream.name);
        return ZERO_ELIGIBLE_INSTANCES;
      }
      if (eligible.size > 1) {
        throw new CoreAccountChoiceRequiredError(
          `Omitted instance_ids requires exactly one eligible instance for stream '${stream.name}', found ${eligible.size}`,
          [stream.name],
          [...eligible]
        );
      }
      return projectResolvedStream({ ...stream, instance_ids: [...eligible] }, true);
    }
    const unauthorized = requested.filter((instanceId) => !eligible.has(instanceId));
    if (unauthorized.length === requested.length) {
      droppedStreamNames.push(stream.name);
      return ZERO_ELIGIBLE_INSTANCES;
    }
    if (unauthorized.length > 0) {
      fail(`Stream '${stream.name}' requested an ineligible instance handle`, [stream.name]);
    }
    return projectResolvedStream(stream, true);
  });
  const kept = resolved.filter((entry): entry is CoreStreamSelection => entry !== ZERO_ELIGIBLE_INSTANCES);
  if (droppedStreamNames.length > 0 && (kept.length === 0 || requireAllStreams)) {
    throw new CoreSourceAuthorizationError(
      requireAllStreams
        ? "A reviewed data type has no eligible account. Review the request again."
        : `No eligible instance for any requested stream: ${droppedStreamNames.join(", ")}`,
      droppedStreamNames,
      "access_denied"
    );
  }
  return kept;
}

function freezeClientFilterFields(
  declaration: SourceDeclaration["streams"][number],
  fields: readonly string[]
): Record<string, FilterField> | undefined {
  const filterEntries: [string, FilterField][] = [];
  for (const field of fields) {
    const fieldSchema = (declaration.schema.properties as Record<string, unknown> | undefined)?.[field] as
      | { type?: string | string[]; format?: string }
      | undefined;
    const types = [
      ...new Set(
        (Array.isArray(fieldSchema?.type) ? fieldSchema.type : [fieldSchema?.type]).filter((type) => type !== "null")
      ),
    ];
    const [scalar] = types;
    if (types.length !== 1 || !["string", "integer", "number", "boolean"].includes(scalar ?? "")) {
      continue;
    }
    const filterType =
      scalar === "string" && (fieldSchema?.format === "date" || fieldSchema?.format === "date-time")
        ? fieldSchema.format
        : (scalar as FilterField["type"]);
    const range = ["integer", "number", "date", "date-time"].includes(filterType)
      ? ([...new Set(declaration.query?.range_filters?.[field] ?? [])] as FilterField["range"])
      : [];
    filterEntries.push([field, { range, type: filterType }]);
  }
  const filters = Object.fromEntries(filterEntries);
  return Object.keys(filters).length ? filters : undefined;
}

/**
 * Core "Grant" `required_fields`: the AS records the stream's schema-required set, taken from the declaration
 * retained at consent, in the issued StreamGrant, inside `fields`, and never changes it afterwards. An empty array is
 * a real value (an empty floor). Resolution already folds the set into `fields`, so a stream whose `fields` miss part
 * of it is refused here rather than widened.
 */
export function withFrozenRequiredFields(
  stream: CoreStreamSelection,
  declaration: SourceDeclaration["streams"][number] | undefined
): CoreStreamSelection & { required_fields: string[] } {
  if (!declaration) {
    fail(`Resolved stream '${stream.name}' is not in the retained declaration`, [stream.name]);
  }
  const required = [...requiredFields(declaration)];
  const granted = new Set(stream.fields ?? []);
  const missing = required.filter((field) => !granted.has(field));
  if (missing.length > 0) {
    fail(`Resolved stream '${stream.name}' fields omit its required fields: ${missing.join(", ")}`, [stream.name]);
  }
  // The approval-review contract omits derived sort_field; freeze it here from
  // the retained declaration and the already approved fields, never widen fields.
  const sortField = resolveSortField(stream.fields ?? [], declaration);
  if (stream.sort_field !== undefined && stream.sort_field !== sortField) {
    fail(`Resolved stream '${stream.name}' sort_field disagrees with the retained declaration`, [stream.name]);
  }
  return { ...stream, required_fields: required, ...(sortField ? { sort_field: sortField } : {}) };
}

export function materializeCoreResolvedGrant({
  accessMode,
  clientId,
  expiresAt,
  grantId,
  grantVersion,
  issuedAt,
  purposeCode,
  purposeDescription,
  resolvedStreams,
  retention,
  selectionPreset,
  snapshot,
  subjectId,
}: {
  accessMode: string;
  clientId: string;
  expiresAt: string | null;
  grantId: string;
  grantVersion?: "0.1.0" | "0.2.0" | undefined;
  issuedAt: string;
  purposeCode: string;
  purposeDescription?: string | undefined;
  resolvedStreams: CoreStreamSelection[];
  retention?: unknown | undefined;
  selectionPreset?: string | undefined;
  snapshot: RetainedCoreConsentSnapshot;
  subjectId: string;
}): ResolvedGrant {
  const candidate = {
    access_mode: accessMode,
    client: { client_id: clientId },
    // Absent-only expiry: a grant with no expiry omits the field entirely
    // rather than carrying an explicit `null` (spec-core.md, Grant fields).
    ...(expiresAt === null || expiresAt === undefined ? {} : { expires_at: expiresAt }),
    grant_id: grantId,
    issued_at: issuedAt,
    purpose_code: purposeCode,
    ...(purposeDescription ? { purpose_description: purposeDescription } : {}),
    ...(retention ? { retention } : {}),
    ...(selectionPreset ? { selection_preset: selectionPreset } : {}),
    source: cloneJson(snapshot.source),
    source_declaration: { version: snapshot.declaration_version },
    streams: resolvedStreams.map((stream) => {
      const declaration = snapshot.declaration.streams.find((entry) => entry.name === stream.name);
      const projected = withFrozenRequiredFields(projectResolvedStream(stream, true), declaration);
      if (grantVersion !== "0.2.0") {
        return projected;
      }
      const filters = declaration ? freezeClientFilterFields(declaration, projected.fields ?? []) : undefined;
      return filters ? { ...projected, filter_fields: filters } : projected;
    }),
    subject: { id: subjectId },
    version: grantVersion === "0.2.0" ? ("0.2.0" as const) : ("0.1.0" as const),
  };
  return parseCoreResolvedGrant(candidate);
}

/**
 * Normalize a legacy explicit-null `expires_at` to the absent-only form.
 *
 * `expires_at` is absent-only: a grant with no expiry omits the field. Grants
 * issued before that normalization persisted an explicit `"expires_at": null`
 * in `grants.grant_json`, and those blobs are re-parsed on every read. Dropping
 * the member here — rather than rejecting it — keeps already-issued grants
 * readable while giving every caller downstream the single terminal shape.
 * `null` and absent already mean the same thing (no expiry), so this is a
 * representation change, not an authorization change.
 *
 * Exported because `grants.grant_json` is not the only durable home of a
 * resolved grant: `agent_connect_attempts` keeps its own `grant_json` and a
 * second copy nested in `response_json.grant`. Those blobs are legacy/partial
 * and cannot be round-tripped through `parseCoreResolvedGrant` (they would
 * fail full schema validation and break redemption), so the agent-connect
 * read path applies THIS rule directly. One exported normalizer keeps a single
 * authority for the representation instead of a second, drifting copy.
 */
export function normalizeAbsentOnlyExpiry(candidate: unknown): unknown {
  if (isObject(candidate) && "expires_at" in candidate && candidate.expires_at === null) {
    const { expires_at: _legacyNull, ...rest } = candidate;
    return rest;
  }
  return candidate;
}

/**
 * Parse the closed Source resolved-grant contract used by every binding.
 *
 * TOLERANT BY DESIGN, AND PERSISTED-STATE ONLY. This function deliberately
 * accepts one shape the current JSON Schema rejects: a legacy explicit
 * `"expires_at": null`. It drops that member (see `normalizeAbsentOnlyExpiry`)
 * BEFORE running the validator, so a grant blob written before the absent-only
 * normalization still parses.
 *
 * That tolerance is a persistence-compatibility bridge, NOT a wire contract.
 * The current wire contract is the JSON Schema, which rejects explicit null.
 * Nothing here licenses accepting an explicit null from a peer.
 *
 * Every current call site honours that restriction, which is what makes the
 * looser shape safe to keep here for now:
 *
 *   - `source-approved-authorization.ts` parses a grant read back from
 *     durable storage;
 *   - `source-introspection-context.ts` parses a grant this process just
 *     reconstructed field-by-field in `resolvedGrantInput()`, which omits
 *     `expires_at` rather than emitting null, and thereafter re-parses only
 *     that already-normalized internal object.
 *
 * No path feeds newly received, untrusted peer JSON straight into this
 * function. Keep it that way: if such a caller is ever added, it must NOT
 * inherit this tolerance.
 *
 * FOLLOW-UP (review of #242, "Optional parser-boundary refinement"): the
 * stronger terminal design splits this into two named boundaries --
 *
 *     parseCurrentResolvedGrant()
 *       - strict current schema
 *       - explicit null rejected
 *
 *     parseLegacyPersistedResolvedGrant()
 *       - permits only documented legacy deviations
 *       - normalizes
 *       - records migration/evidence
 *       - never used for new untrusted wire input
 *
 * That split does not block #242 because the call sites above are verified to
 * use the tolerant parser only for persisted/internal data. This comment is
 * the documented restriction the review asked for, so the migration exception
 * does not silently become permanent protocol acceptance.
 */
export type CoreResolvedGrant = Omit<ResolvedGrant, "streams"> & {
  streams: Array<ResolvedGrant["streams"][number] & { sort_field?: string }>;
};

export function parseCoreResolvedGrant(value: unknown): CoreResolvedGrant {
  const candidate = normalizeAbsentOnlyExpiry(cloneJson(value));
  // Pinned contract schema is closed and predates sort_field (like minimum):
  // validate locally, strip before schema, reattach after.
  const sortFields = new Map<number, string>();
  if (isObject(candidate) && Array.isArray(candidate.streams)) {
    for (const [index, stream] of candidate.streams.entries()) {
      if (!isObject(stream) || !Object.hasOwn(stream, "sort_field")) continue;
      if (!isNonEmptyString(stream.sort_field) || !Array.isArray(stream.fields) || !stream.fields.includes(stream.sort_field)) {
        fail("Resolved grant stream sort_field must be a granted field");
      }
      sortFields.set(index, stream.sort_field);
      delete stream.sort_field;
    }
  }
  if (!validateResolvedGrantSchema(candidate)) {
    const details = (validateResolvedGrantSchema.errors ?? [])
      .map((error) => `${error.instancePath || "/"} ${error.message || "is invalid"}`)
      .join("; ");
    fail(`Resolved grant is invalid: ${details}`);
  }
  const grant = candidate as ResolvedGrant;
  const semantic = validateResolvedGrantSemantics(grant);
  if (!semantic.ok) {
    fail(`Resolved grant semantics are invalid: ${semantic.failures.map((item) => item.code).join(", ")}`);
  }
  return {
    ...grant,
    streams: grant.streams.map((stream, index) => {
      const sortField = sortFields.get(index);
      return sortField === undefined ? stream : { ...stream, sort_field: sortField };
    }),
  };
}

export function servePrecollectedCoreRecords({
  grant,
  instanceId,
  records,
  stream,
}: {
  grant: ResolvedGrant;
  instanceId: string;
  records: PrecollectedRecord[];
  stream: string;
}): Array<{ data: JsonObject; key: string; stream: string }> {
  const streamGrant = grant.streams.find((entry) => entry.name === stream);
  if (!streamGrant?.instance_ids.includes(instanceId)) {
    fail(`Stream '${stream}' is not authorized for instance '${instanceId}'`);
  }
  return records
    .filter(
      (record) =>
        record.stream === stream &&
        record.instance_id === instanceId &&
        passesGrantRecordConstraints(record.data, record.key, streamGrant, {})
    )
    .map((record) => ({
      data: Object.fromEntries(
        streamGrant.fields.filter((field) => field in record.data).map((field) => [field, record.data[field]])
      ),
      key: record.key,
      stream: record.stream,
    }));
}
