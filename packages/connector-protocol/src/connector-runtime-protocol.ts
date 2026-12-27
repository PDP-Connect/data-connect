// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Protocol message types for the PDPP connector runtime.
 *
 * This module is the no-Playwright slice of `connector-runtime.ts`. It owns
 * the START/RECORD/STATE/SKIP_RESULT/PROGRESS/DETAIL_GAP/DONE message shapes
 * so the local collector runner, the device-exporter ingest envelope, the
 * scope filters, and filesystem-class connectors can import them without
 * pulling the browser-bound full runtime.
 *
 * `connector-runtime.ts` re-exports every type from this file so existing
 * import sites keep working. New runner-side code SHOULD import from this
 * module directly.
 *
 * Boundary: this file MUST NOT import `playwright`, `patchright`, or any
 * other browser/runtime-only dependency, even as `import type`. The published
 * `@pdpp/local-collector` build runs a grep gate against the artifact to
 * enforce that invariant.
 */

// ─── Protocol message shapes ────────────────────────────────────────────

/** Wire version whose additions require a coordinated runtime rollout. */
export const CONNECTOR_PROTOCOL_VERSION = "0.0.3" as const;

/** Maximum bytes in a host-mediated connector blob. */
export const HOST_BLOB_MAX_BYTES = 33_554_432;

/** Capability required by a connector that emits BLOB. */
export const HOST_BLOB_CAPABILITY = "BLOB" as const;

/** A closed spool file committed by the host before its matching RECORD. */
export interface HostBlobMessage {
  file: string;
  /** Same scalar or ordered compound key as the immediately following RECORD. */
  key: string | readonly string[];
  mime_type: "application/json";
  sha256: string;
  size_bytes: number;
  stream: string;
  type: "BLOB";
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const SPOOL_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** Order strings by UTF-16 code unit, the order a bare sort() uses. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/** Validate an untrusted BLOB event before resolving a path or reading bytes. */
export function validateHostBlobMessage(value: unknown): asserts value is HostBlobMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Connector emitted invalid BLOB message");
  }
  const message = value as Record<string, unknown>;
  const fields = Object.keys(message).sort(compareCodeUnits);
  const expected = ["file", "key", "mime_type", "sha256", "size_bytes", "stream", "type"].sort(compareCodeUnits);
  if (
    fields.length !== expected.length ||
    fields.some((field, index) => field !== expected[index]) ||
    message.type !== "BLOB" ||
    typeof message.stream !== "string" ||
    message.stream.length === 0 ||
    !isRecordKey(message.key) ||
    typeof message.file !== "string" ||
    message.file.length > 128 ||
    !SPOOL_BASENAME_RE.test(message.file) ||
    message.file.includes("..") ||
    message.mime_type !== "application/json" ||
    !Number.isSafeInteger(message.size_bytes) ||
    (message.size_bytes as number) <= 0 ||
    (message.size_bytes as number) > HOST_BLOB_MAX_BYTES ||
    typeof message.sha256 !== "string" ||
    !SHA256_HEX_RE.test(message.sha256)
  ) {
    throw new Error("Connector emitted invalid BLOB message");
  }
}

/** Scalar and compound keys are distinct; compound member order is significant. */
export function recordKeysEqual(left: string | readonly string[], right: string | readonly string[]): boolean {
  if (typeof left === "string" || typeof right === "string") {
    return left === right;
  }
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

function isRecordKey(value: unknown): value is string | readonly string[] {
  return typeof value === "string"
    ? value.length > 0
    : Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string" && part.length > 0);
}

/** Capability required by a connector that emits STREAM_EVIDENCE. */
export const STREAM_EVIDENCE_CAPABILITY = "STREAM_EVIDENCE" as const;

/**
 * DETAIL_COVERAGE key sets. A host lists it in START when it accepts
 * `empty_keys` and `unchanged_keys`. A connector declares it in its manifest
 * `protocol_capabilities` to opt into evidence-based crediting of
 * `hydrated_keys` (see {@link DetailCoverageMessage.hydrated_keys}).
 * Collection Profile 0.2.0, Section 3.4. It is the one advisory capability:
 * a runtime that does not advertise it still starts a connector that declares
 * it, and that connector reports those keys in `hydrated_keys`.
 */
export const DETAIL_COVERAGE_KEY_SETS_CAPABILITY = "DETAIL_COVERAGE_KEY_SETS" as const;

/** Capability required by a connector that emits OBSERVATION (Collection Profile 0.2.0, Section 5.10). */
export const OBSERVATION_CAPABILITY = "OBSERVATION" as const;

/** Optional store collection evidence a connector may request for a run. */
export const RUN_COVERAGE_V1_CAPABILITY = "RUN_COVERAGE_V1" as const;

/**
 * A host lists it in START when it applies `only_if_absent`, `missing_fields` and `replaced_by` on a RECORD. A connector
 * sends those fields only to such a host: another one drops them, and would store the incomplete copy over the whole one.
 *
 * Only a host where one store decides for all writers may list it. Where every device decides for itself and the newest
 * copy wins (Personal Server), a device that has not received the whole record yet would store the incomplete one, and
 * that one would then win on every device.
 */
export const CONDITIONAL_RECORDS_CAPABILITY = "CONDITIONAL_RECORDS" as const;

/** Protocol capabilities that can be advertised by a connector or runtime. */
export type ConnectorProtocolCapability =
  | typeof STREAM_EVIDENCE_CAPABILITY
  | typeof HOST_BLOB_CAPABILITY
  | typeof DETAIL_COVERAGE_KEY_SETS_CAPABILITY
  | typeof OBSERVATION_CAPABILITY
  | typeof RUN_COVERAGE_V1_CAPABILITY
  | typeof CONDITIONAL_RECORDS_CAPABILITY;

/**
 * The closed, exhaustive list backing {@link ConnectorProtocolCapability} at
 * runtime. This is the ONE place the vocabulary is authored — every
 * untyped boundary (JSON-deserialized connector definitions, the generated
 * snapshot, the pre-spawn placement gate) MUST call
 * {@link isConnectorProtocolCapabilityArray} rather than re-deriving its own
 * copy of the allowed values, so a new capability is added here once and
 * every boundary picks it up.
 */
export const CONNECTOR_PROTOCOL_CAPABILITIES: readonly ConnectorProtocolCapability[] = [
  STREAM_EVIDENCE_CAPABILITY,
  HOST_BLOB_CAPABILITY,
  DETAIL_COVERAGE_KEY_SETS_CAPABILITY,
  OBSERVATION_CAPABILITY,
  RUN_COVERAGE_V1_CAPABILITY,
  CONDITIONAL_RECORDS_CAPABILITY,
];

/**
 * Capabilities a runtime need not advertise to start a connector that
 * declares them. RUN_COVERAGE_V1 is an elective extension: a runtime that
 * does not support it starts the connector without requesting or recording
 * store evidence. DETAIL_COVERAGE_KEY_SETS has the same non-blocking spawn
 * rule under Collection Profile Section 3.4. Every other declared capability
 * is required.
 */
export const ELECTIVE_CONNECTOR_PROTOCOL_CAPABILITIES: readonly ConnectorProtocolCapability[] = [
  DETAIL_COVERAGE_KEY_SETS_CAPABILITY,
  RUN_COVERAGE_V1_CAPABILITY,
  CONDITIONAL_RECORDS_CAPABILITY,
];

function isConnectorProtocolCapability(value: unknown): value is ConnectorProtocolCapability {
  return (CONNECTOR_PROTOCOL_CAPABILITIES as readonly unknown[]).includes(value);
}

/**
 * True only when `value` is an array whose every element is an allowed
 * {@link ConnectorProtocolCapability} value. Rejects a non-array outright
 * (`null`, an object, a string) and rejects an array containing ANY
 * disallowed member — a forged string (`"FORGED"`), `null`, an object, or a
 * mix of one valid and one invalid entry all fail this check. There is no
 * partial acceptance: a single bad member invalidates the whole array,
 * because a connector's declared capability list is an all-or-nothing
 * contract with the runtime, not a best-effort filter.
 */
export function isConnectorProtocolCapabilityArray(value: unknown): value is readonly ConnectorProtocolCapability[] {
  return Array.isArray(value) && value.every(isConnectorProtocolCapability);
}

/**
 * The declared capabilities a runtime that advertises `advertised` cannot
 * satisfy, in declaration order. An elective capability is never in the
 * result. A runtime MUST NOT start a connector for which this is non-empty
 * (Collection Profile Sections 3.4 and 4).
 */
export function unsupportedRequiredProtocolCapabilities(
  declared: readonly ConnectorProtocolCapability[],
  advertised: Iterable<ConnectorProtocolCapability>
): ConnectorProtocolCapability[] {
  const supported = new Set<ConnectorProtocolCapability>(advertised);
  return declared.filter(
    (capability) => !(supported.has(capability) || ELECTIVE_CONNECTOR_PROTOCOL_CAPABILITIES.includes(capability))
  );
}

/**
 * Collection Profile versions a manifest `protocol_version` may name
 * (Collection Profile Sections 3.1 and 8). This is the base profile version. It is
 * independent of {@link CONNECTOR_PROTOCOL_VERSION} and of the Core
 * SourceDeclaration `protocol_version`, which Core fixes at 0.1.0.
 */
export const COLLECTION_PROFILE_VERSIONS = ["0.1.0", "0.2.0"] as const;

/** Capabilities that Collection Profile 0.2.0 adds (Section 8). */
const PROFILE_0_2_0_CAPABILITIES: readonly ConnectorProtocolCapability[] = [
  DETAIL_COVERAGE_KEY_SETS_CAPABILITY,
  OBSERVATION_CAPABILITY,
];

/**
 * Why a manifest's `protocol_version` and `protocol_capabilities` are not a
 * valid Collection Profile declaration, or null when they are. An absent
 * (`undefined`) capability list declares none. The version must be one of
 * {@link COLLECTION_PROFILE_VERSIONS}, every capability name must be known,
 * and a manifest that declares a capability added in 0.2.0 must use that
 * profile version or later (Section 3.1). RUN_COVERAGE_V1 is an optional
 * extension independent of the base profile version. A manifest that declares
 * `coverage_stores` must also declare RUN_COVERAGE_V1.
 */
export function collectionProfileDeclarationError(
  protocolVersion: unknown,
  protocolCapabilities: unknown,
  coverageStoresDeclared = false
): string | null {
  return (
    collectionProfileDeclarationProblem(protocolVersion, protocolCapabilities, coverageStoresDeclared)?.message ?? null
  );
}

/**
 * Which side a declaration problem is on. `unsupported`: the connector names a version or capability this runtime
 * does not have, so a newer runtime may take it. `faulty`: the declaration contradicts itself or is malformed, so
 * no runtime version fixes it, only a fixed connector.
 */
export type CollectionProfileProblemKind = "unsupported" | "faulty";

export interface CollectionProfileProblem {
  kind: CollectionProfileProblemKind;
  message: string;
}

/** A capability list that is not an array of known names: unknown names are `unsupported`, any other shape is `faulty`. */
export function capabilityListProblem(declared: unknown): CollectionProfileProblem | null {
  if (isConnectorProtocolCapabilityArray(declared)) {
    return null;
  }
  const names = Array.isArray(declared) && declared.every((entry) => typeof entry === "string");
  return {
    kind: names ? "unsupported" : "faulty",
    message: "protocol_capabilities must be an array of known capability names",
  };
}

/** {@link collectionProfileDeclarationError} with the side the problem is on. */
export function collectionProfileDeclarationProblem(
  protocolVersion: unknown,
  protocolCapabilities: unknown,
  coverageStoresDeclared = false
): CollectionProfileProblem | null {
  if (!(COLLECTION_PROFILE_VERSIONS as readonly unknown[]).includes(protocolVersion)) {
    return {
      kind: "unsupported",
      message: `protocol_version must be one of ${COLLECTION_PROFILE_VERSIONS.join(", ")}, received ${String(protocolVersion)}`,
    };
  }
  const declared = protocolCapabilities === undefined ? [] : protocolCapabilities;
  const listProblem = capabilityListProblem(declared);
  if (listProblem !== null) {
    return listProblem;
  }
  const known = declared as readonly ConnectorProtocolCapability[];
  const profile020Only = known.filter((capability) => PROFILE_0_2_0_CAPABILITIES.includes(capability));
  if (protocolVersion === "0.1.0" && profile020Only.length > 0) {
    return {
      kind: "faulty",
      message: `protocol_capabilities ${profile020Only.join(", ")} require protocol_version 0.2.0`,
    };
  }
  if (coverageStoresDeclared && !known.includes(RUN_COVERAGE_V1_CAPABILITY)) {
    return { kind: "faulty", message: "coverage_stores requires protocol_capabilities RUN_COVERAGE_V1" };
  }
  return null;
}

/** Largest integer a conformant `STREAM_EVIDENCE` count field may carry. */
const STREAM_EVIDENCE_MAX_COUNT = Number.MAX_SAFE_INTEGER;

/** The disjoint outcome partition over a `STREAM_EVIDENCE` message's `considered` keys. */
export interface StreamEvidenceOutcomes {
  emitted: number;
  gapped: number;
  unaccounted: number;
  unchanged: number;
}

function isBoundedNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= STREAM_EVIDENCE_MAX_COUNT;
}

/**
 * Validates an untyped, JSON-deserialized `STREAM_EVIDENCE` payload at the
 * wire boundary — the point where a connector's child-process stdout line has
 * just been `JSON.parse`d and cast to {@link EmittedMessage} with no runtime
 * check. Throws (fail closed) unless every count field is a non-negative safe
 * integer no greater than `Number.MAX_SAFE_INTEGER` AND
 * `outcomes.emitted + outcomes.unchanged + outcomes.gapped +
 * outcomes.unaccounted` equals `considered` exactly. This is the sum-check a
 * caller MUST run before trusting a connector-declared `STREAM_EVIDENCE`
 * message's counts for anything — the type system alone cannot enforce it
 * because the value arrives as `unknown` JSON, not a constructed object.
 */
export function validateStreamEvidenceCounts(
  value: unknown
): asserts value is { considered: number; outcomes: StreamEvidenceOutcomes } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Connector emitted invalid STREAM_EVIDENCE counts");
  }
  const message = value as Record<string, unknown>;
  const { outcomes } = message;
  if (typeof outcomes !== "object" || outcomes === null || Array.isArray(outcomes)) {
    throw new Error("Connector emitted invalid STREAM_EVIDENCE counts");
  }
  const { emitted, unchanged, gapped, unaccounted } = outcomes as Record<string, unknown>;
  if (
    ![
      isBoundedNonNegativeInteger(message.considered),
      isBoundedNonNegativeInteger(emitted),
      isBoundedNonNegativeInteger(unchanged),
      isBoundedNonNegativeInteger(gapped),
      isBoundedNonNegativeInteger(unaccounted),
    ].every(Boolean)
  ) {
    throw new Error("Connector emitted invalid STREAM_EVIDENCE counts");
  }
  const sum = (emitted as number) + (unchanged as number) + (gapped as number) + (unaccounted as number);
  if (sum !== message.considered) {
    throw new Error("Connector emitted invalid STREAM_EVIDENCE counts");
  }
}

/** A single record passing through emit / emitRecord. */
export interface RecordData {
  id?: string | number | null;
  [field: string]: unknown;
}

export interface StreamScope {
  name: string;
  resources?: readonly string[];
  time_range?: {
    since?: string;
    until?: string;
  };
  [extra: string]: unknown;
}

export interface StartMessage {
  /**
   * RI's own full-refresh-vs-incremental intent for this run, already sent on
   * the wire today (`reference-implementation/runtime/index.ts` START build)
   * but never previously parsed on the connector-runtime side. `"full_refresh"`
   * is an explicit owner/operator signal that a connector's own incremental
   * bookkeeping (checkpoints, anchors, frontiers) should be bypassed for this
   * run and the source walked to its natural end — the connector-local repair
   * path for state that only a full re-walk can recover (e.g. a mutable field
   * that changed further back than any per-record change-detection window
   * would otherwise re-visit). Absent is treated as `"incremental"` for
   * backward compatibility with connectors/tests that predate this field.
   */
  collection_mode?: "full_refresh" | "incremental";
  /** Canonical boundary fingerprint that a terminal coverage verdict must echo. */
  collection_scope?: string;
  /** The owner's confirmed settings for this source. Absent: none, so the connector's own defaults apply. */
  connector_options?: Readonly<Record<string, unknown>>;
  /** The DETAIL_GAP reasons this host keeps. Absent: an older host, which keeps the ones it knew before this field. */
  detail_gap_reasons?: readonly string[];
  detail_gaps?: readonly DetailGapStartEntry[];
  /**
   * The host advertises the protocol capabilities it implements. Absent means
   * none (an older host). A connector MUST NOT emit empty_keys/unchanged_keys
   * unless START lists DETAIL_COVERAGE_KEY_SETS, and must otherwise keep its
   * previous coverage behavior.
   */
  protocol_capabilities?: readonly ConnectorProtocolCapability[];
  /**
   * SLVP-ideal §4.3 recovery-only launch mode. When true, the connector drains
   * pending non-source-pressure detail gaps and MUST NOT perform the forward
   * walk or new list-phase fetches — the source-pressure cooldown is deferring
   * new source-touching work. Absent/false = an ordinary full run.
   */
  recovery_only?: boolean;
  /** Optional negotiated store collection evidence, independent of protocol_version. */
  run_coverage_version?: 1;
  scope: { streams: readonly StreamScope[] };
  state?: Record<string, unknown>;
  streamsToBackfill?: readonly string[];
  type: "START";
}

export interface DetailGapStartEntry {
  detail_locator?: {
    kind?: string;
    [field: string]: unknown;
  } | null;
  gap_id: string;
  /** Opaque, run-owned token required when settling a served recovery lease. */
  lease_id?: string;
  /** Checkpoint-owning parent retained from the durable gap, when declared. */
  parent_stream?: string | null;
  record_key?: string | number | null;
  reference_only?: true;
  status: "pending";
  stream: string;
}

export interface DetailGapsPageRequestMessage {
  max_bytes?: number;
  reference_only: true;
  request_id: string;
  streams?: readonly string[];
  type: "DETAIL_GAPS_PAGE_REQUEST";
}

export interface DetailGapsPageResponse {
  detail_gaps: readonly DetailGapStartEntry[];
  reference_only: true;
  request_id: string;
  type: "DETAIL_GAPS_PAGE_RESPONSE";
}

export interface InteractionResponse {
  data?: Record<string, string>;
  error?: { message: string };
  request_id: string;
  status: "success" | "cancelled" | "error";
  type: "INTERACTION_RESPONSE";
  value?: string;
}

export type InteractionKind = "credentials" | "otp" | "manual_action";

export type AssistanceProgressPosture = "running" | "blocked" | "waiting_retry";
export type AssistanceOwnerAction = "none" | "act_elsewhere" | "provide_value" | "operate_attachment";
export type AssistanceResponseContract = "none";
export type AssistanceSensitivity = "none" | "non_secret" | "secret";
export type AssistanceAttachmentKind = "browser_surface" | "url" | "qr" | "file" | "fixture";
export type AssistanceCompletionStatus = "cancelled" | "escalated" | "resolved" | "timed_out";

export interface AssistanceAttachment {
  kind: AssistanceAttachmentKind;
  label?: string;
  ref?: string;
  role?: string;
}

export interface AssistanceRequest {
  assistance_request_id?: string;
  attachments?: AssistanceAttachment[];
  input_schema?: Record<string, unknown>;
  message: string;
  owner_action: AssistanceOwnerAction;
  progress_posture: AssistanceProgressPosture;
  response_contract: AssistanceResponseContract;
  sensitivity?: AssistanceSensitivity;
  timeout_seconds?: number;
}

export interface AssistanceCompletion {
  assistance_request_id: string;
  message?: string;
  status: AssistanceCompletionStatus;
}

/**
 * Pre-redacted source-pressure diagnostic carried on a `DETAIL_GAP`'s `detail`
 * and `last_error`. It MUST carry only safe, bounded fields (endpoint route,
 * method, error class, optional status/retry-after metadata) — never bearer tokens,
 * cookies, secret-bearing URLs, request bodies, or raw payloads. The
 * attempt/max-attempt budget is internal and SHOULD be stripped before the gap
 * is deferred (see the connector source-pressure defer paths).
 */
export interface DetailGapNetworkPressure {
  attempt?: number;
  endpoint_route: string;
  error_class: string;
  max_attempts?: number;
  method: string;
  retry_after_ms?: number;
  safe_headers?: Record<string, string | number>;
  status?: number;
}

/** Portable reasons for a retryable `DETAIL_GAP` (`retryable: true`). */
export const RETRYABLE_DETAIL_GAP_REASONS = [
  // This version of the connector cannot read this one entry. A later version may.
  "connector_transform_failed",
  "rate_limited",
  "retry_exhausted",
  "temporary_unavailable",
  "upstream_pressure",
] as const;

/**
 * The portable reason for a permanent `DETAIL_GAP` (`retryable: false`): a detail
 * record the connector can never hydrate in full from the source in its current
 * form. A runtime never schedules, requests, or offers a refetch of such a gap.
 */
export const PERMANENT_DETAIL_GAP_REASON = "source_unrepresentable" as const;

export type RetryableDetailGapReason = (typeof RETRYABLE_DETAIL_GAP_REASONS)[number];

interface DetailGapMessageBase {
  detail?: {
    class?: string;
    http_status?: number;
    network_pressure?: DetailGapNetworkPressure;
  };
  detail_locator: {
    kind: string;
    [field: string]: string | number | boolean | null | Record<string, string | number | boolean | null>;
  };
  gap_id?: string;
  last_error?: {
    class?: string;
    http_status?: number;
    message?: string;
    network_pressure?: DetailGapNetworkPressure;
  };
  lease_id?: string;
  list_cursor?: unknown;
  /** Checkpoint-owning parent stream; must match DETAIL_COVERAGE.state_stream. */
  parent_stream?: string;
  record_key: string | number;
  reference_only: true;
  /** `"pending"` for both gap forms; this version defines no other wire status. */
  status: "pending";
  stream: string;
  type: "DETAIL_GAP";
}

/** A gap a runtime may retry: `retryable: true` with one of the retryable reasons. */
export interface RetryableDetailGapMessage extends DetailGapMessageBase {
  reason: RetryableDetailGapReason;
  retryable: true;
}

/** A gap that can never be hydrated in full: `retryable: false` with `source_unrepresentable`. */
export interface PermanentDetailGapMessage extends DetailGapMessageBase {
  reason: typeof PERMANENT_DETAIL_GAP_REASON;
  retryable: false;
}

export type DetailGapMessage = RetryableDetailGapMessage | PermanentDetailGapMessage;

export interface DetailCoverageMessage {
  /**
   * Optional connector-declared `considered` denominator: how many items the run
   * weighed for this stream (an inventory size, or the boundary the run took into
   * account). The runtime normalizes it to a trusted safe non-negative integer or
   * `unknown` (task 2.1) and prefers it over the `required_keys.length` fallback
   * when deriving the per-stream collection-fact `considered`. It is evidence
   * only and is NEVER inferred from the collected count — a list stream that
   * enumerated its boundary may declare it with empty key arrays.
   */
  considered?: number;
  /**
   * Optional connector-declared `covered` count: how many of the `considered`
   * in-boundary items the run actually accounted for — the items it emitted plus
   * the items it deliberately suppressed because they were unchanged (a full-sync
   * stream gated by a per-record fingerprint). The runtime normalizes it to a
   * trusted safe non-negative integer or `unknown` and, when present, the
   * control-plane projection compares `considered` against it instead of the
   * collected count, so a steady-state run that suppressed every unchanged record
   * reads `complete` rather than a false `partial`. It MUST be measured at the
   * enumeration site from objective per-record outcomes and MUST NOT count an item
   * the run weighed but dropped (a malformed record, a filtered-out item) — a
   * dropped item is in neither the collected nor the covered count, so it still
   * reads `partial`. NEVER inferred from the collected count.
   */
  covered?: number;
  /**
   * Required keys the connector verified have no detail at all this run (an
   * account with no transactions, an order with no items). A key with no
   * detail record belongs here, not in `hydrated_keys`.
   */
  empty_keys?: Array<string | number>;
  gap_keys?: Array<string | number>;
  /**
   * Required keys whose detail the run emitted. For a connector whose manifest
   * declares DETAIL_COVERAGE_KEY_SETS, the runtime credits a hydrated key only
   * when an accepted record of `stream` answers for it this run: a record
   * whose primary key is the key, or whose foreign key in a manifest
   * `relationships` entry to `state_stream` holds it. A hydrated key with no
   * such record withholds the `state_stream` checkpoint. For any other
   * connector the declaration alone credits the key. For every connector, a
   * key with a record the store rejected withholds the checkpoint.
   */
  hydrated_keys: Array<string | number>;
  /**
   * Required keys accepted by an explicit optional-detail policy. A provider
   * failure belongs here only after connector-specific evidence establishes a
   * terminal unavailable object; status, age, or retry exhaustion alone do not.
   */
  optional_skip_keys?: Array<string | number>;
  reference_only: true;
  required_keys: Array<string | number>;
  state_stream: string;
  stream: string;
  type: "DETAIL_COVERAGE";
  /**
   * Required keys whose detail the connector verified is unchanged since a
   * prior run and so did not re-emit (a fingerprint or sync-token match).
   */
  unchanged_keys?: Array<string | number>;
}

export interface RuntimeContinuationFact {
  boundary: string;
  considered: number;
  covered: number;
  owner: "runtime";
  remaining: true;
  slice_end: number;
  slice_start: number;
}

export function optionalContinuationField(value: unknown): {
  continuation?: RuntimeContinuationFact;
} {
  return value ? { continuation: value as RuntimeContinuationFact } : {};
}

export function validateRuntimeContinuationFact(value: unknown): asserts value is RuntimeContinuationFact {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Connector emitted invalid SKIP_RESULT.continuation");
  }
  const fact = value as Record<string, unknown>;
  if (
    ![
      typeof fact.boundary === "string" && Boolean(fact.boundary.trim()),
      Number.isSafeInteger(fact.considered) && (fact.considered as number) >= 0,
      Number.isSafeInteger(fact.covered) && (fact.covered as number) >= 0,
      fact.owner === "runtime",
      fact.remaining === true,
      Number.isSafeInteger(fact.slice_start) && (fact.slice_start as number) >= 0,
      Number.isSafeInteger(fact.slice_end) && (fact.slice_end as number) >= (fact.slice_start as number),
    ].every(Boolean)
  ) {
    throw new Error("Connector emitted invalid SKIP_RESULT.continuation");
  }
}

export function readRuntimeContinuationFact(value: unknown): RuntimeContinuationFact | undefined {
  return isRuntimeContinuationFact(value) ? value : undefined;
}

function isRuntimeContinuationFact(value: unknown): value is RuntimeContinuationFact {
  try {
    validateRuntimeContinuationFact(value);
    return true;
  } catch {
    return false;
  }
}

export function selectAuthoritativeContinuation<T extends { kind?: string; stream?: string; continuation?: unknown }>(
  gaps: readonly T[],
  stream: string
): T | undefined {
  const latest = selectAuthoritativeSkip(gaps, stream);
  return latest && readRuntimeContinuationFact(latest.continuation) !== undefined ? latest : undefined;
}

export function selectAuthoritativeSkip<T extends { kind?: string; stream?: string; continuation?: unknown }>(
  gaps: readonly T[],
  stream: string
): T | undefined {
  return gaps.findLast((candidate) => candidate.kind === "skip_result" && candidate.stream === stream);
}

export function readOptionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function optionalTextField(key: string, value: unknown): Record<string, string> {
  const text = readOptionalText(value);
  return text ? { [key]: text } : {};
}

export function projectRuntimeSkip(gap: { reason?: string; recovery_hint?: unknown; continuation?: unknown }): {
  reason: string;
  continuation?: RuntimeContinuationFact;
  recovery_action?: string;
} {
  const action =
    gap.recovery_hint && typeof gap.recovery_hint === "object"
      ? (gap.recovery_hint as { action?: string }).action
      : undefined;
  return {
    reason: gap.reason ?? "unknown",
    ...optionalContinuationField(gap.continuation),
    ...(action ? { recovery_action: action } : {}),
  };
}

export function optionalRuntimeScopeFields(entry: Record<string, unknown>): Record<string, unknown> {
  return {
    ...optionalTextField("collection_scope", entry.collection_scope),
    ...(typeof entry.scoped === "boolean" ? { scoped: entry.scoped } : {}),
  };
}

export function readRuntimeSkipFact(value: unknown): {
  reason: string;
  continuation?: RuntimeContinuationFact;
  recovery_action?: string;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const skip = value as Record<string, unknown>;
  if (typeof skip.reason !== "string") {
    return null;
  }
  const continuation = readRuntimeContinuationFact(skip.continuation);
  const recoveryAction = typeof skip.recovery_action === "string" ? skip.recovery_action : undefined;
  return {
    reason: skip.reason,
    ...(continuation ? { continuation } : {}),
    ...(recoveryAction ? { recovery_action: recoveryAction } : {}),
  };
}

export interface DetailGapRecoveredMessage {
  gap_id: string;
  lease_id?: string;
  record_key?: string | number;
  reference_only: true;
  stream: string;
  type: "DETAIL_GAP_RECOVERED";
}

export interface DetailGapAttemptedMessage {
  gap_id: string;
  lease_id: string;
  reference_only: true;
  stream: string;
  type: "DETAIL_GAP_ATTEMPTED";
}

export interface ProviderBudgetProgress {
  circuit: {
    previous_state: "closed" | "half_open" | "open";
    reason: "provider_failure" | "provider_throttle" | "reset_timeout" | "success";
    state: "closed" | "half_open" | "open";
    trigger: "before_request" | "provider_failure" | "provider_throttle" | "success";
  };
  elapsed_ms: number;
  object: "provider_budget_circuit_transition";
  request_count: number;
  retry_tokens_remaining?: number | "unbounded";
}

/**
 * Operator-legible snapshot of the adaptive collection rate controller's live
 * state, emitted as redacted run-trace progress so an operator can watch the
 * controller speed up and back off. Carries NO account/conversation content —
 * only rate numbers and the back-off reason (SLVP ideal §5: legibility).
 */
export interface CollectionRateProgress {
  /** The rate ceiling: fastest interval (ms) the controller may reach. */
  ceiling_interval_ms: number;
  /** Effective ceiling rate (requests/min) — the cap the probe never crosses. */
  ceiling_rate_per_min: number;
  /** Current learned inter-request interval (ms). */
  current_interval_ms: number;
  /** Current effective rate (requests/min) = 60000 / current_interval_ms. */
  effective_rate_per_min: number;
  /** Most recent back-off, or null when none has fired this run. */
  last_backoff: {
    at_interval_ms: number;
    reason: "retry_after" | "throttle";
  } | null;
  object: "collection_rate";
}

/**
 * Aggregate-only outcome of Gmail's bounded served attachment-gap recovery
 * lane. This is emitted on the lane's existing terminal PROGRESS summary;
 * it carries no record identity, locator, provider identity, content, or
 * error text.
 */
export interface AttachmentRecoveryOutcomeProgress {
  admitted: number;
  admitted_bytes: number;
  attempted: number;
  hydration_failed: number;
  lookup_miss: number;
  metadata_lookups: number;
  object: "attachment_recovery_outcome";
  recovered: number;
  run_cap_deferred: number;
  served: number;
}

/**
 * Aggregate-only failure-stage evidence for Gmail served attachment recovery.
 * This intentionally excludes item identity, provider responses, and raw
 * status values so the terminal progress event remains safe to persist.
 */
export interface AttachmentHydrationFailureOutcomeProgress {
  blob_upload_http_4xx: number;
  blob_upload_http_5xx: number;
  blob_upload_integrity_failed: number;
  blob_upload_invalid_response: number;
  blob_upload_transport_failed: number;
  imap_download_failed: number;
  object: "attachment_hydration_failure_outcome";
  /** A failed hydration with no honest typed boundary classification. */
  unclassified_failed: number;
}

export interface ProgressExtra {
  attachment_hydration_failure_outcome?: AttachmentHydrationFailureOutcomeProgress;
  attachment_recovery_outcome?: AttachmentRecoveryOutcomeProgress;
  count?: number;
  stream?: string;
  total?: number;
}

/** All messages a connector emits over stdout. */
/**
 * The closed vocabulary of structured provider-boundary claims a connector may
 * attach to a `SKIP_RESULT`.
 *
 * One member today. It is a named union rather than a bare string so that
 * adding a second is a deliberate, reviewable protocol change — and so an
 * emitter that invents a claim fails to compile instead of having it dropped
 * silently by the reference implementation's persistence allowlist.
 */
export type SkipResultBoundaryClaim = "provider_history_boundary";

/** A terminal claim about one named source store within a requested stream. */
export type RunCoverageStatus = "collected" | "partial" | "unavailable" | "failed";

export interface RunCoverageVerdict {
  /** Fingerprint received in START; `unscoped` names a full pass. */
  collection_scope: string;
  streams: readonly {
    /** True only when the requested boundary was enforced during enumeration. */
    scoped: boolean;
    stores: readonly { status: RunCoverageStatus; store: string }[];
    stream: string;
  }[];
  version: 1;
}

export type EmittedMessage =
  | HostBlobMessage
  | {
      type: "RECORD";
      stream: string;
      /**
       * Primary key value: non-empty string, or non-empty string[] for
       * compound keys (spec-core.md "The RECORD envelope"). A scalar
       * `number` is never valid on the wire — connectors MUST stringify
       * before emitting.
       */
      key: string | readonly string[];
      data: RecordData;
      emitted_at: string;
      op?: "delete";
      /** An incomplete copy: store it only where no record has this key. Needs CONDITIONAL_RECORDS. */
      only_if_absent?: true;
      /**
       * With `only_if_absent`: every field that this copy lacks (absent or null). The copy then also replaces a stored
       * record that lacks all of them. Any other list counts as none. Always send both: a host that does not know this
       * field keeps the stored record.
       */
      missing_fields?: readonly string[];
      /** On a delete: apply it only when every one of these keys is stored. Needs CONDITIONAL_RECORDS. */
      replaced_by?: readonly string[];
    }
  | { type: "STATE"; stream: string; cursor: unknown }
  | {
      type: "PROGRESS";
      message: string;
      count?: number;
      stream?: string;
      total?: number;
      attachment_hydration_failure_outcome?: AttachmentHydrationFailureOutcomeProgress;
      attachment_recovery_outcome?: AttachmentRecoveryOutcomeProgress;
      provider_budget?: ProviderBudgetProgress;
      collection_rate?: CollectionRateProgress;
    }
  | ({ type: "ASSISTANCE" } & AssistanceRequest)
  | ({ type: "ASSISTANCE_STATUS" } & AssistanceCompletion)
  | {
      type: "SKIP_RESULT";
      stream: string;
      reason: string;
      message: string;
      /**
       * A connector's STRUCTURED, optional, DISCLOSURE-ONLY claim that the
       * shortfall is a permanent provider boundary rather than a fetch that
       * could be retried into success — e.g. the walk reached the oldest
       * item the provider will serve while its own lifetime total still
       * counted more.
       *
       * Disclosure-only, full stop: this field NEVER affects, reduces, or
       * excludes anything from the servable denominator, coverage
       * calculation, or connection/system health rollup — regardless of
       * whether an independently recorded coverage horizon happens to agree
       * with it. There is no corroboration mechanism, today or planned, by
       * which a matching horizon turns this claim into something that
       * changes what counts as covered or considered. A connector cannot
       * excuse its own gap by asserting this; it can only explain one.
       *
       * Deliberately a typed field rather than free-form `diagnostics`
       * prose: the reference implementation reads this claim (for
       * diagnostics/operator-facing display) and never the message text.
       *
       * Optional: a connector that cannot prove a boundary must omit it. This
       * field does not require a protocol capability; it is compatible with
       * runtimes that ignore unknown optional fields.
       *
       * A CLOSED vocabulary, deliberately not `string`. The reference
       * implementation's persistence allowlist accepts exactly one value, so a
       * connector that invents its own claim would have it silently dropped in
       * transit and be none the wiser. Typing it closed turns that into a
       * compile error at the emitter instead.
       */
      boundary_claim?: SkipResultBoundaryClaim;
      diagnostics?: unknown;
      continuation?: RuntimeContinuationFact;
      recovery_hint?: string | { action: string; retryable?: boolean };
    }
  | {
      /**
       * Coverage evidence for a `state_stream`-declared detail stream.
       *
       * The counterpart to `DETAIL_COVERAGE`, and deliberately disjoint from
       * it: the reference implementation REJECTS a run that emits
       * `DETAIL_COVERAGE` for a `state_stream` child, and equally rejects
       * `STREAM_EVIDENCE` for any stream the manifest does not declare with a
       * static `state_stream` parent. The two message kinds partition the same
       * manifest-shape space; a connector picks by manifest declaration, never
       * by preference.
       *
       * `reference_only` is REQUIRED and must be `true`: a state_stream child's
       * checkpoint status is projected from its declared parent's own commit
       * outcome, so this message reports what was seen WITHOUT claiming the
       * authority to settle the child's coverage on its own. That is the
       * property that makes it honest for a stream whose parent, not itself,
       * owns the commit.
       *
       * `considered` and `outcomes` are the counts this pass actually
       * measured, a disjoint partition (not an independent measurement that
       * happens to sum correctly by construction): `outcomes.emitted +
       * outcomes.unchanged + outcomes.gapped + outcomes.unaccounted` MUST
       * equal `considered` exactly. There is no scalar `covered` field on the
       * wire — a single count can never distinguish "emitted", "unchanged",
       * "gapped", and "unaccounted" keys, so a reader that wants a `covered`
       * projection derives it as `outcomes.emitted + outcomes.unchanged`,
       * deliberately excluding `gapped` and `unaccounted`. Neither
       * `considered` nor any `outcomes.*` field may be derived from a gap
       * ledger or from this run's own successful-emission/gap counts — an
       * identity like `considered = emitted + gapped` can manufacture a
       * passing sum when the ledger undercounts.
       */
      type: "STREAM_EVIDENCE";
      stream: string;
      considered: number;
      outcomes: {
        emitted: number;
        unchanged: number;
        gapped: number;
        unaccounted: number;
      };
      reference_only: true;
    }
  | DetailGapMessage
  | DetailGapAttemptedMessage
  | DetailCoverageMessage
  | DetailGapRecoveredMessage
  | DetailGapsPageRequestMessage
  | {
      type: "DONE";
      status: "succeeded" | "failed";
      records_emitted: number;
      /** Optional terminal store verdict; absence carries no coverage proof. */
      coverage?: RunCoverageVerdict;
      error?: {
        code?: string;
        message: string;
        recovery_hint?: string | { action: string; retryable?: boolean };
        retryable: boolean;
      };
    }
  | {
      type: "INTERACTION";
      request_id: string;
      kind: InteractionKind;
      message: string;
      schema?: Record<string, unknown>;
      timeout_seconds?: number;
    };

/** Body shape passed to sendInteraction (type + request_id are filled by the runtime). */
export interface InteractionRequest {
  kind: InteractionKind;
  message: string;
  request_id?: string;
  schema?: Record<string, unknown>;
  timeout_seconds?: number;
}

// ─── Shape-check validator ──────────────────────────────────────────────

/**
 * A field whose value the schema did not model, on a record that is otherwise
 * structurally sound. Reported alongside `ok: true` so the record still emits
 * with its unrecognized value intact while the drift stays visible — see
 * `makeValidateRecord` (schema-registry.ts) for the policy that raises these.
 */
export interface ShapeAnomaly {
  /** The values the schema does model, for the diagnostic reader. */
  expected: readonly unknown[];
  /** Dot-joined path to the field, e.g. `attachments.0.type`. */
  path: string;
  /** The unrecognized value, verbatim, exactly as the source sent it. */
  value: unknown;
}

export type ValidateRecord = (
  stream: string,
  data: RecordData
) =>
  | { ok: true; data: RecordData; anomalies?: readonly ShapeAnomaly[] }
  | { ok: false; issues: Array<{ path: string; message: string }> };
