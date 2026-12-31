// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Reference-only HTTP control-plane projections.
//
// These helpers back the `/_ref/connectors*`, `/_ref/approvals`, and
// `/_ref/records/timeline` routes. They read from the configured reference
// storage substrate and the spine correlation index, then shape the result
// into the JSON envelopes the dashboard consumes.
//
// Not a PDPP protocol surface: these are debugging / operator views the
// reference implementation exposes for its own dashboard. Clients must
// not depend on the response shape.

import { isRecoveredFragmentBinding } from "./recovered-fragment.ts";
import { dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import {
  classifyCoverageRunStatus as mapRunStatus,
  isActiveRunStatus,
  isCoverageFailureRunStatus,
  isCoverageSuccessRunStatus,
} from "@pdpp/display/run-status";
import { archivesForConnectionBindings, labelsForConnectionBindings } from "./account-labels.ts";
import type { ArchivedEntryFacts } from "@pdpp/display";
import { isPermanentTerminalRow, mergeReasonBuckets, type OpenGapStreamCounts, openGapCountsByStream, pendingGapDetailsByStream, permanentReasonBuckets, type PermanentReasonBucket, type WaitingItem } from "./collection-report-gap-details.ts";
import { projectBindingForWire } from "./connection-identity.ts";
import { isIP } from "node:net";
import { historyImport, type HistoryImport, type HistoryImportRun } from "../lib/history-import.ts";
import { type ArmableSchedule, automaticRetryAt, type DisplayRecoveryHint, displayRecoveryHint, recordCount, resolveSyncCause, SAVING_STOP_REASONS, savingStopStep } from "../lib/sync-cause.ts";
import { CUT_WHILE_ASKING_REASON } from "../lib/restart-reasons.ts";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import type { BrowserSurface, BrowserSurfaceLease } from "@opendatalabs/remote-surface/leases";
import type { RuntimeContinuationFact } from "@pdpp/connector-protocol/connector-runtime-protocol";
import { allowUnboundedReadAcknowledged, iterateDynamicSqlAcknowledged, referenceQueries } from "../lib/db.ts";
import { isNullish } from "../lib/nullish.ts";
import { listSpineCorrelations, type SpineSummary } from "../lib/spine.ts";
import { normalizeTerminalCoverageFacts } from "../operations/local-device-terminal-collection.ts";
import type { RefApprovalDetail } from "../operations/ref-approval-detail/index.ts";
import type { RefApprovalClient } from "../operations/ref-approvals-list/index.ts";
import {
  buildLiveConsentApprovalDetail,
  buildOwnerDeviceApprovalDetail,
} from "../operations/ref-approval-detail/index.ts";
import {
  CONNECTOR_SUMMARY_PAGE_LIMIT_MAX,
  type ConnectorIdentityPageBoundary,
  type ConnectorSummaryPageProfile,
  decodeConnectorSummaryPageCursor,
  encodeConnectorSummaryPageCursor,
} from "../operations/ref-connectors-list/pagination.ts";
import { type AcknowledgedLossRecord, readAcknowledgedLoss } from "../runtime/acknowledged-loss.ts";
import { type AttentionRecord, isHealthRelevant, type OwnerAction } from "../runtime/attention.ts";
import {
  type ConnectorSummaryCacheDecision as ConnectorSummariesCacheDecisionForRuntime,
  type ConnectorSummaryCacheEntry as ConnectorSummaryCacheEntryForRuntime,
  decideConnectorSummariesCacheRead as decideConnectorSummariesCacheReadForRuntime,
} from "../runtime/browser-surface/connector-summary-cache-policy.ts";
import type { EphemeralBrowserRuntimeProjection } from "../runtime/browser-surface/ephemeral-health-projection.ts";
import {
  connectionHealthRemoteSurface,
  projectConnectorHealthSummaryRuntime,
  readBrowserSurfaceRuntimeInventory,
} from "../runtime/browser-surface/health-summary-adapter.ts";
import { readBrowserSurfaceProfileKey } from "../runtime/browser-surface/profile-key.ts";
import {
  type BrowserSurfaceRepairContext,
  type CollectionRateSnapshot,
  type ConnectionAttentionEvidence,
  type ConnectionCredentialEvidence,
  type ConnectionDetailGapBacklogEvidence,
  type ConnectionHealthSnapshot,
  type ConnectionLocalDeviceCollectionEvidence,
  type ConnectionRefreshEvidence,
  type ConnectionScheduleEvidence,
  type ConnectionRemoteSurfaceEvidence,
  type CoverageAxis,
  computeConnectionHealth,
  deriveForwardDisposition,
  type ForwardDisposition,
  type FreshnessAxis,
  type NextAction,
  type OutboxAxis,
  type OutboxDiagnosticCounts,
  type OutboxStalledCause,
} from "../runtime/connection-health.ts";
import { boundConnectorErrorCode, boundConnectorErrorMessage } from "../runtime/connector-gap-bounding.ts";
import {
  buildProgressEvidence,
  progressMode,
  synthesizeConnectorVerdict,
  type ManifestStreamLike as VerdictManifestStreamLike,
} from "../runtime/connector-verdict-input.ts";
import type {
  BrowserSurfaceRuntimeInventorySnapshot,
  BrowserSurfaceRuntimeManagement,
  ConnectorImplementationState,
} from "../runtime/controller.ts";
import type { ManualStartAdmission } from "../runtime/manual-start-admission.ts";
import type { ConnectionCoverageHorizon } from "../runtime/coverage-horizon.ts";
import {
  type ClassifiedRunForOwnerState,
  deriveOwnerState,
  type OwnerState,
  type OwnerStateEvidence,
  ownerStateCausalEvidenceFrom,
  type SourceWorkGroup,
  scheduleModeFrom,
  sourceWorkGroupFromOwnerState,
} from "../runtime/owner-state.ts";
import {
  deriveRecoveryStall,
  RECOVERY_STALL_CADENCE_MS,
  type RecoveryAdmissionDiagnostics,
  type RecoveryGapRow,
  type RecoveryStallObservation,
  summarizeRecoveryAdmissionDiagnostics,
} from "../runtime/recovery-decision.ts";
import { type RenderedVerdict, type ScheduleEvidence, verdictPillIdentity } from "../runtime/rendered-verdict.ts";
import { SOURCE_PRESSURE_GAP_REASONS } from "../runtime/scheduler-source-pressure-cooldown.ts";
import {
  classifyTerminalSetupDisposition,
  type SetupTerminalDisposition,
} from "../runtime/static-secret-setup-status.ts";
import { pickMostUrgentAttention } from "./attention-urgency.ts";
import {
  listPersonalPendingConsents,
  listPersonalPendingOwnerDevices,
  getPersonalOwnerDeviceAuthorization,
  getPersonalPendingConsent,
  getConnectorManifest,
  getPendingConsent,
  getRegisteredClient,
  readPendingConsentRequest,
  pendingOAuthReturnHost,
} from "./auth.ts";
import {
  type EnrollmentShellLike,
  retireExpiredBrowserEnrollmentShells,
  retireReplacedBrowserEnrollmentShells,
  type ShellRetirementStore,
} from "./browser-enrollment-shell-retirement.ts";
import {
  ACTIVE_WAITING_LEASE_STATUSES,
  pickMostRecentCurrentSurface,
  pickMostRecentSurface,
  pickMostUrgentLease,
} from "./browser-surface-selection.ts";
import { deriveCadenceLateness } from "./cadence-lateness.ts";
import { mapWithConcurrency as runWithConcurrency } from "./concurrency.ts";
import { getSavingStop, type NewestRunReader } from "./connector-run-evidence.ts";
import { connectorInstanceWriteHoldLimitMs } from "./connector-instance-write-coordinator.ts";
import { DEFAULT_INGEST_MAX_BUSY_WAIT_MS } from "../runtime/ingest-retry.ts";
import { connectorLifecycleDataDir, isConnectorLifecycleUninstalled } from "./connector-lifecycle-lock.ts";
import {
  classifyConnectorIntentModality,
  expectedStaticSecretCredentialKind,
  manualUploadSetupFromManifest,
  staticSecretCredentialCaptureFromManifest,
  signInReturnsToConnection,
} from "./connection-setup-plan.ts";
import {
  type CoverageEvidenceStrategy,
  deriveStreamCoverageCondition,
  type FreshnessEvidenceStrategy,
  isRequiredStream,
  persistedZeroRetainsCoverageProof,
  pickAcceptedCoverage,
  pickRequiredAcceptedCoverage,
  readAcceptedCoveragePolicy,
  readCoverageEvidenceStrategy,
  readFreshnessEvidenceStrategy,
} from "./connector-coverage-policy.ts";
import {
  filterRunCoverageEvidence,
  firstPendingDetailGapReason,
  hasDegradingKnownGap,
  hasTerminalKnownGap,
  isRetryableKnownGap,
  isStreamFullyUnfillableAccounted,
} from "./connector-gap-classification.ts";
import {
  loadOwnerConnectorInstanceGroupsPostgres,
  loadOwnerConnectorInstanceGroupsSqlite,
  resolveCanonicalConnectorInstanceId,
} from "./connector-instance-canonicalization.ts";
import { isLocalDeviceConnection, LOCAL_DEVICE_ACTOR_TYPE } from "./connector-instance-placement.ts";
import { resolveClientTrust } from "./client-trust-registry.ts";
import { currentConnectorInstallId } from "./connector-id-rename-migration.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import {
  type HeartbeatRow,
  OUTBOX_STALE_HEARTBEAT_THRESHOLD_MS,
  projectConnectorOutboxAxisFromHeartbeats,
  projectLocalDeviceProgress,
} from "./connector-outbox-axis.ts";
import { listConnectorSummaryEvidence } from "./connector-summary-read-model.ts";
import { filterRunGapsProvenCompleteByReport } from "./continuation-proof.ts";
import { getDb, getSqliteStoreCacheIdentity } from "./db.ts";
import { fingerprintDeviceAttemptManifest } from "./device-ingest-attempt-context.ts";
import { deriveReferenceFreshness, type ReferenceFreshness } from "./freshness.ts";
import { COLLECTION_SCOPE_STATE_KEY, readStoredCollectionScope } from "./local-collection-scope.ts";
import { readLocalCollectorRelease } from "./local-collector-profiles.ts";
import { mapPendingPressureGaps } from "./pending-pressure-gap-map.ts";
import { personScopeFromCheckedSubject, requirePersonScope, systemScope } from "./person-scope.ts";
import { getPostgresPool, isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";
import { recordsRenamedNotice } from "./records-renamed-notice.ts";
import { readPostgresRecordLiveCountsBatch, readSqliteRecordLiveCountsBatch, type StreamLiveCount } from "./record-live-counts.ts";
import {
  chooseDisplayTimestamp,
  compareTimestampValues,
  type ManifestStreamLike,
  pickSemanticTimestamp,
  type SemanticTimestamp,
  timestampWithinWindow,
} from "./ref-record-utils.ts";
import {
  listRetainedSizeConnections,
  listRetainedSizeConnectionsByInstanceIds,
  listRetainedSizeStreams,
  listRetainedSizeStreamsByInstanceIds,
} from "./retained-size-read-model.ts";
import {
  parseCollectionRatePayload,
  readCollectionFactsFromTerminalData,
  readRuntimeCollectionFact,
} from "./runtime-collection-facts.ts";
import {
  asBackoffRecord,
  asScheduleRecord,
  readNumber,
  succeededRunSupersedesSchedulerBackoff,
} from "./scheduler-backoff-read.ts";
import { staticSecretVerifiedIdentityFromBinding } from "./static-secret-identity.ts";
import {
  createPostgresAcquisitionBatchStore,
  createSqliteAcquisitionBatchStore,
} from "./stores/acquisition-batch-store.ts";
import { getDefaultBrowserSurfaceLeaseStore } from "./stores/browser-surface-lease-store.ts";
import {
  type LocalCoverageRevisionFence,
  readCollectionRevision,
  readLocalCoverageRevisionFences,
} from "./stores/collection-revision-store.ts";
import { getDefaultConnectorAttentionStore } from "./stores/connector-attention-store.ts";
import { getDefaultConnectorCoverageHorizonStore } from "./stores/connector-coverage-horizon-store.ts";
import { type ReadAuthority, readAuthorityCacheKey } from "./read-authority.ts";
import { getDefaultProviderInvalidationProofStore } from "./stores/provider-invalidation-proof-store.ts";
import {
  getDefaultConnectorDetailGapStore,
  type LatestPendingGapReason,
  type OpenGapCountRow,
  QUARANTINED_GAP_REASON,
  TERMINAL_REQUEUE_REASON_ALLOWLIST,
} from "./stores/connector-detail-gap-store.ts";
import {
  type CredentialStateChange,
  createPostgresConnectorInstanceCredentialStore,
  createSqliteConnectorInstanceCredentialStore,
} from "./stores/connector-instance-credential-store.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
  isOwnerVisibleConnectorInstance,
  RETIRED_SETUP_SHELL_BINDING_KINDS,
} from "./stores/connector-instance-store.ts";
import type { PersonScope } from "./person-scope.ts";
import { getDefaultConnectorStateStore } from "./stores/connector-state-store.ts";
import {
  getDefaultDeviceExporterStore,
  listSourceInstanceHeartbeatsByConnectionIds,
} from "./stores/device-exporter-store.ts";
import {
  type ActiveRunRecord,
  getDefaultSchedulerStore,
  type ProductRunHistoryRecord,
} from "./stores/scheduler-store.ts";
import { readLeftOutStreamsBySource, withLeftOutNotRequired } from "./stream-choice.ts";
import { readRequestedDeletionNotices, type RequestedDeletionNotice } from "./stores/requested-deletion-store.ts";
import { zoneStoredUtcTimestamp } from "./utc-timestamp.ts";

// ─── Shared domain types ────────────────────────────────────────────────────

/**
 * Per-field JSON-Schema declaration carried in a stream manifest's
 * `schema.properties`. The reference accepts an optional JSON-Schema extension
 * `x_pdpp_type` here (for example `currency`, `timestamp`, `person`, `blob`,
 * `text`) and also accepts the sandbox-shaped field declaration array below.
 * It is additive and optional: a manifest that omits both carriers
 * produces the current shape, and it is surfaced read-only as
 * `field_capabilities[field].type` purely as a presentation/dispatch hint —
 * it does not change filter, search, aggregation, grant, or retrieval
 * semantics, and it is never client-writable or grantable. See:
 *   openspec/changes/complete-explorer-slvp-ideal
 */
interface ManifestFieldSchema {
  description?: string;
  format?: string;
  type?: string | string[];
  /** Optional declared presentation type. Absent means "not declared". */
  x_pdpp_type?: string;
  [extension: string]: unknown;
}

/**
 * Sandbox-shaped per-field declaration. This mirrors the demo manifests'
 * `{ name, type, semantic_class }` shape while keeping JSON Schema field
 * validation in `schema.properties`.
 */
interface ManifestFieldDeclaration {
  description?: string;
  name: string;
  semantic_class?: string;
  type: string;
  [extension: string]: unknown;
}

interface ManifestStream extends ManifestStreamLike {
  /**
   * Accepted-coverage policy for the stream. Default (absent) means
   * `collect`: the connector intends to collect this stream and any
   * absence is a gap. Other values declare the absence as accepted:
   *
   *   - `unsupported`    : the connector implementation cannot collect
   *                        this stream and that limit is known/accepted
   *   - `unavailable`    : the upstream source cannot expose the stream
   *                        for this account/configuration
   *   - `deferred`       : collection is intentionally deferred per policy
   *   - `inventory_only` : only inventory/discovery is owed; no detail
   *
   * Combining `required: true` with an accepted-coverage policy is
   * contradictory (a stream cannot be both load-bearing and accepted-
   * absent) and degrades health rather than projecting green.
   */
  coverage_policy?: "collect" | "deferred" | "inventory_only" | "unavailable" | "unsupported";
  /**
   * Declared mechanism by which this stream establishes coverage. Unlike
   * `coverage_policy`, this is not an accepted-absence claim; it identifies the
   * proof shape that lets the projection classify a successful stream without
   * inventing a numeric denominator.
   */
  coverage_strategy?: CoverageEvidenceStrategy;
  /** Sandbox-shaped typed field declarations already used by demo streams. */
  fields?: ManifestFieldDeclaration[];
  /** Declared mechanism by which this stream establishes freshness/currency. */
  freshness_strategy?: FreshnessEvidenceStrategy;
  name: string;
  /**
   * Required-stream policy. Defaults to `true` when absent so that streams
   * declared in a manifest without explicit policy are treated as
   * load-bearing for connection health. Manifest authors opt OUT of
   * required-stream policy by setting `required: false` (i.e. the stream
   * is documented but not load-bearing).
   */
  required?: boolean;
  schema?: {
    /** Schema-adjacent form for the same typed field declaration shape. */
    fields?: ManifestFieldDeclaration[];
    properties?: Record<string, ManifestFieldSchema>;
    required?: string[];
    type?: string;
    [extension: string]: unknown;
  };
  semantics?: string;
}

type ConnectorManifest = {
  connector_id?: string;
  capabilities?: Record<string, unknown>;
  display_name?: string;
  profiles?: { id: string }[];
  protocol_version?: string | null;
  runtime_requirements?: {
    bindings?: Record<string, unknown>;
  };
  source?: { display?: { name?: unknown } | null } | null;
  streams?: ManifestStream[];
  version?: string;
} & Record<string, unknown>;

interface ConnectorRow {
  readonly connector_id: string;
  readonly manifest: string;
}

const NON_PUBLIC_CONNECTOR_ID_PARTS = [
  "manual_action_stub",
  "manual-action-stub",
  "stream-test-stub",
  "pg_runtime_",
  "pg_canonical_",
  "pg_expand_",
  // System backfill jobs materialise a connector_instances row during lexical
  // indexing. These are never owner-created connections and must not surface on
  // any owner-facing source list.
  "pg_lexical_backfill_",
];
// Exported for the run-history backfill stage
// (server/stores/run-history-backfill-stage.ts), which applies the legacy
// connector-wide singleton-attribution rule once, at backfill time, using
// this same single-owner reference identity — terminal-read-architecture-
// fable-0730.md §9/R9.2.
export const REFERENCE_OWNER_SUBJECT_ID = "owner_local";

type Freshness = ReferenceFreshness;

interface RecordProjection {
  readonly byStream: Map<string, StreamProjection>;
  readonly freshness: Freshness;
  readonly retainedBytes: RetainedBytesBreakdown | null;
  // True only when the connection's maintained retained-size projection has
  // been proven clean (a connection row exists, is not dirty, and has
  // computed at least once). Declared-but-absent streams may only be
  // synthesized as an exact zero when this is true; otherwise `byStream`'s
  // absence of a stream is a genuine measurement gap, not a zero, and must
  // stay absent.
  readonly retainedSizeReliable: boolean;
  readonly totalRecords: number;
}

interface StreamProjection {
  readonly freshness: Freshness;
  readonly last_updated: string | null;
  readonly record_count: number;
}

/**
 * The count-state vocabulary as stored on an evidence row, where the state is
 * always populated. `StreamRecordSummary.count_state` is optional instead,
 * because a non-evidence-backed caller may make no count claim at all.
 */
type CountStateValue = "known" | "known_zero" | "unobserved" | "stale" | "unknown";

export interface StreamRecordSummary {
  readonly count_state?: "known" | "known_zero" | "unobserved" | "stale" | "unknown";
  /**
   * Orthogonal declaration/count state pair from the maintained
   * connector-summary evidence (design.md "Explicit stream evidence").
   * Optional so existing non-evidence-backed callers of this shape are
   * unaffected; `projectConnectorSummaryForInstance` always populates it
   * when the observation barrier produced an evidence row.
   */
  readonly declaration_state?: "declared" | "dormant" | "unexpected" | "unavailable";
  readonly last_updated: string | null;
  /**
   * `null` when the count is genuinely unknown/unavailable
   * (`count_state: "unobserved" | "unknown"`) — never coerced to a
   * fabricated `0`. `0` is reserved for a proven exact count
   * (`count_state: "known_zero"` or a real `"known"` zero). `count_state:
   * "stale"` is the one exception (spec.md: "prior count may be retained
   * after its checkpoint moved or repair failed") — the last-known count
   * is kept as a non-authoritative hint rather than nulled, distinguishing
   * "we once knew N, unverified since" from "we have never known."
   */
  readonly record_count: number | null;
  readonly retained_record_count?: number | null;
  readonly stream: string;
}

interface RecordProjectionRow {
  readonly connector_id?: string | null;
  readonly connector_instance_id?: string | null;
  readonly last_updated: string | null;
  readonly record_count: number | string | null;
  readonly stream: string;
}

export interface RetainedBytesBreakdown {
  readonly blob_bytes: number;
  readonly record_changes_json_bytes: number;
  readonly record_json_bytes: number;
  readonly total_bytes: number;
}

interface RetainedSizeConnectionProjectionRow {
  readonly blob_bytes?: number | string | null;
  readonly computed_at?: string | null;
  readonly connector_id?: string | null;
  readonly connector_instance_id?: string | null;
  readonly current_record_json_bytes?: number | string | null;
  readonly dirty?: boolean;
  readonly record_history_json_bytes?: number | string | null;
}

interface RetainedSizeProjectionSnapshot {
  readonly connectionsByInstanceId: ReadonlyMap<string, RetainedSizeConnectionProjectionRow>;
  readonly streamsByConnectorId: ReadonlyMap<string, readonly RecordProjectionRow[]>;
  readonly streamsByInstanceId: ReadonlyMap<string, readonly RecordProjectionRow[]>;
}

export interface ConnectorInstanceRow {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly createdAt?: string;
  readonly displayName: string;
  readonly ownerSubjectId: string;
  readonly revokedAt: string | null;
  readonly sourceBinding?: unknown;
  readonly sourceKind: string;
  readonly status: string;
}

interface ManifestExcerpt {
  readonly connector_id: string | undefined;
  readonly display_name: string;
  readonly profile_ids: string[];
  readonly protocol_version: string | null;
  readonly version: string | undefined;
}

interface StreamSummary {
  /**
   * Orthogonal state for `record_count` — the same contract
   * `StreamRecordSummary.count_state` already applies on the list surface
   * (Sol P1.3): a `record_count` carried over from a non-current
   * record_snapshot reads `"stale"`, never `"known"`/`"known_zero"`, so the
   * detail surface cannot render a failed snapshot's number as an
   * authoritative exact count either. `undefined` only for the
   * unresolved/ambiguous detail shape, which omits per-stream evidence
   * entirely (see `buildUnresolvedConnectorDetail`).
   */
  readonly count_state?: "known" | "known_zero" | "unobserved" | "stale" | "unknown";
  readonly freshness: Freshness;
  readonly last_updated: string | null;
  readonly name: string;
  readonly object: "stream";
  /** `null` when the count is genuinely unknown/unavailable — never coerced to a fabricated `0`. */
  readonly record_count: number | null;
  readonly semantics: string | null;
}

/**
 * The skip fact the runtime attaches to a `collection_facts` stream entry when
 * the connector emitted `SKIP_RESULT` for that stream. Carries only the bounded
 * reason and the recovery action the runtime already redacts onto the known-gap
 * — never free-text diagnostics.
 */
/**
 * A connector's STRUCTURED claim about why a stream stopped short, in a closed
 * vocabulary the RI can act on without reading prose.
 *
 * `provider_history_boundary` means: "the provider will not serve anything
 * older than this point, ever." It is DISCLOSURE the owner can read beside the
 * gap, never a completeness authority: it does not narrow the coverage
 * denominator, change the coverage axis, or move connection health, alone or
 * combined with a recorded `ConnectionCoverageHorizon`. See the disclosure-only
 * rationale in `server/connector-gap-classification.ts` and the normative
 * requirement in `openspec/changes/add-coverage-horizon-and-actionability-
 * banner/specs/reference-connection-health/spec.md`.
 *
 * This field exists because the alternative is the RI pattern-matching
 * connector `reason` strings, which is provider knowledge in the RI wearing a
 * regex as a disguise: it false-positives on arbitrary prose that happens to
 * contain a keyword, and false-negatives every new connector that words its
 * reason differently. A connector maps its own provider result onto this
 * generic field in connector code; the RI only validates the closed shape.
 */
export type RuntimeSkipBoundaryClaim = "provider_history_boundary";

export interface RuntimeCollectionFactSkip {
  /**
   * Optional structured boundary claim. Absent on every existing skip, which
   * is the correct default: no claim means no horizon accounting, exactly as
   * before this field existed.
   */
  readonly boundary_claim?: RuntimeSkipBoundaryClaim;
  readonly continuation?: RuntimeContinuationFact;
  readonly reason: string;
  readonly recovery_action?: string;
}

/**
 * One per-stream entry of the runtime `collection_facts` block (Tranche B). These
 * are OBJECTIVE run-local facts only: the runtime stamps NO coverage condition or
 * forward disposition (those are derived on read by `buildCollectionReport`).
 * `considered` is `null` when the connector declared no considered denominator —
 * the projection reads `null` as `unknown` and NEVER infers `complete` from
 * `collected` alone.
 */
export interface RuntimeCollectionFact {
  readonly checkpoint: string | null;
  readonly collected: number;
  /** How many of `collected` were older than the owner's start date and not saved. Omitted when zero. */
  readonly records_before_start_date?: number;
  /** Declared boundary fingerprint measured by this stream. */
  readonly collection_scope?: string;
  readonly considered: number | null;
  /** Raw local-collector coverage statuses; policy is derived on read. */
  readonly coverage_statuses?: readonly string[];
  /**
   * Optional connector-declared `covered` count: the in-boundary items the run
   * accounted for (emitted + suppressed-because-unchanged), or `null` when the
   * connector declared none. When non-null the coverage gate compares `considered`
   * against this instead of `collected`, so a steady-state full-sync run that
   * suppressed every unchanged record reads `complete` rather than a false
   * `partial`. NEVER inferred from `collected`; a weighed-but-dropped item is in
   * neither count, so a real shortfall still reads `partial`.
   */
  readonly covered: number | null;
  readonly pending_detail_gaps: number;
  /**
   * Permanent (`retryable: false`) source-loss gaps. Accounted but never hydrated and
   * never recoverable: they are NOT part of `pending_detail_gaps`. Omitted when zero.
   */
  readonly permanent_detail_gaps?: number;
  /**
   * Whether the run's declared collection boundary was actually enforceable on
   * this stream. `false` marks a stream collected WHOLE under a bounded run —
   * it holds real data but proves nothing about the declared region, so it must
   * not be read as covering it. Absent when the run declared no boundary.
   */
  readonly scoped?: boolean;
  readonly skipped: RuntimeCollectionFactSkip | null;
  readonly stream: string;
}

/** The runtime `collection_facts` terminal-event block, parsed defensively. */
export interface RuntimeCollectionFacts {
  /**
   * Fingerprint of the boundary this evidence was measured against (`unscoped`
   * for a full pass). Compared against the connection's currently-declared
   * scope: evidence measured under a different region is not proof of this one.
   */
  readonly collection_scope?: string;
  readonly streams: readonly RuntimeCollectionFact[];
}

interface ConnectorRuntimeFailureCauseSummary {
  readonly address?: string;
  readonly code?: string;
  readonly port?: number;
  readonly syscall?: string;
}

/** A bounded owner-facing projection of `run_history.connector_error_json`. */
export interface ConnectorRunErrorSummary {
  readonly cause_chain?: readonly ConnectorRuntimeFailureCauseSummary[];
  readonly code: string | null;
  readonly message: string | null;
  readonly origin: "runtime" | null;
  readonly recovery_hint?: DisplayRecoveryHint;
  readonly retryable: boolean | null;
}

export interface ConnectorRunSummary {
  /**
   * The runtime `collection_facts` block read off this run's terminal event, or
   * `null` for a run that predates Tranche B, exited before the terminal builder
   * ran, or carried a malformed block. Source evidence for the derived
   * `collection_report`; never final coverage truth.
   */
  readonly collection_facts: RuntimeCollectionFacts | null;
  /**
   * `run_history.actor_type`: the actor_type of the run's terminal spine event
   * (`local_device` for a run a device terminal commit recorded). `null` =
   * provenance not known (still running, predates the column and not yet
   * backfilled, or spine events with no terminal one). `undefined` = this
   * summary was not read from `run_history`, so it carries no provenance to
   * judge.
   */
  readonly actor_type?: string | null;
  /** The per-connection collection revision this run was committed at; `null` when the run carries none. */
  readonly collection_revision?: number | null;
  readonly connector_error?: ConnectorRunErrorSummary | null;
  readonly event_count: number;
  readonly failure_reason: string | null;
  readonly finished_at: string | null;
  readonly first_at: string;
  readonly known_gaps: unknown[];
  readonly last_at: string;
  /** Authenticated v2 device terminal evidence, kept raw until manifest and current scope are checked on read. */
  readonly local_terminal_coverage?: {
    readonly coverageEligibilityReason: string | null;
    readonly eligibleLocalRun: boolean;
    readonly collectionScope: unknown;
    readonly streams: unknown;
  } | null;
  /**
   * Records the server saved (committed) before the run ended: the terminal
   * event's `records_accepted`. Unlike `records_emitted`, which counts records
   * the connector handed over (some may still sit unsent in the runtime when a
   * run fails), this is a floor of what a person's data now holds. Absent for a
   * run whose terminal event carried no such count.
   */
  readonly records_accepted?: number;
  /** Changed copies of records declared never to change, kept unsaved by this run (terminal `records_conflicted`); absent when none. */
  readonly records_not_updated?: number;
  /** Records older than the owner's start date that the connector sent and this run did not save; absent when none. */
  readonly records_before_start_date?: number;
  readonly records_emitted?: number | null;
  /**
   * Set while this run waits for DataConnect to finish saving (the server answered a batch busy); `since` is when
   * the wait began. Absent otherwise, and always for a run that has ended.
   */
  readonly waiting_for_save?: { readonly since: string };
  /**
   * Whether this run was dispatched `recovery_only` (drains pending detail
   * gaps only; performs no forward/list-pass inventory scan). Read directly
   * off the terminal event's `recovery_only` flag
   * (`runtime/index.js` `buildRunTerminalData`). A recovery-only run's own
   * `collection_facts` is ALWAYS `null` by design (`buildCollectionFacts`'s
   * `recoveryOnly` branch) — it did not measure any stream, list-pass or
   * detail-recovered, so it carries no forward coverage evidence of its own.
   * `coverageClassifyingRun` reads this to decide whether a terminal
   * recovery-only success should defer to the last run that DID measure
   * (`lastSuccessfulRun`) rather than being read as a fresh "no evidence"
   * verdict that wipes prior proven coverage.
   */
  readonly recovery_only: boolean;
  readonly reported_records_emitted?: number | null;
  readonly run_id: string | undefined;
  /**
   * `run_history.scheduler_managed` for this row. `true` only for a run this
   * connection's own scheduler produced (or the legacy/back-filled default —
   * see `db.ts`'s `scheduler_managed` migration). A local-device connection's
   * `lastRun`/`lastSuccessfulRun`/`latestSettledRun` is normally quarantined
   * (never authoritative for health) because a local collector's server-side
   * `run_history` rows are typically foreign/historical artifacts, not this
   * connection's own evidence. This field is the proof that lets a genuinely
   * own, current, scheduler-managed run escape that quarantine instead of
   * being discarded regardless of how proven its evidence is. Optional and
   * defaults to falsy (still quarantined) so fixtures/readers that predate
   * this field keep their exact prior behavior.
   */
  readonly scheduler_managed?: boolean;
  readonly started_at: string;
  readonly status: string;
  readonly terminal_reason: string | null;
  /** What started the run (`manual`, `scheduled`, `retry`, `webhook`), from the terminal event. Absent for runs recorded before it was kept. */
  readonly trigger_kind?: string;
  readonly yield_counts_present?: boolean;
}

export interface PendingDetailGapSummary {
  readonly display_waiting_count?: number;
  /**
   * Recovery-attempt count for the gap (`connector_detail_gaps.attempt_count`).
   * `rowToGap` returns it; the source-pressure backlog rollup reads it as the
   * cooldown governor's `attemptCount`. Optional/`unknown` because not every
   * gap projection populates it.
   */
  readonly attempt_count?: unknown;
  readonly connector_instance_id?: unknown;
  /** `connector_detail_gaps.created_at`: when the gap first failed. Read by the collection report's waiting-items grouping. */
  readonly created_at?: unknown;
  /**
   * Durable `connector_detail_gaps.detail_locator_json`, as parsed by
   * `rowToGap`. Optional/`unknown` because not every gap projection populates
   * it. Read by {@link isLocalCollectorRunnerGap} to tell a local-collector
   * runner condition (`kind: "local_collector_gap"`) from a real stream gap.
   */
  readonly detail_locator?: unknown;
  readonly last_attempt_at?: unknown;
  /**
   * Durable `connector_detail_gaps.last_error_json`, as parsed by `rowToGap`.
   * Optional/`unknown` because only the terminal-gap unfillable-proof read
   * (`listTerminalGapsForConnector`) populates it; the ordinary pending-gap
   * projection never needed it before {@link isProvenUnfillableGap}.
   */
  readonly last_error?: unknown;
  readonly next_attempt_after?: unknown;
  readonly reason?: unknown;
  /** `false` = permanent source loss; excluded from every recovery-derived field. */
  readonly retryable?: unknown;
  readonly source?: unknown;
  readonly status?: unknown;
  readonly stream?: unknown;
  readonly updated_at?: unknown;
}

interface TerminalGapStreamEvidence {
  readonly unfillableAccounted: boolean;
  readonly retryExhausted: boolean;
  /** Open (terminal, not recovered, not removed) items DataConnect set aside on this stream. */
  readonly setAside: number;
  /** Open terminal items that cannot be copied: set aside, or lost for good. */
  readonly permanentItems: number;
  readonly permanentReasons: readonly PermanentReasonBucket[];
  /** The terminal read stopped at its row cap, so these counts are a floor. */
  readonly capped: boolean;
}

interface DetailGapProjection {
  readonly gaps: readonly PendingDetailGapSummary[];
  readonly distinctWaitingGaps?: readonly PendingDetailGapSummary[] | null;
  /**
   * Per stream, the reason on its latest pending retryable gap, read straight
   * from the store (not from `gaps`, which is the recovery list: it omits a gap
   * that is cooling down and is in fair-serving order). Empty when unmeasured,
   * so nothing is shown rather than a guess.
   */
  readonly latestGapReasons: readonly LatestPendingGapReason[];
  /**
   * The `limit` applied to the pending-gap read. When `gaps.length` reaches it
   * the listing is a bounded page, so any count derived from it (the
   * source-pressure backlog `pending`) is a floor, not an exact total.
   */
  readonly readLimit: number;
  /**
   * Exact count of source-pressure detail gaps in the `recovered` status for
   * this connector, in the same connector-wide + reason scope as the pending
   * read. `null` when no count-by-status aggregate could be run (the store does
   * not expose it, or the aggregate failed) — never a fabricated `0`.
   */
  readonly recovered: number | null;
  /**
   * Exact count of detail gaps in the `terminal` status (§10-A — permanently
   * unfillable). NOT reason-scoped. `null` when unmeasured — never a fabricated
   * `0`. Surfaces the "N no longer retrievable" count so the UI tells the truth
   * about 100% (§6.3).
   */
  readonly terminal: number | null;
  readonly terminalByStream: ReadonlyMap<string, number> | null;
  /**
   * Exact open-gap totals per stream from one GROUP BY, or null when that count could not be read (the
   * store lacks it or it failed): the report then carries floors and the console says nothing about totals.
   */
  readonly openGapCounts: ReadonlyMap<string, OpenGapStreamCounts> | null;
  /** Durable terminal-row evidence, or null when the read was unavailable. */
  readonly terminalGapEvidence: ReadonlyMap<string, TerminalGapStreamEvidence> | null;
  readonly unreliable: boolean;
}

/** The waiting and lost details as readers of completeness see them: those of a left-out stream are owed by nobody. */
function withoutLeftOutDetails(details: DetailGapProjection, leftOut: ReadonlySet<string>): DetailGapProjection {
  if (leftOut.size === 0) {
    return details;
  }
  const owed = <T extends { readonly stream?: unknown }>(rows: readonly T[]): readonly T[] =>
    rows.filter((row) => !leftOut.has(String(row.stream)));
  const owedByStream = <T>(byStream: ReadonlyMap<string, T> | null): ReadonlyMap<string, T> | null =>
    byStream && new Map([...byStream].filter(([stream]) => !leftOut.has(stream)));
  const gaps = owed(details.gaps);
  const terminalLeftOut = [...leftOut].reduce((sum, stream) => sum + (details.terminalByStream?.get(stream) ?? 0), 0);
  return {
    ...details,
    ...(details.distinctWaitingGaps ? { distinctWaitingGaps: owed(details.distinctWaitingGaps) } : {}),
    gaps,
    latestGapReasons: owed(details.latestGapReasons),
    openGapCounts: owedByStream(details.openGapCounts),
    // A full page stays a full page: what follows it was not read.
    readLimit: details.gaps.length >= details.readLimit ? gaps.length : details.readLimit,
    terminal: details.terminal === null ? null : Math.max(0, details.terminal - terminalLeftOut),
    terminalByStream: owedByStream(details.terminalByStream),
    terminalGapEvidence: owedByStream(details.terminalGapEvidence),
  };
}

export interface ConnectorDetailGapStoreLike {
  countGapsByStatusByStreamForConnector?: (
    connectorId: string,
    options: { status: string; connectorInstanceId?: string | null }
  ) => Promise<readonly { stream?: unknown; count?: unknown }[]> | readonly { stream?: unknown; count?: unknown }[];
  /** Exact open (pending and terminal) gap counts by stream, status, reason and retryable flag, per connection. */
  countOpenGapsByStreamForConnectorInstanceIds?: (
    scope: PersonScope,
    connectorInstanceIds: readonly string[]
  ) => Promise<Map<string, readonly OpenGapCountRow[]>> | Map<string, readonly OpenGapCountRow[]>;
  countGapsByStatusByStreamForConnectorInstanceIds?: (
    connectorInstanceIds: readonly string[],
    options: { status: string }
  ) => Promise<Map<string, ReadonlyMap<string, number>>> | Map<string, ReadonlyMap<string, number>>;
  countGapsByStatusForConnector?: (
    connectorId: string,
    options: { status: string; reasons?: readonly string[] | null; connectorInstanceId?: string | null }
  ) => Promise<number> | number;
  countGapsByStatusForConnectorInstanceIds?: (
    connectorInstanceIds: readonly string[],
    options: { status: string; reasons?: readonly string[] | null }
  ) => Promise<Map<string, number>> | Map<string, number>;
  latestPendingGapReasonsByStream?: (
    connectorId: string,
    options?: { connectorInstanceId?: string | null }
  ) => Promise<readonly LatestPendingGapReason[]> | readonly LatestPendingGapReason[];
  listPendingGaps: (input: {
    connectorId: string;
    connectorInstanceId?: string;
    /** Read-only inspection of permanent (`retryable: false`) rows; never feeds scheduling. */
    includeNonRetryable?: boolean;
    limit?: number;
    now?: string;
  }) => Promise<readonly PendingDetailGapSummary[]> | readonly PendingDetailGapSummary[];
  listOwnerDisplayPendingGaps?: (
    scope: PersonScope,
    options: { connectorId: string; connectorInstanceId: string; limit: number }
  ) => Promise<readonly PendingDetailGapSummary[]>;
  listPendingGapsByConnectorInstanceIds?: (
    connectorInstanceIds: readonly string[],
    options?: { limit?: number; now?: string }
  ) => Promise<Map<string, readonly PendingDetailGapSummary[]>> | Map<string, readonly PendingDetailGapSummary[]>;
  listPendingGapsForConnector?: (
    connectorId: string,
    options?: { limit?: number }
  ) => Promise<readonly PendingDetailGapSummary[]> | readonly PendingDetailGapSummary[];
  /**
   * Page-scoped batch equivalent of {@link listTerminalGapsForConnector},
   * keyed only by durable connection identity. `gapsByConnectorInstanceId`
   * carries only instances read IN FULL; an instance whose terminal-gap count
   * exceeded the store's per-instance cap is named in
   * `truncatedConnectorInstanceIds` and carries no rows at all, so a partial
   * row set can never be mistaken for a complete one. Absent on stores that
   * have not implemented the read — the caller then leaves
   * `unfillableAccountedByStream` `null` (unmeasured), exactly as the
   * single-connection path does.
   */
  listTerminalGapsByConnectorInstanceIds?: (
    connectorInstanceIds: readonly string[],
    options?: { rowsPerInstance?: number }
  ) =>
    | Promise<{
        readonly gapsByConnectorInstanceId: ReadonlyMap<string, readonly PendingDetailGapSummary[]>;
        readonly truncatedConnectorInstanceIds: ReadonlySet<string>;
      }>
    | {
        readonly gapsByConnectorInstanceId: ReadonlyMap<string, readonly PendingDetailGapSummary[]>;
        readonly truncatedConnectorInstanceIds: ReadonlySet<string>;
      };
  /**
   * Bounded `status = 'terminal'` gap read for one connector (optionally
   * scoped to one instance), carrying `stream` + `last_error` so the caller
   * can decide, per stream, whether every terminal gap is durably proven
   * unfillable ({@link isStreamFullyUnfillableAccounted}). Absent on stores
   * that have not implemented it yet — the caller then leaves
   * `unfillableAccounted` unset, preserving the prior (never-set) behavior.
   */
  listTerminalGapsForConnector?: (
    connectorId: string,
    options?: { connectorInstanceId?: string | null; limit?: number }
  ) => Promise<readonly PendingDetailGapSummary[]> | readonly PendingDetailGapSummary[];
}

interface ScheduleLike {
  getSchedule: (connectorId: string, options?: { readonly connectorInstanceId?: string }) => Promise<unknown>;
}

export interface ControllerLike {
  isContinuingHistory?: (connectorInstanceId: string) => boolean;
  getBrowserSurfaceRuntimeAllocatorScopeId?: () => string | null;
  /** See `Controller.manualStartAdmissions` in runtime/controller.ts. */
  manualStartAdmissions?: (
    items: readonly { readonly connectorId: string; readonly connectorInstanceId: string; readonly manifest?: ConnectorManifest }[],
    scope: PersonScope
  ) => Promise<ReadonlyMap<string, ManualStartAdmission | null>>;
  /** See `Controller.inspectConnectorImplementations` in runtime/controller.ts. */
  inspectConnectorImplementations?: (
    connectors: readonly { readonly connectorId: string; readonly manifest?: ConnectorManifest }[]
  ) => Promise<ReadonlyMap<string, ConnectorImplementationState>>;
  getBrowserSurfaceRuntimeManagement?: (connectorId: string) => BrowserSurfaceRuntimeManagement;
  getSchedule?: (connectorId: string) => Promise<unknown>;
  /**
   * The controller's existing owner-wide schedule projection. When available,
   * the summaries list reads it once and replays each connection's unchanged
   * schedule object from the resulting instance-id index.
   */
  listSchedules?: () => Promise<readonly unknown[]>;
  /**
   * Scoped batch equivalent of `getSchedule`: the same `scheduleToApi`
   * enrichment (runtime projection, refresh policy, schedule history), but
   * limited to a caller-supplied connection set instead of every owner's
   * schedules. This is what `loadConnectorSummaryProjectionDeps` uses so a
   * page's schedule batch is both scoped AND carries the enriched shape
   * (`trigger_kind`/`automation_mode`/etc.) — a bare store row is not enough.
   */
  listSchedulesForConnections?: (connectorInstanceIds: readonly string[]) => Promise<ReadonlyMap<string, unknown>>;
  observeBrowserSurfaceRuntimeInventory?: () => Promise<BrowserSurfaceRuntimeInventorySnapshot>;
}

/**
 * Durable progress evidence sourced from device-side heartbeats and
 * outboxes. Surfaced for local-device connections that bypass
 * `scheduler_run_history` (records are pushed from a device outbox).
 *
 * The dashboard renders these without inventing precision: "last checked: X"
 * for heartbeat evidence and "last ingest: X" for ingest-batch evidence.
 * When no trusted heartbeat row exists for the `connector_instance_id`, the
 * field is `null` and the dashboard falls back to its existing
 * scheduler-based labels.
 *
 * Scoped strictly to `connector_instance_id` to prevent one device's
 * heartbeat from painting another device's pill.
 */
export interface LocalDeviceProgress {
  readonly reading_stopped?: { since: string; reason: "limited" | "skipped" | "incomplete" | "blocked"; device_name: string | null };
  readonly device_name?: string | null;
  readonly source_instance_id?: string | null;
  readonly last_heartbeat_at: string | null;
  readonly last_heartbeat_status: string | null;
  readonly last_ingest_at: string | null;
  readonly manifest_generation: number | null;
  /**
   * Connection-level rollup of the per-source outbox diagnostics the
   * device reports on its heartbeats (pending, retrying, stale leases,
   * dead letters, backlog, leased, succeeded, total, and an optional
   * earliest-pending timestamp). Summed across this connection's trusted
   * source instances; `null` when no trusted source reported counts.
   *
   * Owner-only diagnostics. Carries only non-negative integers and an
   * optional ISO timestamp — never a filesystem path, queue name, device
   * token, hostname, or record payload. `records_pending` is the legacy
   * single-number summary; `outbox_counts.pending` is its breakdown peer.
   */
  readonly outbox_counts: OutboxDiagnosticCounts | null;
  readonly records_pending: number | null;
  readonly source_count: number;
}

export interface AcquisitionBatchSummary {
  readonly accepted_count: number | null;
  readonly acquisition_method: string | null;
  readonly batch_id: string;
  readonly date_range: { readonly end: string | null; readonly start: string | null };
  readonly detected_format: string | null;
  readonly duplicate_count: number | null;
  readonly failed_count: number | null;
  readonly media_coverage: unknown;
  readonly parsed_count: number | null;
  readonly skipped_count: number | null;
  readonly status: string;
  readonly uploaded_file_name: string | null;
  readonly warnings: readonly string[];
}

export interface AcquisitionCoverageSummary {
  readonly latest_batch: AcquisitionBatchSummary | null;
  readonly recent_batches: readonly AcquisitionBatchSummary[];
}

export interface ConnectorImplementationSummary {
  readonly connector_id: string;
  readonly state: ConnectorImplementationState | "unknown";
}

export interface ConnectorSummary {
  /**
   * Owner/control-plane acquisition evidence. This is how manual exports,
   * device sync, future backup imports, and browser/API batches stay visible as
   * coverage provenance without changing grant-scoped read surfaces.
   */
  readonly acquisition_coverage: AcquisitionCoverageSummary | null;
  /** Reason recorded by the boot auto-enrollment pass when no schedule exists. */
  readonly auto_enroll_skip_reason?: string | null;
  /**
   * Per-stream Collection Report derived on read from the latest run's runtime
   * `collection_facts` block plus this connection's freshness / refresh-policy /
   * attention evidence (`define-connector-progress-evidence-contract`,
   * Tranche C). Owner/control-plane surface only — never on grant-scoped `/v1`.
   * Each entry carries a derived coverage condition and forward disposition; a
   * stream with no declared considered denominator reads `unknown`, never
   * `complete`. Empty when no in-scope stream universe exists.
   */
  readonly collection_report: readonly CollectionReportEntry[];
  readonly connection_health: ConnectorConnectionHealth;
  readonly connection_id: string;
  readonly connection_added_at?: string | null;
  readonly connection_has_sibling?: boolean;
  readonly connection_account_identity?: string | null;
  readonly connection_account_label?: string;
  /** Only on an archived entry: what survives of the removed data source (see `archivesForConnectionBindings`). */
  readonly archive?: ArchivedEntryFacts;
  readonly connector_display_name: string;
  readonly connector_id: string;
  /**
   * Whether this server has an implementation to run this connection's
   * connector, from `Controller.inspectConnectorImplementations`. `state:
   * "not_installed"` is the condition in which a run is refused with
   * `connector_not_installed`; `connector_id` is the bare key the owner
   * install route (`POST /v1/owner/connector-install/update`) accepts. `null`
   * for local-device connections (they never run through the controller) and
   * when the controller cannot answer; `state: "unknown"` when the lookup
   * failed. Presence only: install bytes are verified when a run starts.
   */
  readonly connector_implementation: ConnectorImplementationSummary | null;
  readonly connector_instance_id: string;
  /**
   * Whether an ordinary manual start of this connection would be admitted now, from the controller's own
   * `runNow` preconditions (`Controller.manualStartAdmissions`): `{ admitted: true }`, or `{ admitted: false,
   * reason, until }` with the code `runNow` would refuse with and, when known, when the refusal ends. This is
   * the only fact a surface may read to show or hide "Sync now"; the last run's stop is a suggestion, never a
   * refusal. `null`: no answer (a device-backed or inactive connection, a controller that cannot answer, or a
   * check that failed), which is unknown, not admitted and not refused.
   */
  readonly manual_start: ManualStartAdmission | null;
  /**
   * Provider coverage-horizon/provenance disclosures for this connection —
   * see `runtime/coverage-horizon.ts`. PURE PASS-THROUGH: this field is
   * NEVER read by `connection_health`, `rendered_verdict.pill/channel`, or
   * any classification step. It is owner-facing detail disclosure only.
   * Empty when the caller did not read horizon evidence (the default for
   * every call site not explicitly wired to
   * `ConnectorCoverageHorizonStore.getCurrentCoverageHorizons`) — absence
   * here means "not read," never "confirmed absent."
   */
  readonly coverage_horizons: readonly ConnectionCoverageHorizon[];
  /**
   * What the local coverage on this row is a fact about: the run, its release
   * digest, and the collection revision and time it was committed at. `null`
   * when no current local proof backs the coverage shown.
   */
  readonly coverage_as_of: LocalCoverageAsOf | null;
  readonly display_name: string;
  readonly freshness: Freshness;
  /** Last completed collector run or declared record emission, independent of scheduler history. */
  readonly last_device_sync_at?: string | null;
  /** Counts of stored kinds hidden from the owner feed because the device profile retired them. */
  readonly older_record_kinds?: readonly { readonly stream: string; readonly record_count: number }[];
  /**
   * Set after an update changed how the source names its records on a connection with records from before it: they keep
   * their old names, so importing the same data again adds a second copy. `deleted_record_count` of them were deleted by
   * the owner and may return.
   */
  readonly records_renamed?: { readonly deleted_record_count: number };
  /** Deletions the source asked for that are not carried out: `held` waits for the owner's answer, `waiting` for the end of a complete sync. */
  readonly requested_deletions?: RequestedDeletionNotice;
  /** The kinds of data the owner chose not to keep. They are in no report and count as nothing missing. Omitted when none. */
  readonly left_out_streams?: readonly string[];
  readonly last_run: ConnectorRunSummary | null;
  readonly last_successful_run: ConnectorRunSummary | null;
  readonly scheduled_failure_streak?: number | null;
  /** `started_at` of the first failed scheduled run after the last scheduled success, sent only when the newest settled run is that streak's own last failure. `null`: the streak is not behind the current state (a later manual run). Absent: a reference that does not report it. */
  readonly scheduled_failure_streak_since?: string | null;
  /**
   * An older history is still coming in, read in parts (`historyImport`, the same answer the scheduler starts the next
   * part from). `continuing`: more is waiting. `stopped`: recent runs said so but got no further. Absent: none under way.
   */
  readonly history_import?: { readonly state: HistoryImport["state"]; readonly continuing_after_sync_now?: true };
  /**
   * Which automatic try the newest settled run was (`getSavingStop`: 0 when a person or the schedule started it),
   * sent only while that run stopped because DataConnect could not save. With `savingStopStep` it says whether an
   * automatic try is still coming or the last one has failed. `null`: the newest run did not stop that way.
   */
  readonly saving_resume_tries?: number | null;
  /**
   * The newest run ended a chain of saving stops: the last automatic try (the third) either stopped because DataConnect
   * could not save or was cut short when DataConnect closed, and none comes after it. Said as its own fact so the words
   * never infer it from how the run ended: a run cut short reads as an interruption, which hides that saving stopped.
   * Only a person can start the next sync.
   */
  readonly saving_chain_spent?: boolean;
  /** How long a save may stall before a sync stops, in effect now (ms); sent with `saving_resume_tries`, so the words name the real limit. */
  readonly saving_stalled_after_ms?: number | null;
  /**
   * Push-mode (local-device exporter) durable progress evidence. `null`
   * for scheduler-managed connections and for local-device connections
   * with no trusted heartbeat row yet.
   */
  readonly local_device_progress: LocalDeviceProgress | null;
  /**
   * The manifest-declaration evidence component from the maintained
   * connector-summary evidence row (design.md "Orthogonal projection
   * evidence"): `current` when the stored connector manifest was
   * successfully parsed with a non-empty streams array, `unavailable` when
   * it is missing/malformed. Feeds `ProjectionReliable` when non-current.
   * Spec: openspec/changes/reconcile-active-summary-evidence.
   */
  readonly manifest_declaration: {
    readonly state: "current" | "unavailable" | "failed";
    readonly as_of: string | null;
    readonly reason_code: string | null;
  };
  readonly manifest_version: string | null;
  /**
   * Top-level mirror of `connection_health.next_action`. Mirrored at the
   * row level so the dashboard list view does not have to peer inside
   * the health snapshot to render a CTA chip. `null` when the
   * connection does not need owner action.
   */
  readonly next_action: NextAction | null;
  /**
   * The one closed owner-facing state for this source (Wave 10a, 2026-07-09
   * state-model convergence). Derived from `rendered_verdict` and `schedule`
   * by `deriveOwnerState` (`owner-state.ts`); console surfaces consume this
   * instead of re-deriving their own status/actionability taxonomy.
   * `resolver` is a closed server-side contract, never owner-facing copy.
   */
  readonly owner_state: OwnerState;
  /**
   * The record-snapshot evidence component from the maintained
   * connector-summary evidence row (design.md "Orthogonal projection
   * evidence"): `current` once the canonical-records checkpoint this row's
   * stream_records/total_records were computed against matches the live
   * checkpoint. Feeds `ProjectionReliable` when non-current.
   * Spec: openspec/changes/reconcile-active-summary-evidence.
   */
  readonly record_snapshot: {
    readonly state: "current" | "unobserved" | "stale" | "failed";
    readonly as_of: string | null;
    readonly reason_code: string | null;
  };
  readonly refresh_policy: unknown;
  /**
   * Synthesized owner verdict — the single object every owner-facing surface
   * renders. Computed server-side by `synthesizeConnectorVerdict`; forwarded
   * verbatim alongside `connection_health` exactly as the design specifies.
   * `detail` and `trace` are owner-only; use `toGrantScopedVerdict` before
   * forwarding to grant-scoped clients.
   */
  readonly rendered_verdict: RenderedVerdict;
  /**
   * Storage bytes by retention class. `total_retained_bytes` is kept for
   * compatibility; this breakdown lets the operator distinguish current live
   * records from retained change history.
   */
  readonly retained_bytes?: RetainedBytesBreakdown | null;
  /**
   * The retained-bytes evidence component from the maintained
   * connector-summary evidence row (design.md "Orthogonal projection
   * evidence"): `current` when a clean, current `retained_size_connection`
   * row backs `retained_bytes` above; `unobserved`/`stale`/`failed`
   * otherwise, in which case `retained_bytes` reads `null` rather than a
   * fabricated value. Unlike `manifest_declaration`/`record_snapshot`/
   * `terminal_facts`, this component does NOT feed `ProjectionReliable`
   * (design.md "Health boundary": retained-byte failure makes byte fields
   * unavailable but never by itself degrades connection health).
   * Spec: openspec/changes/reconcile-active-summary-evidence.
   */
  readonly retained_bytes_evidence: {
    readonly state: "current" | "unobserved" | "stale" | "failed";
    readonly as_of: string | null;
    readonly reason_code: string | null;
  };
  /** Durable connector-instance lifecycle state. Revoked rows remain owner-visible. */
  readonly revoked_at: string | null;
  readonly schedule: unknown;
  readonly source_binding_kind: string | null;
  /** Whether signing in again returns to this same connection. See {@link signInReturnsToConnection}. */
  readonly sign_in_returns_to_this_connection: boolean;
  /** What the connection saved to sign in with, as its connector declares it ("api_key", "username_password"). Null when it saved nothing. */
  readonly credential_kind: string | null;
  /**
   * The connection's source kind and non-secret source-binding kind. Owner
   * surfaces route repair BINDING-FIRST from this: a browser-session binding
   * (`browser_collector`/`browser_enrollment_shell`) repairs by browser/session
   * repair, not static-secret credential capture, even when the connector also
   * supports a static secret. Connection-scoped fact, not a connector capability.
   */
  readonly source_kind: string;
  /**
   * Provider-neutral Sources-list visibility, derived from `source_binding`
   * by `deriveSourceVisibility`. `"archived"` is reserved for a PURE
   * recovered historical fragment: a `historical_archive` binding whose
   * `recovery_reason` is exactly `"connection_metadata_missing"` AND that
   * carries no UAT-transfer marker. Every other row — including a
   * `historical_archive` binding that DOES carry a UAT-transfer marker (a
   * manual/UAT-imported source, not a bare recovered fragment) and every
   * active/promoted connection — is `"active"`.
   *
   * `"archived"` means PRESERVED BUT NOT COLLECTING: the records are real
   * and readable, and no collection will ever resume for this row: the
   * connection store refuses every status write that would make it collect
   * (`server/recovered-fragment.ts` decides what a fragment is, for both). It
   * is NOT a hidden state. The Sources list renders these under their own
   * "Archived" group (`sources-view-model.ts`), because a record that
   * exists and is shown nowhere violates the standing principle that no
   * data known to the system may be invisible in the UI.
   *
   * The distinction that must not be lost: an archived source is dead, so
   * no surface may give it a live-looking verdict or an action that implies
   * collection could resume (see `isArchivedSource` in
   * `source-actionability.ts`). This never removes or mutates the stored
   * connection.
   *
   * `"setup_failed"` is reserved for a revoked retired-setup-shell binding
   * (`browser_enrollment_shell`/`static_secret_draft`/`manual_upload_draft`)
   * that NEVER had a successful run. Such a row only reaches synthesis at all
   * because `listSourcesVisibleIdentityPage`'s Sources-only escape (see
   * `NEVER_SUCCEEDED_SETUP_SHELL_ESCAPE_SQLITE`/`..._POSTGRES` in
   * `connector-instance-store.ts`) already excludes every setup shell WITH a
   * successful run — a successful run promotes the connection to its own
   * `active` row, and that row, not the spent shell, is what should render.
   * Every setup shell `deriveSourceVisibility` sees is therefore guaranteed
   * never-succeeded; it does not re-check run history itself. Holds zero
   * records by construction (no run ever emitted any) and must never render
   * a "Reconnect" action — there is nothing to reconnect, only a fresh
   * attempt to make (see `isSetupFailedSource` in `source-actionability.ts`).
   */
  readonly source_visibility: "active" | "archived" | "setup_failed";
  /** Total server-owned work classification derived from `owner_state.resolver`. */
  readonly source_work: SourceWorkGroup;
  readonly status: string | null;
  readonly stream_count?: number;
  /**
   * Retained record totals by stream, derived from the retained-size projection
   * already loaded for the connector summary. Owner/control-plane surface only;
   * this is "what data is here", distinct from `collection_report`, which is
   * latest-run coverage/progress evidence.
   */
  readonly stream_records: readonly StreamRecordSummary[];
  readonly streams: string[];
  /**
   * The terminal-facts evidence component from the maintained
   * connector-summary evidence row (design.md "Orthogonal projection
   * evidence"): `unobserved` before any completed fold pass;
   * `current` once checkpointed, including an honestly-empty terminal
   * history (never conflated with "never observed"). Feeds
   * `ProjectionReliable` when non-current.
   * Spec: openspec/changes/reconcile-active-summary-evidence.
   */
  readonly terminal_facts: {
    readonly state: "current" | "unobserved" | "stale" | "failed";
    readonly event_seq: number | null;
    readonly as_of: string | null;
    readonly reason_code: string | null;
  };
  /** Shared terminal setup disposition for a draft, or null otherwise. */
  readonly terminal_setup_disposition: SetupTerminalDisposition | null;
  readonly total_records: number;
  /**
   * Orthogonal state for `total_records`, the same `count_state` contract
   * `StreamRecordSummary` already applies per-stream (Sol P1.3): when the
   * observation barrier's evidence row is `record_snapshot.state !==
   * "current"`, the stored `total_records` value predates the failure —
   * kept as a non-authoritative hint (never nulled/zeroed), but this field
   * reads `"stale"` rather than `"known"`/`"known_zero"` so a consumer
   * never renders a failed snapshot's carried-over number as an
   * authoritative exact count. Optional so existing non-evidence-backed
   * callers of this shape are unaffected; `projectConnectorSummaryForInstance`
   * always populates it when the observation barrier produced an evidence
   * row (`"known"`/`"known_zero"` when current, `"stale"` when not,
   * `"unobserved"` when no evidence row exists yet).
   */
  readonly total_records_state?: "known" | "known_zero" | "unobserved" | "stale" | "unknown";
  readonly total_retained_bytes?: number | null;
}

/**
 * Fable ruling (terminal-read-architecture-fable-0730.md §8, R8.1): the
 * `identity_inventory` profile's pinned field set. Pure connection identity +
 * stream membership — no health, evidence-component, run, schedule, or
 * runtime field. `streams` is the evidence-row's declared∪observed union
 * (R8.2), read as stored, never re-derived from record tables. `toConnectionFacet`
 * (`explore-data-assembler.ts`) accepts this shape or the full `ConnectorSummary`
 * interchangeably — both carry the same five identity fields plus `streams`.
 */
export interface ConnectorIdentityInventorySummary {
  /** Only on an archived entry: what survives of the removed data source (see `archivesForConnectionBindings`). */
  readonly archive?: ArchivedEntryFacts;
  readonly connection_account_label: string;
  readonly connection_added_at: string | null;
  readonly connection_has_sibling: boolean;
  readonly connection_id: string;
  readonly connector_display_name: string;
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly display_name: string;
  /** `"pending"` when no `connector_summary_evidence` row exists yet (declared-only). */
  readonly membership_state: "complete" | "pending";
  /** See {@link ConnectorSummary.source_visibility}: an archived entry is named apart from connected accounts. */
  readonly source_visibility: "active" | "archived" | "setup_failed";
  readonly streams: string[];
}

/**
 * `retained_count_summary` profile (design doc add-source-perf-design-agy-
 * 0730.md; Fable ruling terminal-read-architecture-fable-0730.md §2 R4/R5,
 * §3 G2/G4 — same one-projection-N-profiles pattern as `identity_inventory`,
 * R8.1). The pinned field set is exactly Add Source's `existing-sources-by-
 * connector.ts` consumption: identity + `total_records`/`total_records_state`
 * (evidence-row canonical count) + `acquisition_coverage.latest_batch`
 * (owner acquisition provenance) — no health/run/schedule/runtime field, no
 * `recent_batches` (Add Source renders only the latest batch).
 */
export interface ConnectorRetainedCountSummary {
  readonly acquisition_coverage: { readonly latest_batch: AcquisitionBatchSummary | null } | null;
  readonly connection_id: string;
  readonly connector_display_name: string;
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly display_name: string;
  readonly revoked_at: string | null;
  /** See {@link ConnectorSummary.source_visibility}: an archived entry is no connected account. */
  readonly source_visibility: "active" | "archived" | "setup_failed";
  readonly status: string;
  readonly total_records: number;
  readonly total_records_state: "known" | "known_zero" | "unobserved" | "stale" | "unknown";
}

export interface ConnectorDetail {
  readonly acquisition_coverage: AcquisitionCoverageSummary | null;
  /** See {@link ConnectorSummary.collection_report}. Derived on read on the detail surface too. */
  readonly collection_report: readonly CollectionReportEntry[];
  /**
   * `null` when `connection_resolution` is not `"resolved"` — design.md
   * "Central consumer and cache boundary" requires the zero/ambiguous
   * catalog detail to OMIT connection health, never fabricate a connector-
   * wide or zeroed snapshot. A consumer must treat `null` here as "no single
   * connection's health is resolvable," not as an absence of any problem.
   */
  readonly left_out_streams?: readonly string[];
  readonly connection_health: ConnectorConnectionHealth | null;
  readonly connection_id: string;
  /** See {@link ConnectorSummary.coverage_as_of}; `null` when no single connection resolved. */
  readonly coverage_as_of: LocalCoverageAsOf | null;
  /**
   * How this connector-keyed detail resolved to an owner connection
   * (design.md "Central consumer and cache boundary"): `resolved` when
   * exactly one connection exists for this connector_id, so every other
   * field below reflects that single connection's barrier-backed
   * evidence. `unresolved` when the connector is registered but the owner
   * has zero connections for it yet (a normal, common state — e.g. right
   * after registering a connector, before connecting). `ambiguous` when 2+
   * connections share this connector_id and none is addressed
   * unambiguously. `unresolved`/`ambiguous` OMIT per-connection health/counts
   * (`connection_health`/`total_records` read `null`) rather than merging
   * sibling evidence or fabricating a zero count — zero is a real count
   * claim, not the same thing as "unresolvable." `streams` is NOT emptied:
   * declared stream NAMES are a connector-level catalog fact owned by the
   * registered manifest, not per-connection evidence, so they still appear
   * (each entry's own `record_count` reads `null`, the genuinely
   * per-connection fact — see `buildUnresolvedConnectorDetail`).
   */
  readonly connection_resolution: "resolved" | "unresolved" | "ambiguous";
  readonly connector_id: string;
  readonly display_name: string;
  readonly freshness: Freshness;
  readonly last_run: ConnectorRunSummary | null;
  readonly last_successful_run: ConnectorRunSummary | null;
  readonly scheduled_failure_streak?: number | null;
  readonly manifest_excerpt: ManifestExcerpt;
  readonly manifest_version: string | null;
  /** See `ConnectorSummary.next_action`. `null` also when `connection_health` is `null`. */
  readonly next_action: NextAction | null;
  readonly object: "ref_connector_detail";
  /** See {@link ConnectorSummary.owner_state}. `null` when `connection_resolution` is not `"resolved"`. */
  readonly owner_state: OwnerState | null;
  readonly recent_runs: ConnectorRunSummary[];
  /** See {@link ConnectorSummary.rendered_verdict}. `null` when `connection_resolution` is not `"resolved"`. */
  readonly rendered_verdict: RenderedVerdict | null;
  readonly schedule: unknown;
  // Detail carries richer per-stream projection; the list surface
  // (ConnectorSummary) only needs the stream name array. Empty when
  // `connection_resolution` is not `"resolved"` — omitted, not zeroed.
  readonly streams: StreamSummary[];
  /** `null` when `connection_resolution` is not `"resolved"` — see the field's doc above. */
  readonly total_records: number | null;
  /**
   * Orthogonal state for `total_records` — see
   * {@link ConnectorSummary.total_records_state}. `"unobserved"` for the
   * unresolved/ambiguous detail shape (no per-connection evidence to have a
   * state at all), matching `total_records: null` there.
   */
  readonly total_records_state: "known" | "known_zero" | "unobserved" | "stale" | "unknown";
}

interface PendingConsentRow {
  readonly approval_id: string | null;
  readonly created_at: string;
  readonly device_code: string;
  readonly params_json: string;
  readonly user_code: string;
}

interface PendingOwnerDeviceRow {
  readonly approval_id: string | null;
  readonly client_id: string;
  readonly created_at: string;
  readonly device_code: string;
  readonly user_code: string;
}

interface ConsentRequestEnvelope {
  client?: {
    client_display?: { name?: string | null } | null;
    client_id?: string;
    registration_mode?: string;
    cannot_renew?: true;
    set_up_on_server?: true;
  };
  entries?: unknown[];
  request_kind?: string;
  selection?: {
    access_mode?: string;
    purpose_code?: string;
    purpose_description?: string;
    streams?: unknown[];
  };
  source_binding?: { kind?: string; id?: string };
}

interface SourcePreview {
  readonly id: string;
  readonly kind: "connector" | "provider_native";
}

interface ConsentApproval {
  readonly approval_id: string;
  /** The console must send batch rows through hosted source review. */
  readonly batch: boolean;
  readonly client: RefApprovalClient | null;
  readonly client_id: string | null;
  readonly created_at: string;
  /** The stored request cannot be read: it can be dismissed, never approved. */
  readonly damaged: boolean;
  readonly grant_preview: {
    readonly access_mode: string | null;
    readonly purpose_code: string | null;
    readonly purpose_description: string | null;
    readonly source: SourcePreview | null;
    readonly streams: unknown[];
  };
  readonly kind: "consent";
  readonly object: "approval";
  // request_uri is intentionally projected as null on the operator console.
  // The canonical request_uri embeds the live device_code, which (via
  // `/consent/approve`) is bearer-equivalent. Owner approve/deny flows
  // resolve approval_id -> device_code on the AS side.
  readonly request_uri: null;
  // user_code is intentionally NOT projected. It is the human verifier
  // shown during the device flow and combined with owner-session auth
  // becomes part of the takeover chain. The dashboard's owner approve/deny
  // path uses approval_id instead.
  readonly user_code: null;
}

interface OwnerDeviceApproval {
  readonly approval_id: string;
  readonly client: RefApprovalClient | null;
  readonly client_id: string;
  readonly created_at: string;
  readonly grant_preview: null;
  readonly kind: "owner_device";
  readonly object: "approval";
  readonly request_uri: null;
  readonly user_code: null;
}

type Approval = ConsentApproval | OwnerDeviceApproval;
type PendingConsentApproval = ConsentApproval & {
  /** The client the server validated and stored with this request; see `requestBoundClientFacts`. */
  readonly requestClient: RequestClientFacts | null;
  readonly cannotRenew?: true;
  readonly setUpOnServer?: true;
  readonly requestReturnHost: string | null;
};

export interface TimelineOptions {
  connectorId?: string | null;
  limit?: number;
  order?: "asc" | "desc";
  since?: string | null;
  stream?: string | null;
  timestampMode?: "emitted" | "native";
  until?: string | null;
}

export interface TimelineEntry {
  readonly connector_id: string;
  readonly data: unknown;
  readonly display_timestamp: string;
  readonly emitted_at: string;
  readonly id: string;
  readonly object: "timeline_entry";
  readonly semantic_timestamp: SemanticTimestamp | null;
  readonly stream: string;
  readonly version: number | null;
}

export interface TimelineResponse {
  readonly data: TimelineEntry[];
  readonly meta: {
    readonly bounded: true;
    readonly filters: {
      readonly connector_id: string | null;
      readonly since: string | null;
      readonly stream: string | null;
      readonly until: string | null;
    };
    readonly limit: number;
    readonly ordering: string;
    readonly timestamp_mode: "emitted" | "native";
  };
  readonly object: "list";
}

// ─── Named controller-plane errors ──────────────────────────────────────────

export class RefControlError extends Error {
  readonly code: "connector_invalid" | "not_found";
  constructor(message: string, code: "connector_invalid" | "not_found") {
    super(message);
    this.code = code;
    this.name = "RefControlError";
  }
}

function parseManifest(raw: string, connectorId: string): ConnectorManifest {
  try {
    return JSON.parse(raw) as ConnectorManifest;
  } catch {
    // biome-ignore lint/style/useErrorCause: This compatibility path preserves the established error shape and propagation.
    throw new RefControlError(
      `Connector manifest for ${connectorId} is malformed or no longer valid`,
      "connector_invalid"
    );
  }
}

/**
 * The manifest-declaration result the connector-summary synthesis path
 * needs: whether the CURRENT stored manifest parsed successfully, plus a
 * safe manifest to synthesize against either way. A malformed/unparseable
 * manifest is a real, honest fact about this connection — never a reason
 * to silently drop it from the owner's summary list (design.md "Orthogonal
 * projection evidence": manifest_declaration is independent of every other
 * axis, including whether the connection is otherwise visible).
 */
interface SummaryManifestResolution {
  readonly declarationState: "current" | "unavailable";
  readonly manifest: ConnectorManifest;
  readonly reasonCode: string | null;
}

/**
 * Parse a connector's raw manifest text for connector-summary synthesis,
 * WITHOUT throwing. On success, `declarationState: "current"` and the real
 * parsed manifest. On failure, `declarationState: "unavailable"` and a safe
 * EMPTY manifest placeholder (`{}` — every `ConnectorManifest` field is
 * optional) — never a fabricated capability. Every capability-dependent
 * consumer downstream already reads `manifest.streams ?? []`,
 * `manifest.capabilities?.x`, etc., so an empty placeholder fails those
 * fields closed (empty streams, no capabilities) rather than crashing or
 * inventing a plausible-looking manifest.
 */
// Exported for the run-history backfill stage's legacy connector-wide
// singleton-attribution rule (needs the same manifest-visibility check
// `listConnectorSummaryPage`'s activeVisibleConnectionCount uses).
export function resolveSummaryManifest(raw: string): SummaryManifestResolution {
  try {
    const manifest: unknown = JSON.parse(raw);
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      return {
        declarationState: "unavailable",
        manifest: {},
        reasonCode: "manifest_invalid",
      };
    }
    return { declarationState: "current", manifest: manifest as ConnectorManifest, reasonCode: null };
  } catch {
    return {
      declarationState: "unavailable",
      manifest: {},
      reasonCode: "manifest_unavailable",
    };
  }
}

function buildFreshness(lastUpdated: string | null = null): Freshness {
  return deriveReferenceFreshness({ recordLastUpdatedAt: lastUpdated });
}

function readKnownGapsFromTerminalData(data: Record<string, unknown> | null): unknown[] {
  if (data && Array.isArray(data.known_gaps)) {
    return data.known_gaps;
  }
  return [];
}

/**
 * Read the latest adaptive collection rate controller snapshot for a run,
 * from the already-loaded `run_history.facts_json` — never a spine read
 * (G1). Covers both a terminal row (the rate snapshot is stamped on the
 * terminal event by the runtime, `buildRunTerminalData`) and a still-
 * `running` row: `run.progress_reported` merges `collection_rate` into
 * the running row's `facts_json` at write time
 * (`run-history-writer.ts`'s `RUN_PROGRESS_EVENT_TYPE` branch), so both
 * cases are the same read. Returns `null` when no rate evidence exists
 * (controller never fired a rate-change transition, or the run predates
 * the adaptive rate controller).
 */
function readLatestCollectionRateForRun(facts: Record<string, unknown> | null): CollectionRateSnapshot | null {
  if (isNullish(facts)) {
    return null;
  }
  return parseCollectionRatePayload(facts.collection_rate);
}

/** When the run began waiting for DataConnect to finish saving, from the run's stored facts. */
function readIngestWaitSince(facts: Record<string, unknown> | null): string | null {
  const wait = facts?.ingest_wait;
  const since = wait && typeof wait === "object" ? (wait as { since?: unknown }).since : null;
  return typeof since === "string" && since.length > 0 ? since : null;
}

function isActiveRunSummaryStatus(status: string): boolean {
  return isActiveRunStatus(status);
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function productRunYieldCounts(history: ProductRunHistoryRecord): {
  readonly present: boolean;
  readonly recordsEmitted: number | null;
  readonly reportedRecordsEmitted: number | null;
} {
  const facts = history.factsJson;
  const present =
    facts === null || facts === undefined
      ? true
      : Object.hasOwn(facts, "records_emitted") || Object.hasOwn(facts, "reported_records_emitted");
  return {
    present,
    recordsEmitted: present ? finiteNumberOrNull(history.recordsEmitted) : null,
    reportedRecordsEmitted: present ? finiteNumberOrNull(history.reportedRecordsEmitted) : null,
  };
}

// Runtime diagnostics are written from an arbitrary Error.cause object. Keep
// this read projection closed as well: historical or manually-written rows
// must not turn the owner Sources page into a transport for arbitrary strings.
const OWNER_RUNTIME_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "EAI_AGAIN",
  "EAI_FAIL",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTCONN",
  "ENOTFOUND",
  "EPIPE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ETIMEDOUT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const OWNER_RUNTIME_SYSCALLS = new Set([
  "accept",
  "bind",
  "connect",
  "getaddrinfo",
  "getpeername",
  "getsockname",
  "getsockopt",
  "listen",
  "read",
  "setsockopt",
  "shutdown",
  "write",
]);
function projectRuntimeFailureCode(value: unknown): string | null {
  return typeof value === "string" && OWNER_RUNTIME_ERROR_CODES.has(value) ? value : null;
}

function projectConnectorErrorCode(value: unknown): string | null {
  const connectorCode = boundConnectorErrorCode(value);
  if (connectorCode) {
    return connectorCode;
  }
  return typeof value === "string" && OWNER_RUNTIME_ERROR_CODES.has(value) ? value : null;
}

function projectRuntimeFailureCause(value: unknown): ConnectorRuntimeFailureCauseSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const cause = value as Record<string, unknown>;
  const code = projectRuntimeFailureCode(cause.code);
  const syscall = typeof cause.syscall === "string" && OWNER_RUNTIME_SYSCALLS.has(cause.syscall) ? cause.syscall : null;
  const address = typeof cause.address === "string" && isIP(cause.address) !== 0 ? cause.address : null;
  const port =
    typeof cause.port === "number" && Number.isInteger(cause.port) && cause.port > 0 && cause.port <= 65_535
      ? cause.port
      : null;
  const projected: ConnectorRuntimeFailureCauseSummary = {
    ...(address ? { address } : {}),
    ...(code ? { code } : {}),
    ...(port ? { port } : {}),
    ...(syscall ? { syscall } : {}),
  };
  return Object.keys(projected).length ? projected : null;
}

function projectConnectorRunError(value: Record<string, unknown> | null | undefined): ConnectorRunErrorSummary | null {
  if (!value) {
    return null;
  }
  const causeChain = Array.isArray(value.cause_chain)
    ? value.cause_chain
        .slice(0, 4)
        .map(projectRuntimeFailureCause)
        .filter((cause): cause is ConnectorRuntimeFailureCauseSummary => cause !== null)
    : [];
  const code = projectConnectorErrorCode(value.code);
  const message = boundConnectorErrorMessage(value.message);
  const retryable = typeof value.retryable === "boolean" ? value.retryable : null;
  const origin = value.origin === "runtime" ? "runtime" : null;
  if (!(causeChain.length || code || message || retryable !== null || origin)) {
    return null;
  }
  const displayHint = origin === null ? displayRecoveryHint(value.recovery_hint) : undefined;
  return {
    ...(causeChain.length ? { cause_chain: causeChain } : {}),
    code,
    message,
    origin,
    retryable,
    ...(displayHint ? { recovery_hint: displayHint } : {}),
  };
}

/**
 * Product LIST/detail composition (terminal-read-architecture-fable-0730.md
 * §9/R9.2): a `run_history` row for ANY run kind, composed with the
 * page-scoped active-run/lease overlay. No spine read — `facts_json`
 * (written by the generalized writer and the backfill stage) already
 * carries `collection_facts`/`known_gaps`/`recovery_only`, so this never
 * calls `readRunTerminalEventData`. Read-time synthesis rule is exactly
 * R7.2/R9.2's, using the EXISTING `summarizeEvents` status vocabulary
 * (`in_progress` / `failed` — never a new enum):
 *   row `running` + live lease  -> `in_progress`
 *   row `running` + no lease    -> `failed` (orphaned; same as the old
 *                                  fold's `pickSummaryStatus` outcome for
 *                                  a `run.started`-only window with no
 *                                  active lease)
 *   terminal row                -> stored status, unchanged
 */
export function productRunHistoryToConnectorRunSummary(
  history: ProductRunHistoryRecord | null,
  activeRun: ActiveRunRecord | null
): ConnectorRunSummary | null {
  if (!history) {
    return null;
  }
  const facts = history.factsJson ?? null;
  const yieldCounts = productRunYieldCounts(history);
  const isLive = Boolean(activeRun && history.runId && activeRun.run_id === history.runId);
  const orphaned = history.status === "running" && !isLive;
  let status: string = history.status;
  if (status === "running") {
    status = isLive ? "in_progress" : "failed";
  }
  const terminalKnownGaps = readKnownGapsFromTerminalData(facts);
  // Browser-surface acquisition fails before the connector executor can emit
  // a conventional failure reason. Its canonical terminal event stores the
  // operational reason in the bounded browser-surface facts instead.
  const browserSurfaceFailureReason =
    facts?.browser_surface_status === "surface_failed" && typeof facts.browser_surface_wait_reason === "string"
      ? facts.browser_surface_wait_reason
      : null;
  return {
    actor_type: history.actorType ?? null,
    collection_facts: readCollectionFactsFromTerminalData(facts),
    collection_revision: readCollectionRevision(facts?.collection_revision),
    local_terminal_coverage: readLocalTerminalCoverage(facts, history),
    connector_error: projectConnectorRunError(history.connectorError),
    event_count: 0,
    failure_reason: history.failureReason ?? history.error ?? browserSurfaceFailureReason,
    finished_at: isActiveRunSummaryStatus(status) ? null : history.completedAt,
    first_at: history.startedAt,
    known_gaps: terminalKnownGaps.length > 0 ? terminalKnownGaps : [...history.knownGaps],
    last_at: isActiveRunSummaryStatus(status) ? history.startedAt : history.completedAt,
    ...(recordCount(facts?.records_accepted) !== null ? { records_accepted: facts?.records_accepted as number } : {}),
    ...(recordCount(facts?.records_conflicted) !== null && (facts?.records_conflicted as number) > 0
      ? { records_not_updated: facts?.records_conflicted as number }
      : {}),
    ...(recordCount(facts?.records_before_start_date)
      ? { records_before_start_date: facts?.records_before_start_date as number }
      : {}),
    ...(isActiveRunSummaryStatus(status) && readIngestWaitSince(facts) !== null
      ? { waiting_for_save: { since: readIngestWaitSince(facts) as string } }
      : {}),
    records_emitted: yieldCounts.recordsEmitted,
    recovery_only: facts?.recovery_only === true,
    reported_records_emitted: yieldCounts.reportedRecordsEmitted,
    run_id: history.runId || undefined,
    scheduler_managed: history.schedulerManaged === true,
    started_at: history.startedAt,
    status,
    terminal_reason: orphaned ? "orphaned_started_run" : history.terminalReason ?? null,
    ...(typeof facts?.trigger_kind === "string" ? { trigger_kind: facts.trigger_kind } : {}),
    yield_counts_present: yieldCounts.present,
  };
}

function readLocalTerminalCoverage(
  facts: Record<string, unknown> | null,
  history: {
    readonly connectorInstanceId?: string | null;
    readonly runId?: string | null;
    readonly status: string;
  }
): NonNullable<ConnectorRunSummary["local_terminal_coverage"]> | null {
  const block = facts?.collection_facts;
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return null;
  }
  const coverage = block as Record<string, unknown>;
  if (coverage.schema_version !== 2) {
    return null;
  }
  return {
    coverageEligibilityReason:
      typeof coverage.coverage_eligibility_reason === "string" ? coverage.coverage_eligibility_reason : null,
    // A device terminal commit stamps the connection's collection revision
    // (see `isDeviceTerminalRun`); no server run does. The row's
    // `scheduler_managed` flag is not provenance here.
    eligibleLocalRun:
      history.status === "succeeded" &&
      readCollectionRevision(facts?.collection_revision) !== null &&
      typeof history.connectorInstanceId === "string" &&
      typeof history.runId === "string" &&
      coverage.reference_only === true,
    collectionScope: coverage.collection_scope,
    streams: coverage.streams,
  };
}

function runSummaryMatchesConnection(
  summary: SpineSummary,
  connectorInstanceId: string,
  browserSurfaceProfileKey: string | null
): boolean {
  if (summary.browser_surface_profile_key) {
    return summary.browser_surface_profile_key === (browserSurfaceProfileKey ?? connectorInstanceId);
  }

  const data = summary as SpineSummary & { connector_instance_id?: unknown; connection_id?: unknown };
  return data.connector_instance_id === connectorInstanceId || data.connection_id === connectorInstanceId;
}

export function canUseConnectorWideRunSummaryFallback(input: {
  readonly activeVisibleConnectionCount: number;
  readonly browserSurfaceProfileKey: string | null;
  readonly connectorInstanceId: string;
  readonly summary: SpineSummary;
}): boolean {
  if (input.activeVisibleConnectionCount !== 1) {
    return false;
  }
  if (runSummaryMatchesConnection(input.summary, input.connectorInstanceId, input.browserSurfaceProfileKey)) {
    return true;
  }
  // Browser-backed runs carry a profile key when the runtime knows which
  // browser identity produced the run. A mismatched profile belongs to a sibling
  // or an expired setup shell and must not be borrowed by a singleton fallback.
  if (input.summary.browser_surface_profile_key) {
    return false;
  }
  // Legacy API/static/manual connectors often emitted connector-wide run events
  // before connection_id existed on the spine. When there is exactly one active
  // visible connection for that connector type, the connector-wide run is the
  // only honest source of last-run/freshness evidence for that row.
  return true;
}

// A connection's retained-size projection is reliable evidence for synthesizing
// an exact zero for a declared-but-absent stream only when its maintained
// `retained_size_connection` row exists, is not mid-flight dirty, and has
// computed at least once. A missing row (never ingested/never rebuilt) or a
// dirty row (a write landed and reconcile/rebuild has not caught up) must NOT
// be treated as proof of absence — the stream's true state stays unmeasured.
function isRetainedSizeConnectionReliable(row: RetainedSizeConnectionProjectionRow | undefined): boolean {
  return row !== undefined && row.dirty !== true && row.computed_at !== null;
}

async function getRetainedSizeConnectionRow(
  connectorInstanceId: string
): Promise<RetainedSizeConnectionProjectionRow | undefined> {
  return (await listRetainedSizeConnections({ connectorInstanceId }))[0] as
    | RetainedSizeConnectionProjectionRow
    | undefined;
}

function retainedBytesFromConnectionRow(
  row: RetainedSizeConnectionProjectionRow | undefined
): RetainedBytesBreakdown | null {
  if (!row) {
    return null;
  }
  const recordJsonBytes = Number(row.current_record_json_bytes || 0);
  const recordChangesJsonBytes = Number(row.record_history_json_bytes || 0);
  const blobBytes = Number(row.blob_bytes || 0);
  return {
    blob_bytes: blobBytes,
    record_changes_json_bytes: recordChangesJsonBytes,
    record_json_bytes: recordJsonBytes,
    total_bytes: recordJsonBytes + recordChangesJsonBytes + blobBytes,
  };
}

function buildRecordProjectionFromRetainedRows(input: {
  readonly retainedBytes: RetainedBytesBreakdown | null;
  readonly retainedSizeReliable: boolean;
  readonly rows: readonly RecordProjectionRow[];
}): RecordProjection {
  const byStream = new Map<string, StreamProjection>();
  let latest: string | null = null;
  for (const row of input.rows) {
    const recordCount = Number(row.record_count || 0);
    const lastUpdated = row.last_updated || null;
    byStream.set(row.stream, {
      freshness: buildFreshness(lastUpdated),
      last_updated: lastUpdated,
      record_count: recordCount,
    });
    if (lastUpdated && (!latest || lastUpdated > latest)) {
      latest = lastUpdated;
    }
  }
  return {
    byStream,
    freshness: buildFreshness(latest),
    retainedBytes: input.retainedBytes,
    retainedSizeReliable: input.retainedSizeReliable,
    totalRecords: input.rows.reduce((sum, row) => sum + Number(row.record_count || 0), 0),
  };
}

/**
 * The retained-record count a `RecordProjection` can HONESTLY claim, or `null`
 * when it can claim none.
 *
 * `RecordProjection.totalRecords` sums a SPARSE table: a stream row exists only
 * once that stream has been written and measured, so a connection the
 * retained-size projection never measured contributes no rows and sums to `0` —
 * the same value a connection that genuinely holds nothing produces. Reporting
 * that `0` as a count states "we hold none of your data" on the strength of no
 * measurement at all.
 *
 * A zero total is therefore only a real measurement when the connection's
 * retained-size projection is PROVEN clean and computed (`retainedSizeReliable`)
 * — the same proof `projectStreamRecordSummariesWithDeclaredZeros` already
 * requires before it will synthesize an exact per-stream zero. A positive total
 * is a real measurement and always stands on its own.
 */
export function liveRetainedRecordsOrNull(live: RecordProjection): number | null {
  if (live.totalRecords > 0) {
    return live.totalRecords;
  }
  return live.retainedSizeReliable ? 0 : null;
}

function projectStreamRecordSummaries(byStream: ReadonlyMap<string, StreamProjection>): StreamRecordSummary[] {
  return [...byStream.entries()]
    .map(([stream, projection]) => ({
      last_updated: projection.last_updated,
      record_count: projection.record_count,
      stream,
    }))
    .sort((a, b) => a.stream.localeCompare(b.stream));
}

// `retained_size_stream` is sparse: a row exists only for a stream that has
// ever been written, so a manifest-declared stream that genuinely has zero
// records is indistinguishable, at the storage layer, from one that has never
// been measured. Synthesizing an exact `record_count: 0` entry is only honest
// when the connection's retained-size projection is PROVEN fresh and clean
// (`retainedSizeReliable`) — otherwise the declared stream stays absent from
// the result, exactly like today, so existing owner-console rendering keeps
// treating an absent entry as unavailable rather than a fabricated zero.
//
// This only ever ADDS entries; it never changes a real (possibly zero, e.g.
// post-delete) retained row already present in `byStream`, and it never feeds
// back into `stream_count`/`totalRecords`, which stay tied to actual retained
// evidence.
function projectStreamRecordSummariesWithDeclaredZeros(
  byStream: ReadonlyMap<string, StreamProjection>,
  manifestStreams: readonly { readonly name?: string }[] | undefined,
  retainedSizeReliable: boolean
): StreamRecordSummary[] {
  const summaries = projectStreamRecordSummaries(byStream);
  if (!(retainedSizeReliable && manifestStreams) || manifestStreams.length === 0) {
    return summaries;
  }
  const present = new Set(summaries.map((entry) => entry.stream));
  const synthesized = manifestStreams
    .map((stream) => stream.name)
    .filter((name): name is string => typeof name === "string" && name.length > 0 && !present.has(name))
    // `retainedSizeReliable` vouches that the connection's retained-size
    // projection is fresh and clean, but a sparse projection still cannot
    // tell "measured zero" from "never measured" for a stream it has no row
    // for. The synthesized entry stays (callers rely on declared streams
    // being present) while `count_state` states plainly that the zero is
    // unobserved, so no consumer reads it as an exact-zero claim.
    .map((name) => ({ count_state: "unobserved" as const, last_updated: null, record_count: 0, stream: name }));
  if (synthesized.length === 0) {
    return summaries;
  }
  return [...summaries, ...synthesized].sort((a, b) => a.stream.localeCompare(b.stream));
}

async function getConnectorRecordProjection(
  connectorId: string,
  connectorInstanceId?: string,
  snapshot?: RetainedSizeProjectionSnapshot
): Promise<RecordProjection> {
  let rows: RecordProjectionRow[];
  if (connectorInstanceId && snapshot) {
    const connectionRow = snapshot.connectionsByInstanceId.get(connectorInstanceId);
    rows = [...(snapshot.streamsByInstanceId.get(connectorInstanceId) ?? [])];
    return buildRecordProjectionFromRetainedRows({
      retainedBytes: retainedBytesFromConnectionRow(connectionRow),
      retainedSizeReliable: isRetainedSizeConnectionReliable(connectionRow),
      rows,
    });
  }
  if (!connectorInstanceId && snapshot) {
    rows = [...(snapshot.streamsByConnectorId.get(connectorId) ?? [])];
    // No single connection is in scope for a connector-wide (not instance-scoped)
    // read, so there is no one connection row to vouch for a synthesized zero.
    return buildRecordProjectionFromRetainedRows({ retainedBytes: null, retainedSizeReliable: false, rows });
  }
  if (connectorInstanceId) {
    rows = (
      (await listRetainedSizeStreams({ connectorInstanceId })) as unknown as Array<{
        connector_id?: string;
        connector_instance_id?: string;
        stream: string;
        record_count?: number;
      }>
    ).map((row: { connector_id?: string; connector_instance_id?: string; stream: string; record_count?: number }) => ({
      connector_id: row.connector_id,
      connector_instance_id: row.connector_instance_id,
      last_updated: null,
      record_count: Number(row.record_count || 0),
      stream: row.stream,
    })) as unknown as RecordProjectionRow[];
  } else {
    rows = (
      (await listRetainedSizeStreams({})) as unknown as Array<{
        connector_id?: string;
        connector_instance_id?: string;
        stream: string;
        record_count?: number;
      }>
    )
      .filter((row: { connector_id?: string }) => row.connector_id === connectorId)
      .map((row: { connector_id?: string; connector_instance_id?: string; stream: string; record_count?: number }) => ({
        connector_id: row.connector_id,
        connector_instance_id: row.connector_instance_id,
        last_updated: null,
        record_count: Number(row.record_count || 0),
        stream: row.stream,
      })) as unknown as RecordProjectionRow[];
  }
  const connectionRow = connectorInstanceId ? await getRetainedSizeConnectionRow(connectorInstanceId) : undefined;
  return buildRecordProjectionFromRetainedRows({
    retainedBytes: retainedBytesFromConnectionRow(connectionRow),
    retainedSizeReliable: connectorInstanceId ? isRetainedSizeConnectionReliable(connectionRow) : false,
    rows,
  });
}

interface AttentionStoreProjection {
  readonly records: readonly AttentionRecord[];
  readonly unreliable: boolean;
}

interface ConnectorAttentionStoreLike {
  listOpenAttentionForConnection: (input: {
    connectorId: string;
    connectorInstanceId?: string;
    limit?: number;
  }) => Promise<readonly AttentionRecord[]> | readonly AttentionRecord[];
}

/**
 * Bounded read for the durable structured-attention store keyed by
 * connector id (and, when available, connector_instance_id).
 *
 * Returns `{ records, unreliable: false }` when the read succeeded —
 * including when the store has no open attention rows. Returns
 * `{ records: [], unreliable: true }` when the underlying store throws,
 * so callers must mark the projection as `unreliable` to avoid a false
 * healthy when attention evidence cannot be read.
 *
 * Terminal-gate revision (2026-07-29): this used to also call
 * `expireDueAttentionForConnection` inline — a durable write on an ordinary
 * GET. Ordinary GET must never write. Due-attention expiry now runs
 * system-wide from `runConnectorMaintenanceSweep` (see
 * `server/connector-maintenance-sweep.ts`), not per-connection on read.
 * `listOpenAttentionForConnection`'s own predicate already excludes any row
 * whose `expires_at` has passed regardless of its stored `lifecycle`
 * (`expires_at IS NULL OR expires_at > ?` — see the store implementations),
 * so a row the sweep has not yet flipped to `expired` still reads as
 * closed/absent here, not as a false-healthy open item. The only
 * observable difference from removing the inline write is that the row's
 * OWN `lifecycle` column lags briefly between "genuinely due" and "the
 * sweep marked it `expired`" — an honest, bounded staleness window, not a
 * correctness gap, matching the maintenance-vs-request-time-repair split
 * `connector_summary_evidence` already uses.
 */
export async function getConnectorAttentionProjection(
  connectorId: string,
  options: { readonly connectorInstanceId?: string } = {}
): Promise<AttentionStoreProjection> {
  try {
    const store = getDefaultConnectorAttentionStore() as ConnectorAttentionStoreLike;
    const request: { connectorId: string; connectorInstanceId?: string; limit?: number } = {
      connectorId,
      limit: 50,
    };
    if (options.connectorInstanceId !== undefined) {
      request.connectorInstanceId = options.connectorInstanceId;
    }
    const records = await Promise.resolve(store.listOpenAttentionForConnection(request));
    return { records, unreliable: false };
  } catch {
    return { records: [], unreliable: true };
  }
}

/**
 * Bound applied to the pending-gap read in {@link getConnectorDetailGapProjection}.
 * Shared with the source-pressure backlog rollup so the projection can mark its
 * `pending` count as a floor when the read hits this bound, rather than
 * presenting a bounded page as an exact total.
 */
const DETAIL_GAP_PROJECTION_LIMIT = 100;

async function getConnectorDetailGapProjection(
  connectorId: string,
  connectorInstanceId?: string
): Promise<DetailGapProjection> {
  try {
    const store = getDefaultConnectorDetailGapStore() as ConnectorDetailGapStoreLike;
    // Console rollups need connector-wide gaps; the single-instance read can
    // hide local-collector gaps from non-default devices.
    let gaps: readonly PendingDetailGapSummary[];
    if (connectorInstanceId) {
      gaps = await Promise.resolve(
        store.listPendingGaps({
          connectorId,
          connectorInstanceId,
          includeNonRetryable: true,
          limit: DETAIL_GAP_PROJECTION_LIMIT,
        })
      );
    } else if (typeof store.listPendingGapsForConnector === "function") {
      gaps = await Promise.resolve(
        store.listPendingGapsForConnector(connectorId, {
          limit: DETAIL_GAP_PROJECTION_LIMIT,
        })
      );
    } else {
      gaps = await Promise.resolve(
        store.listPendingGaps({ connectorId, includeNonRetryable: true, limit: DETAIL_GAP_PROJECTION_LIMIT })
      );
    }
    return {
      gaps,
      distinctWaitingGaps: null,
      latestGapReasons: await getLatestPendingGapReasons(store, connectorId, connectorInstanceId),
      readLimit: DETAIL_GAP_PROJECTION_LIMIT,
      recovered: await getRecoveredSourcePressureGapCount(store, connectorId, connectorInstanceId),
      terminal: await getTerminalGapCount(store, connectorId, connectorInstanceId),
      terminalByStream: await getTerminalGapCountsByStream(store, connectorId, connectorInstanceId),
      terminalGapEvidence: await getTerminalGapEvidence(store, connectorId, connectorInstanceId),
      openGapCounts: null,
      unreliable: false,
    };
  } catch {
    return {
      gaps: [],
      latestGapReasons: [],
      readLimit: DETAIL_GAP_PROJECTION_LIMIT,
      recovered: null,
      terminal: null,
      terminalByStream: null,
      openGapCounts: null,
      terminalGapEvidence: null,
      unreliable: true,
    };
  }
}

/** Exact open-gap totals for one connection, or null when the count cannot be read: no floor is ever invented in its place. */
async function getOpenGapCounts(
  store: ConnectorDetailGapStoreLike,
  scope: PersonScope,
  connectorInstanceId: string
): Promise<ReadonlyMap<string, OpenGapStreamCounts> | null> {
  if (typeof store.countOpenGapsByStreamForConnectorInstanceIds !== "function") {
    return null;
  }
  try {
    const read = await Promise.resolve(store.countOpenGapsByStreamForConnectorInstanceIds(scope, [connectorInstanceId]));
    return openGapCountsByStream(read.get(connectorInstanceId) ?? []);
  } catch {
    return null;
  }
}

/**
 * What only the signed-in person may read about a connection's missing items: the exact open-gap totals and the
 * waiting rows with each item counted once. Made by {@link ownerGapReaderFor} for the person the route resolved;
 * background work has no signed-in person and passes none, so it never reads these.
 */
export interface OwnerGapReader {
  /** One connection: exact totals per stream and the distinct waiting rows, each null when it cannot be read. */
  readonly connection: (connectorId: string, connectorInstanceId: string) => Promise<{
    readonly distinctWaitingGaps: readonly PendingDetailGapSummary[] | null;
    readonly openGapCounts: ReadonlyMap<string, OpenGapStreamCounts> | null;
  }>;
  /** A page of connections: the exact open-gap rows per connection, or null when they cannot be read. */
  readonly page: (connectorInstanceIds: readonly string[]) => Promise<ReadonlyMap<string, readonly OpenGapCountRow[]> | null>;
}

export function ownerGapReaderFor(scope: PersonScope): OwnerGapReader {
  const store = () => getDefaultConnectorDetailGapStore() as ConnectorDetailGapStoreLike;
  return {
    connection: async (connectorId, connectorInstanceId) => {
      const gaps = store();
      const [distinctWaitingGaps, openGapCounts] = await Promise.all([
        gaps.listOwnerDisplayPendingGaps
          ? gaps.listOwnerDisplayPendingGaps(scope, { connectorId, connectorInstanceId, limit: DETAIL_GAP_PROJECTION_LIMIT }).catch(() => null)
          : null,
        getOpenGapCounts(gaps, scope, connectorInstanceId),
      ]);
      return { distinctWaitingGaps, openGapCounts };
    },
    page: (connectorInstanceIds) =>
      Promise.resolve(store().countOpenGapsByStreamForConnectorInstanceIds?.(scope, connectorInstanceIds)).then((rows) => rows ?? null).catch(() => null),
  };
}

/**
 * The reason on each stream's latest pending retryable gap, or `[]` when the
 * store cannot say (no method, or the read failed): the owner then sees no
 * reason rather than one that may belong to an older gap.
 */
async function getLatestPendingGapReasons(
  store: ConnectorDetailGapStoreLike,
  connectorId: string,
  connectorInstanceId?: string
): Promise<readonly LatestPendingGapReason[]> {
  if (typeof store.latestPendingGapReasonsByStream !== "function") {
    return [];
  }
  try {
    return await Promise.resolve(
      store.latestPendingGapReasonsByStream(connectorId, { connectorInstanceId: connectorInstanceId ?? null })
    );
  } catch {
    return [];
  }
}

/**
 * Optional `recovered` count for the source-pressure backlog rollup: an exact,
 * reason-scoped, connector-wide count of detail gaps that have reached the
 * `recovered` status. This is the count-by-status analogue of the pending read
 * — same connector scope, same `SOURCE_PRESSURE_GAP_REASONS` reason scope —
 * and returns only a scalar integer (no row bodies, locators, or payloads).
 *
 * `null` means unmeasured, not zero, so the dashboard does not invent recovery
 * evidence when the aggregate is unavailable.
 */
async function getRecoveredSourcePressureGapCount(
  store: ConnectorDetailGapStoreLike,
  connectorId: string,
  connectorInstanceId?: string
): Promise<number | null> {
  if (typeof store.countGapsByStatusForConnector !== "function") {
    return null;
  }
  try {
    const recovered = await Promise.resolve(
      store.countGapsByStatusForConnector(connectorId, {
        connectorInstanceId: connectorInstanceId ?? null,
        reasons: [...SOURCE_PRESSURE_GAP_REASONS],
        status: "recovered",
      })
    );
    return typeof recovered === "number" && Number.isFinite(recovered) && recovered >= 0 ? Math.floor(recovered) : null;
  } catch {
    return null;
  }
}

/**
 * Optional `terminal` count (§10-A) for the backlog rollup: an exact,
 * connector-wide count of detail gaps in the `terminal` status (permanently
 * unfillable — 404/410/permanent error, recovery budget exhausted). Unlike
 * `recovered`, this is NOT reason-scoped: a gap becomes terminal because of a
 * non-transient HTTP error regardless of its original defer reason, so the
 * honest "N no longer retrievable" count (§6.3) spans all terminal gaps.
 * `null` means unmeasured, never a fabricated zero.
 */
async function getTerminalGapCount(
  store: ConnectorDetailGapStoreLike,
  connectorId: string,
  connectorInstanceId?: string
): Promise<number | null> {
  if (typeof store.countGapsByStatusForConnector !== "function") {
    return null;
  }
  try {
    const terminal = await Promise.resolve(
      store.countGapsByStatusForConnector(connectorId, {
        connectorInstanceId: connectorInstanceId ?? null,
        status: "terminal",
      })
    );
    return typeof terminal === "number" && Number.isFinite(terminal) && terminal >= 0 ? Math.floor(terminal) : null;
  } catch {
    return null;
  }
}

async function getTerminalGapCountsByStream(
  store: ConnectorDetailGapStoreLike,
  connectorId: string,
  connectorInstanceId?: string
): Promise<ReadonlyMap<string, number> | null> {
  if (typeof store.countGapsByStatusByStreamForConnector !== "function") {
    return null;
  }
  try {
    const rows = await Promise.resolve(
      store.countGapsByStatusByStreamForConnector(connectorId, {
        connectorInstanceId: connectorInstanceId ?? null,
        status: "terminal",
      })
    );
    const map = new Map<string, number>();
    for (const row of rows) {
      const stream = typeof row?.stream === "string" ? row.stream : "";
      const count = typeof row?.count === "number" ? row.count : Number(row?.count);
      if (!(stream && Number.isFinite(count)) || count <= 0) {
        continue;
      }
      map.set(stream, Math.floor(count));
    }
    return map;
  } catch {
    return null;
  }
}

/**
 * Per-stream unfillable-accounted verdict (§10-A / `unfillableAccounted`).
 * Reads the bounded terminal-gap rows (when the store implements
 * `listTerminalGapsForConnector`) and groups them by stream, then applies
 * {@link isStreamFullyUnfillableAccounted} to each group: a stream qualifies
 * only when it has at least one terminal gap AND every one of them carries
 * durable per-item impossibility proof. A store that has not implemented the
 * read yields `null` (unmeasured) — never a fabricated verdict either way.
 *
 * The read is bounded (`DETAIL_GAP_PROJECTION_LIMIT`-scaled, see the store
 * method's own cap); a connector with more terminal gaps than the bound would
 * have some streams' groups truncated. Truncation can only ever make a stream
 * fail to qualify (a hidden unproven row would already have to exist to flip
 * a `true` to `false`, and a truncated *proven-only* group still requires
 * every returned row to be proven) — it can never manufacture a false `true`
 * from a page it never saw the whole of, because the classifier requires
 * every gap in the read to be proven and stops considering the stream
 * accounted the moment one is not. Fleet-wide terminal-gap volume at the time
 * of writing is order-10s, far under the bound.
 */
async function getTerminalGapEvidence(
  store: ConnectorDetailGapStoreLike,
  connectorId: string,
  connectorInstanceId?: string
): Promise<ReadonlyMap<string, TerminalGapStreamEvidence> | null> {
  if (typeof store.listTerminalGapsForConnector !== "function") {
    return null;
  }
  try {
    const rows = await Promise.resolve(
      store.listTerminalGapsForConnector(connectorId, {
        connectorInstanceId: connectorInstanceId ?? null,
      })
    );
    // The store reads at most this many rows and says nothing when it stops there.
    return terminalGapEvidenceFromRows(rows, rows.length >= TERMINAL_GAP_READ_ROWS);
  } catch {
    return null;
  }
}

/**
 * Group one connection's terminal-gap rows by stream and run
 * {@link isStreamFullyUnfillableAccounted} over each group. Shared verbatim by
 * the single-connection reader above and the batch list-page reader
 * ({@link getTerminalGapEvidenceForInstanceIds}) so the two paths
 * cannot drift into disagreeing verdicts for the same rows — the defect this
 * seam was extracted to fix was exactly that: the list page skipped the read
 * and reported `false` where the detail page reported `true`.
 *
 * The caller owns completeness: this helper assumes it was handed EVERY
 * terminal gap for the connection. Handing it a truncated set would let a
 * proven-only prefix claim `true` for a stream whose unproven row was past the
 * cap, so both callers must refuse to call it on a partial read.
 */
/** The default row cap of `listTerminalGapsForConnector`. */
const TERMINAL_GAP_READ_ROWS = 500;

function terminalGapEvidenceFromRows(rows: readonly PendingDetailGapSummary[], capped = false): ReadonlyMap<string, TerminalGapStreamEvidence> {
  const byStream = new Map<string, PendingDetailGapSummary[]>();
  for (const row of rows) {
    const stream = typeof row?.stream === "string" ? row.stream : "";
    if (!stream) {
      continue;
    }
    const group = byStream.get(stream) ?? [];
    group.push(row);
    byStream.set(stream, group);
  }
  const result = new Map<string, TerminalGapStreamEvidence>();
  for (const [stream, group] of byStream) {
    result.set(stream, {
      unfillableAccounted: isStreamFullyUnfillableAccounted(group),
      // Three states of an item that did not copy. This is the one place they
      // are told apart:
      //   - retryable: still queued, or its tries ran out (`retry_exhausted`,
      //     `run_cap_deferred`, `temporary_unavailable`). Another try can
      //     work, so the owner is offered one (`retryExhausted`).
      //   - set aside (`reason = quarantined`): it made no progress over
      //     repeated tries. Another try cannot help it, so it is never
      //     offered a retry and the owner's "retry older items" leaves it.
      //     An operator requeue after a connector fix still takes it. It is
      //     read as set aside here, not written into `retryable`.
      //   - lost for good (`retryable = false`): a proven permanent loss.
      //     Nothing retries it, and no connector claim marks it recovered.
      // Rows written before this rule hold NULL `retryable` and need no
      // migration: the reason alone decides. A newly quarantined row keeps
      // its `retryable` (true or NULL), so a later legitimate copy can still
      // recover it; a row already stored with `retryable = false` stays lost
      // for good.
      retryExhausted: group.some(row =>
        row.status === "terminal" && typeof row.reason === "string" &&
        TERMINAL_REQUEUE_REASON_ALLOWLIST.has(row.reason) && row.retryable !== false &&
        row.reason !== QUARANTINED_GAP_REASON
      ),
      setAside: group.filter(row => row.status === "terminal" && row.reason === QUARANTINED_GAP_REASON).length,
      permanentItems: group.filter(isPermanentTerminalRow).length,
      permanentReasons: permanentReasonBuckets(group.filter(isPermanentTerminalRow)),
      capped,
    });
  }
  return result;
}

/**
 * Per-stream unfillable-accounted verdicts for a whole identity page, in one
 * batched store read (§10-A / `unfillableAccounted`). This is the list-page
 * counterpart of {@link getUnfillableAccountedByStream}; before it existed the
 * batch path hardcoded `null`, which silently degraded every stream's
 * `coverage_unfillable_accounted` to `false` on `/sources` while the
 * single-connection detail read reported the same rows as `true`.
 *
 * Returns `null` (unmeasured for the WHOLE page) when the store does not
 * implement the read or the read throws — matching how every other optional
 * field on this projection fails, and never fabricating a verdict from the
 * per-stream COUNTS the page already has.
 *
 * Per-instance, an entry is absent (unmeasured) when the store reported that
 * instance's read as truncated. A truncated read is a partial row set, and a
 * partial set cannot prove "every terminal gap in this stream is unfillable" —
 * the one unproven gap could be the row past the cap. Absent is the honest
 * answer; `deriveCollectionReportEntryCoverage` reads absent exactly as it
 * reads `false` (not accounted), so truncation degrades to the pre-existing
 * blocking behavior rather than to a fabricated green.
 */
export async function getTerminalGapEvidenceForInstanceIds(
  store: ConnectorDetailGapStoreLike,
  connectorInstanceIds: readonly string[]
): Promise<ReadonlyMap<string, ReadonlyMap<string, TerminalGapStreamEvidence>> | null> {
  if (typeof store.listTerminalGapsByConnectorInstanceIds !== "function") {
    return null;
  }
  try {
    const read = await Promise.resolve(store.listTerminalGapsByConnectorInstanceIds(connectorInstanceIds));
    const byInstanceId = new Map<string, ReadonlyMap<string, TerminalGapStreamEvidence>>();
    for (const [connectorInstanceId, rows] of read.gapsByConnectorInstanceId) {
      // Defense in depth: the store already withholds truncated instances'
      // rows, but never classify a set this side has been told is partial.
      if (read.truncatedConnectorInstanceIds.has(connectorInstanceId)) {
        continue;
      }
      byInstanceId.set(connectorInstanceId, terminalGapEvidenceFromRows(rows));
    }
    return byInstanceId;
  } catch {
    return null;
  }
}

function buildManifestExcerpt(manifest: ConnectorManifest): ManifestExcerpt {
  return {
    connector_id: manifest.connector_id,
    display_name: manifest.display_name || manifest.connector_id || "",
    profile_ids: Array.isArray(manifest.profiles) ? manifest.profiles.map((profile) => profile.id) : [],
    protocol_version: manifest.protocol_version || null,
    version: manifest.version,
  };
}

function buildStreamSummary(
  stream: { name: string; semantics?: string },
  live: {
    readonly freshness?: Freshness;
    readonly last_updated: string | null;
    readonly record_count: number | null;
    readonly count_state?: "known" | "known_zero" | "unobserved" | "stale" | "unknown" | undefined;
  } | null = null,
  connectorFreshness: Freshness | null = null
): StreamSummary {
  return {
    count_state: live ? (live.count_state ?? "unobserved") : "unobserved",
    freshness: connectorFreshness || live?.freshness || { status: "unknown" },
    last_updated: live?.last_updated || null,
    name: stream.name,
    object: "stream",
    // `live` absent (no evidence row) is genuinely unknown, never a
    // fabricated 0 — only a real, present `live.record_count` value
    // (including a real 0) is passed through as-is.
    record_count: live ? live.record_count : null,
    semantics: stream.semantics || null,
  };
}

// Exported for the run-history backfill stage's legacy connector-wide
// singleton-attribution rule (see REFERENCE_OWNER_SUBJECT_ID above).
export async function listRegisteredConnectorRows(): Promise<readonly ConnectorRow[]> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      `SELECT connector_id, manifest::text AS manifest
       FROM connectors
       ORDER BY connector_id`
    );
    return result.rows as ConnectorRow[];
  }
  // REVIEWED-BOUNDED: connectors table is O(registered providers); whole-table scan is acceptable.
  return allowUnboundedReadAcknowledged<ConnectorRow>(referenceQueries.listRegisteredConnectors);
}

/** Installed connector declarations in the catalog's stable order. */
export async function listRegisteredConnectorManifests(): Promise<{
  data: ConnectorManifest[];
  unreadable_connector_ids: string[];
}> {
  const rows = await listRegisteredConnectorRows();
  const dataDir = connectorLifecycleDataDir();
  const data: ConnectorManifest[] = [];
  const unreadableConnectorIds: string[] = [];
  for (const row of rows) {
    // Uninstall retains the declaration in the registration catalog.
    if (isConnectorLifecycleUninstalled(dataDir, row.connector_id)) {
      continue;
    }
    const { declarationState, manifest } = resolveSummaryManifest(row.manifest);
    if (
      declarationState !== "current" ||
      typeof manifest.connector_id !== "string" ||
      !manifest.connector_id ||
      !Array.isArray(manifest.streams)
    ) {
      unreadableConnectorIds.push(row.connector_id);
      continue;
    }
    // Enrollment can write a catalog placeholder before a connector is installed.
    if (manifest.streams.length > 0) {
      data.push(manifest);
    }
  }
  return { data, unreadable_connector_ids: unreadableConnectorIds };
}

// Exported for the run-history backfill stage's legacy connector-wide
// singleton-attribution rule.
export function getConnectorInstanceStore() {
  return isPostgresStorageBackend() ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
}

// Non-secret credential-store read for the connection-summary projection.
// Reads ONLY `getMetadata` (status/present/rejected). Never calls
// `recoverSecret`; the plaintext never enters this module.
function getConnectorCredentialStore() {
  return isPostgresStorageBackend()
    ? createPostgresConnectorInstanceCredentialStore()
    : createSqliteConnectorInstanceCredentialStore();
}

function getAcquisitionBatchStore() {
  return isPostgresStorageBackend() ? createPostgresAcquisitionBatchStore() : createSqliteAcquisitionBatchStore();
}

function recordStorageConnectorIdForConnection(instance: ConnectorInstanceRow): string {
  // Local-device records are stored under the bare canonical connector key,
  // the same key API/browser records use; connection isolation is carried by
  // connector_instance_id, not a `local-device:` storage prefix. The record
  // projection scopes by connectorInstanceId, so this value is only a
  // fallback identity. See canonicalize-connector-keys design Decision 7.
  return instance.connectorId;
}

interface AcquisitionBatchRow {
  readonly acceptedCount?: number | null;
  readonly acquisitionMethod?: string | null;
  readonly batchId: string;
  readonly duplicateCount?: number | null;
  readonly eventTimeEnd?: string | null;
  readonly eventTimeStart?: string | null;
  readonly failedCount?: number | null;
  readonly mediaCoverage?: unknown;
  readonly parsedCount?: number | null;
  readonly skippedCount?: number | null;
  readonly sourceFormat?: string | null;
  readonly status: string;
  readonly uploadedFileName?: string | null;
  readonly warnings?: readonly string[] | null;
}

function projectAcquisitionBatchSummary(batch: AcquisitionBatchRow): AcquisitionBatchSummary {
  return {
    accepted_count: batch.acceptedCount ?? null,
    acquisition_method: batch.acquisitionMethod ?? null,
    batch_id: batch.batchId,
    date_range: {
      end: batch.eventTimeEnd ?? null,
      start: batch.eventTimeStart ?? null,
    },
    detected_format: batch.sourceFormat ?? null,
    duplicate_count: batch.duplicateCount ?? null,
    failed_count: batch.failedCount ?? null,
    media_coverage: batch.mediaCoverage ?? null,
    parsed_count: batch.parsedCount ?? null,
    skipped_count: batch.skippedCount ?? null,
    status: batch.status,
    uploaded_file_name: batch.uploadedFileName ?? null,
    warnings: Array.isArray(batch.warnings) ? batch.warnings : [],
  };
}

async function getAcquisitionCoverageSummary(connectorInstanceId: string): Promise<AcquisitionCoverageSummary | null> {
  const batches = (await getAcquisitionBatchStore().listByConnection(connectorInstanceId, { limit: 5 })) as
    | readonly AcquisitionBatchRow[]
    | null;
  if (!batches || batches.length === 0) {
    return null;
  }
  const recent = batches.map(projectAcquisitionBatchSummary);
  return {
    latest_batch: recent[0] ?? null,
    recent_batches: recent,
  };
}

/**
 * The owner-visible connection boundary for summary-derived reads.
 *
 * Inventory and projections must start from these same rows: filtering an
 * internal runtime row in only one branch creates a false reconciliation
 * failure, while reading a different subject can expose its identities.
 */
export async function listOwnerVisibleConnectorInstances(
  ownerSubjectId: string,
  connectorId: string | readonly string[] | null = null,
): Promise<readonly ConnectorInstanceRow[]> {
  // A read SHALL NOT persist a connection. The dashboard / catalog read
  // projects exactly the owner's real (configured or ingest-materialized)
  // connections and nothing else. Previously this path called
  // `ensureDefaultAccountConnection` for every registered public connector
  // when the owner had zero connections, which is an `upsert`: merely
  // viewing a fresh instance's dashboard persisted ~14 `status:'active'`
  // default-account `connector_instances` rows — phantom connections the
  // owner never created, which then surfaced on every owner-connections
  // surface and (worse) participated in grant fan-in resolution.
  //
  // Catalog completeness — "which connectors can I add" — is a distinct
  // concept owned by the connector catalog (the registered `connectors`
  // table and the add-connection picker, which reads the shipped manifests
  // directly), NOT by `connector_instances`. A connector is not a
  // connection until an explicit enrollment, ingest, pending/draft, active,
  // or revoked state creates a durable row. Default-account materialization
  // stays demand-driven at ingest/resolution time (`resolveNamespace` with
  // `allowDefaultAccount: true`); see
  // `openspec/changes/separate-connector-catalog-from-connections/`.
  //
  // `draft` instances ARE included here (unlike every other `listByOwner`
  // caller): this is the read that backs the owner-facing dashboard, Sources,
  // Syncs, and source-detail surfaces, and a freshly created connection must
  // be discoverable there as an explicit "setup in progress" state rather
  // than invisible until its first successful ingest. See
  // fix-pending-connection-discovery design. Callers project `instance.status`
  // through `owner_state.resolver` (`setup_in_progress`), so a draft never
  // reads as healthy/configured.
  //
  // Terminal-gate revision (2026-07-29): this used to also retire expired
  // browser-enrollment shells inline (`retireExpiredBrowserEnrollmentShellsForDashboard`)
  // — a durable `updateStatus` write on an ordinary read. Ordinary GET must
  // never write. Shell retirement now runs system-wide from
  // `runConnectorMaintenanceSweep` (`server/connector-maintenance-sweep.ts`),
  // not per-request. An expired-but-not-yet-retired shell is still visible
  // here with its pre-retirement status until the sweep next runs — an
  // honest, bounded staleness window (the sweep's default interval), not a
  // correctness gap; the owner-facing projection already renders a draft/
  // active browser-enrollment shell as "setup in progress," never as a
  // false-healthy connection, regardless of whether its TTL has technically
  // elapsed.
  const store = getConnectorInstanceStore();
  const rows: ConnectorInstanceRow[] = [];
  const visitedBoundaries = new Set<string>();
  const readNextPage = async (after: ConnectorIdentityPageBoundary | null): Promise<void> => {
    const boundaryKey = after ? JSON.stringify(after) : "<start>";
    if (visitedBoundaries.has(boundaryKey)) {
      throw new Error("Owner-visible connector identity pagination repeated a boundary.");
    }
    visitedBoundaries.add(boundaryKey);
    const page: { readonly hasMore: boolean; readonly rows: readonly ConnectorInstanceRow[] } =
      await store.listOwnerVisibleIdentityPage(ownerSubjectId, { after, connectorId, limit: 100 });
    rows.push(...page.rows);
    const last = page.rows.at(-1);
    const nextAfter = last?.createdAt
      ? {
          connectorId: last.connectorId,
          connectorInstanceId: last.connectorInstanceId,
          createdAt: last.createdAt,
        }
      : null;
    if (!page.hasMore) {
      return;
    }
    if (!last) {
      throw new Error("Owner-visible connector identity page reported continuation without a row.");
    }
    if (!nextAfter) {
      return;
    }
    await readNextPage(nextAfter);
  };
  await readNextPage(null);
  return rows;
}

/**
 * Read one bounded owner-visible identity page before summary evidence.
 * Terminal-gate revision (2026-07-29): no longer retires expired
 * browser-enrollment shells inline — see the doc comment on
 * `listOwnerVisibleConnectorInstances` above for why.
 */
export async function listOwnerVisibleConnectorInstancePage(
  ownerSubjectId: string,
  {
    after = null,
    limit,
    connectorId = null,
  }: {
    after?: ConnectorIdentityPageBoundary | null;
    limit: number;
    connectorId?: string | readonly string[] | null;
  }
): Promise<{ readonly hasMore: boolean; readonly rows: readonly ConnectorInstanceRow[] }> {
  return await getConnectorInstanceStore().listOwnerVisibleIdentityPage(ownerSubjectId, { after, connectorId, limit });
}

/**
 * The Sources page's identity page. It lists every connection the owner can
 * see, recovered fragments included: `deriveSourceVisibility` classifies a
 * fragment `"archived"` (server/recovered-fragment.ts decides what one is) and
 * the Sources list shows it in its own group, never hidden. Account
 * unification and spent setup shells are folded by the store
 * (`listSourcesVisibleIdentityPage`), before `LIMIT`, so `hasMore` and the
 * next cursor cover exactly the rows the page renders.
 */
export async function listSourcesVisibleConnectorInstancePage(
  ownerSubjectId: string,
  { after = null, limit }: { after?: ConnectorIdentityPageBoundary | null; limit: number }
): Promise<{ readonly hasMore: boolean; readonly rows: readonly ConnectorInstanceRow[] }> {
  return await getConnectorInstanceStore().listSourcesVisibleIdentityPage(ownerSubjectId, { after, limit });
}

/**
 * Retire every expired browser-enrollment shell. `ownerSubjectId: null`
 * (the default) sweeps system-wide — the maintenance-sweep caller's shape
 * (`server/connector-maintenance-sweep.ts`). No longer called from any GET
 * path; see the doc comments on `listOwnerVisibleConnectorInstances` and
 * `listOwnerVisibleConnectorInstancePage` above.
 */
export function retireExpiredBrowserEnrollmentShellsForMaintenance(
  now: string,
  ownerSubjectId: string | null = null
): Promise<readonly string[]> {
  const store = shellRetirementStore((drafts) => drafts.listDraftBrowserEnrollmentShells(ownerSubjectId));
  return retireExpiredBrowserEnrollmentShells(store, { now, ownerSubjectId });
}

/** Called when the owner starts a new browser sign-in for a connector. */
export function retireReplacedBrowserEnrollmentShellsForOwner(
  scope: PersonScope,
  attempt: { connectorId: string; newInstanceId: string; now: string }
): Promise<readonly string[]> {
  const { personId } = requirePersonScope(scope);
  const store = shellRetirementStore((drafts) => drafts.listDraftBrowserEnrollmentShells(personId));
  return retireReplacedBrowserEnrollmentShells(store, scope, attempt);
}

interface DraftShellReader {
  listDraftBrowserEnrollmentShells: (
    ownerSubjectId: string | null
  ) => readonly EnrollmentShellLike[] | Promise<readonly EnrollmentShellLike[]>;
}

function shellRetirementStore(
  readDrafts: (drafts: DraftShellReader) => ReturnType<DraftShellReader["listDraftBrowserEnrollmentShells"]>
): ShellRetirementStore {
  const store = getConnectorInstanceStore() as {
    listDraftBrowserEnrollmentShells: (
      ownerSubjectId?: string | null
    ) => Promise<readonly EnrollmentShellLike[]> | readonly EnrollmentShellLike[];
    updateStatus: (
      connectorInstanceId: string,
      args: {
        status: string;
        updatedAt: string;
        revokedAt?: string | null;
        sourceBindingPatch?: Record<string, unknown> | null;
        credentialStateChange?: CredentialStateChange;
        onlyFromStatus?: string | null;
      }
    ) => Promise<unknown> | unknown;
  };
  return {
    // The shells that hold a captured credential. A credential is finished
    // owner work sitting in the row — he typed his password — so wall-clock
    // alone must not throw it away (production 2026-08-26: seven venmo
    // shells retired at their 2h TTL, stranding his real password on revoked
    // rows). Failure to read this must never CAUSE a revocation, so an error
    // counts every shell as credentialed until the next sweep.
    async listCredentialedInstanceIds() {
      const shells = await readDrafts(store);
      const ids = shells
        .map((shell: { connectorInstanceId?: string }) => shell.connectorInstanceId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      if (ids.length === 0) {
        return [];
      }
      const metadata = await getConnectorCredentialStore()
        .getMetadataByInstanceIds(ids)
        .catch(() => null);
      return metadata ? [...metadata.keys()] : ids;
    },
    async listDraftBrowserEnrollmentShells() {
      return [...(await readDrafts(store))];
    },
    // The durable controller run claims (`controller_active_runs`, one row
    // per in-flight run, inserted before the run starts and deleted in
    // `runSingleAttempt`'s `finally`). A shell holding a claim is spared,
    // so our own housekeeping cannot revoke the owner's setup while he is
    // mid-sign-in typing a 2FA code.
    async listRunInFlightInstanceIds() {
      const activeRuns = await getDefaultSchedulerStore().listActiveRuns();
      return activeRuns
        .map((run: ActiveRunRecord) => run.connector_instance_id ?? run.connector_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    },
    async updateStatus(connectorInstanceId, args) {
      return await store.updateStatus(connectorInstanceId, args);
    },
  };
}

export function isPublicReferenceConnector(row: ConnectorRow, manifest: ConnectorManifest): boolean {
  const connectorId = row.connector_id || manifest.connector_id || "";
  if (NON_PUBLIC_CONNECTOR_ID_PARTS.some((part) => connectorId.includes(part))) {
    return false;
  }

  const publicListing = manifest.capabilities?.public_listing;
  if (publicListing && typeof publicListing === "object" && !Array.isArray(publicListing)) {
    const { tier } = publicListing as { tier?: unknown };
    return tier === "supported" || tier === "preview";
  }

  const localDeviceBinding = manifest.runtime_requirements?.bindings?.local_device;
  if (
    localDeviceBinding &&
    typeof localDeviceBinding === "object" &&
    !Array.isArray(localDeviceBinding) &&
    (localDeviceBinding as { required?: unknown }).required === true
  ) {
    return false;
  }

  // Catalog visibility is explicit opt-in only. A connector without a valid
  // owner-visible lifecycle tier is hidden by default.
  return false;
}

/**
 * Project the public connector catalog — the connectors the owner CAN add —
 * directly from the registered `connectors` table, filtered by
 * `isPublicReferenceConnector`. Catalog visibility is owned by the
 * `connectors` table, NOT by `connector_instances`: this read enumerates
 * registered manifests and SHALL NOT create or upsert any connection row.
 *
 * Distinct from `listConnectorSummaries`, which projects the owner's real
 * CONNECTIONS (configured / ingest-materialized `connector_instances` rows).
 * A connector appears here with zero connections; it only becomes a
 * connection once an explicit enrollment, ingest, or grant/connection
 * resolution materializes a durable row. See
 * `openspec/changes/separate-connector-catalog-from-connections/`.
 */
export async function listPublicCatalogConnectorIds(): Promise<string[]> {
  const registeredRows = await listRegisteredConnectorRows();
  const ids: string[] = [];
  for (const row of registeredRows) {
    let manifest: ConnectorManifest;
    try {
      manifest = parseManifest(row.manifest, row.connector_id);
    } catch {
      continue;
    }
    if (isPublicReferenceConnector(row, manifest)) {
      ids.push(row.connector_id);
    }
  }
  return ids.sort((left, right) => left.localeCompare(right));
}

function getScheduleFrom(
  controller: ControllerLike | null | undefined,
  connectorId: string,
  options: { readonly connectorInstanceId?: string } = {}
): Promise<unknown> {
  if (controller && typeof controller.getSchedule === "function") {
    return (controller as ScheduleLike).getSchedule(connectorId, options);
  }
  return Promise.resolve(null);
}

function extractRefreshPolicy(manifest: ConnectorManifest): unknown {
  const caps = manifest.capabilities as Record<string, unknown> | undefined;
  if (!caps || typeof caps !== "object") {
    return null;
  }
  return caps.refresh_policy ?? null;
}

function getMaximumStalenessSeconds(refreshPolicy: unknown): number | null {
  if (!refreshPolicy || typeof refreshPolicy !== "object" || Array.isArray(refreshPolicy)) {
    return null;
  }
  const value = (refreshPolicy as { maximum_staleness_seconds?: unknown }).maximum_staleness_seconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function isManualRefreshPolicy(refreshPolicy: unknown): boolean {
  return (
    !!refreshPolicy &&
    typeof refreshPolicy === "object" &&
    !Array.isArray(refreshPolicy) &&
    (refreshPolicy as { recommended_mode?: unknown }).recommended_mode === "manual"
  );
}

/**
 * Project the manifest `refresh_policy` into the `background_safe` /
 * `recommended_mode` / `interaction_posture` evidence the connection-health
 * projection needs to tell a schedulable connector apart from a manual /
 * paused / background-unsafe one, and an assisted-refresh connector (whose
 * posture predicts bounded owner help) apart from a truly unattended one.
 * Reads the same refresh-policy values the schedule auto-enroll gate
 * (`auto-enroll-eligible-schedules.ts`) and run-automation policy
 * (`run-automation-policy.ts`) use, so the health story stays consistent with
 * "this connector cannot auto-refresh" and "this connector refreshes on
 * schedule but may ask for bounded owner help". Returns `null` when the policy
 * is absent/malformed, preserving the prior behavior (treated as schedulable;
 * staleness degrades).
 */
function buildRefreshEvidence(refreshPolicy: unknown): ConnectionRefreshEvidence | null {
  if (!refreshPolicy || typeof refreshPolicy !== "object" || Array.isArray(refreshPolicy)) {
    return null;
  }
  const policy = refreshPolicy as {
    background_safe?: unknown;
    interaction_posture?: unknown;
    recommended_mode?: unknown;
  };
  const backgroundSafe = typeof policy.background_safe === "boolean" ? policy.background_safe : null;
  const recommendedMode =
    policy.recommended_mode === "manual" ||
    policy.recommended_mode === "automatic" ||
    policy.recommended_mode === "paused"
      ? policy.recommended_mode
      : null;
  const interactionPosture =
    policy.interaction_posture === "credentials" ||
    policy.interaction_posture === "manual_action_likely" ||
    policy.interaction_posture === "otp_likely" ||
    policy.interaction_posture === "none"
      ? policy.interaction_posture
      : null;
  if (backgroundSafe === null && recommendedMode === null && interactionPosture === null) {
    return null;
  }
  return { backgroundSafe, interactionPosture, recommendedMode };
}

function mapFreshnessAxis(freshness: Freshness): FreshnessAxis {
  if (freshness.status === "current") {
    return "fresh";
  }
  if (freshness.status === "stale") {
    return "stale";
  }
  return "unknown";
}

function hasPendingDetailGap(gaps: readonly PendingDetailGapSummary[] = []): boolean {
  return gaps.length > 0;
}

// A cancelled run says nothing about the source, whoever stopped it: the owner's Stop, or a cancel DataConnect requested itself.
const OWNER_CANCEL_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  "owner_cancel_forced",
  "owner_cancelled",
  "system_cancelled",
]);

function isOwnerCancelledRun(run: ConnectorRunSummary | null): boolean {
  const reason = run?.terminal_reason ?? run?.failure_reason ?? "";
  return run?.status === "cancelled" && OWNER_CANCEL_TERMINAL_REASONS.has(reason);
}

/**
 * A `status: "skipped"` row (`runtime/scheduler/pre-run-gate.ts`'s
 * `buildUnresolvedAttentionSkip`/`buildNotReadySkip`/etc.) is scheduler
 * bookkeeping, not a connector execution result — the run never dispatched,
 * never contacted the provider, and its `error`/`failure_reason` text (e.g.
 * `"attention_unresolved: credential_rejected (...)"`) is a restatement of
 * whatever ALREADY blocked the run, not new evidence about the credential.
 * Without this exclusion, that text becomes `reasonCode`
 * (`projectConnectorSummaryConnectionHealth`), text-matches
 * `isDefinitiveStoredCredentialRejectionReason`, and re-derives the exact
 * same blocking condition that produced the skip — a self-perpetuating loop
 * that persists even after the live credential is captured, present, and
 * unrejected, because every tick re-poisons `run_history` with the same
 * skip text (owner-reported: a working 48k-record Gmail connection stuck
 * skipping forever on a stale `credential_rejected` derived from its own
 * prior skip, with zero rows in `connector_attention_records`).
 */
function isSchedulerSkippedRun(run: ConnectorRunSummary | null): boolean {
  return run?.status === "skipped";
}

/**
 * A run the SERVER's own restart ended, not the provider.
 *
 * `reconcileOrphanedRunsAtBoot` (`lib/controller-boot.ts`) terminalizes any
 * run left non-terminal by a dead process as `status: "abandoned"` with
 * `controller_terminated_before_run_finished`. Nothing observed that run
 * fail: the process died holding it, so its outcome was never seen at all.
 *
 * Without this exclusion `mapRunStatus` folds `"abandoned"` into `"failed"`
 * and the owner is told "The latest terminal collection run failed." about a
 * deploy — the connector, the credential and the provider were all fine. In
 * production that misreported 28 runs across 9 Slack, 4 Gmail and 3 YNAB
 * walks in two days (`run_history`, 2026-08-21/22), which is exactly the
 * "restart turns my data unhealthy" the owner reported.
 *
 * Treated like the owner-cancel case it most resembles: an abandoned run
 * carries NO provider or coverage evidence, so health defers to the last run
 * that actually observed something. This hides no real failure — a genuine
 * connector failure terminalizes as `failed`/`cancelled` by the run's own
 * process and is untouched here.
 */
function isControllerAbandonedRun(run: ConnectorRunSummary | null): boolean {
  return run?.status === "abandoned";
}

/**
 * Compatibility fallback for callers that have not yet supplied the store's
 * newest-terminal run. An active `lastRun` is progress, not settled health;
 * before the explicit settled-run read existed, the only honest fallback was
 * the last successful terminal run. Callers with the new store field bypass
 * this approximation and retain the intervening failure.
 */
function fallbackLatestSettledRun(
  lastRun: ConnectorRunSummary | null,
  lastSuccessfulRun: ConnectorRunSummary | null
): ConnectorRunSummary | null {
  return lastRun && isActiveRunSummaryStatus(lastRun.status) ? lastSuccessfulRun : lastRun;
}

/**
 * Health/failure classification authority (P1-1 fix). Reads `latestSettledRun`
 * — the newest TERMINAL run regardless of what is active right now — never
 * `lastRun` (which may be a still-running/pending retry that has not settled
 * and therefore cannot represent "the current failure/success state").
 *
 * Before this fix, this function took the caller's literal newest run-history
 * row (`lastRun`) and fell back to `lastSuccessfulRun` whenever that row was
 * active. That silently skipped over a genuine settled FAILURE sitting
 * strictly between the last success and an in-flight retry: success -> real
 * failure -> retry begins -> `lastRun` is the retry (active) ->
 * `lastSuccessfulRun` is the old success -> the failure vanishes from health
 * entirely, and the connection reads healthy with a syncing badge until the
 * retry itself terminates. `latestSettledRun` is a genuine third fact, read
 * from the store's own newest-terminal-row query
 * (`getLatestSettledRunHistoryForProductByConnectionId` /
 * `listLatestSettledRunHistoryForProductByConnectionIds`,
 * scheduler-store.ts), so it already reflects that intervening failure with
 * no client-side reconstruction.
 *
 * Owner cancellation controls work; it is not provider or coverage evidence,
 * so a cancelled `latestSettledRun` still defers to `lastSuccessfulRun` — and
 * a scheduler skip is the same shape of non-evidence (it never dispatched,
 * never contacted the provider; see `isSchedulerSkippedRun`'s doc comment),
 * so it gets the identical fallback rather than a harder `null`. Before this
 * fix the skip case alone returned bare `null` (no fallback), which left
 * `mapCoverageAxis(null, ...)` stuck reporting `"unknown"` coverage forever
 * once a connection's owner-interaction requirement started rejecting every
 * scheduled tick pre-dispatch — even though the connection's last real run
 * had fully proven every required stream, and the durably-stored
 * `collection_report` (built independently of this function, from
 * `stream_latest_facts_json`) already reflected that proof. This function's
 * return value is only ever read for the fields a proven run legitimately
 * carries (status, timestamps, known_gaps) — see its callers — never for the
 * skip's OWN `failure_reason`, which a caller wanting that text reads
 * directly off the skip row it already has, not through this function; so
 * this fallback cannot resurrect the self-perpetuating-skip bug
 * `isSchedulerSkippedRun`'s doc comment describes (that bug was the skip's
 * stale text leaking through as `reasonCode`, not this function's identity).
 */
function healthClassifyingRun(
  latestSettledRun: ConnectorRunSummary | null,
  lastSuccessfulRun: ConnectorRunSummary | null = null
): ConnectorRunSummary | null {
  if (
    isOwnerCancelledRun(latestSettledRun) ||
    isControllerAbandonedRun(latestSettledRun) ||
    isSchedulerSkippedRun(latestSettledRun)
  ) {
    return lastSuccessfulRun;
  }
  return latestSettledRun;
}

/**
 * Wave 10a live-evidence fix (2026-07-09): while the latest run is
 * queued/starting/in_progress (`isActiveRunSummaryStatus`), it carries no
 * `collection_facts` yet — using it as the coverage-classifying run would
 * wipe a prior successful run's proven coverage/freshness for the duration
 * of every scheduled refresh, reading previously-complete streams as
 * unknown/unmeasured and `last_success_at` as `null` even though a real
 * `lastSuccessfulRun` exists. An active nonterminal run therefore falls back
 * to `lastSuccessfulRun` here, exactly like the existing owner-cancel
 * fallback — the active-run progress overlay (`badges.syncing` /
 * `OwnerStateEvidence.progress.active`) stays live and honest via a SEPARATE
 * signal; this function answers "what proven coverage do we have," not "is
 * something running right now." A terminal failure/gap run is NEVER
 * substituted — only a nonterminal in-flight run with no coverage evidence
 * of its own falls back.
 *
 * A SUCCEEDED terminal `recovery_only` run gets the same fallback for the
 * same reason (owner review, 2026-07-17): by definition
 * (`buildCollectionFacts`'s `recoveryOnly` branch, `connector-gap-bounding.ts`)
 * it performs no forward/list-pass inventory scan and its own
 * `collection_facts` is ALWAYS `null` — not because measurement failed, but
 * because none was attempted. A connector with a durable non-pressure
 * recovery backlog (e.g. a large attachment-hydration queue) gets
 * `recovery_only` runs between its schedule's slots for as long as that
 * backlog persists (`runtime/recovery-due.ts`), so its newest run is often one
 * of them, and treating its terminal success as "no coverage
 * evidence" would starve every OTHER stream's coverage indefinitely — even
 * though those streams were never touched by the run and their last real
 * measurement still stands. This is strictly narrower than the failure
 * case: a FAILED recovery-only run still carries a genuine failure signal
 * and is never substituted (the `latest` case below), exactly like an
 * ordinary terminal failure.
 *
 * P1-1 cross-surface fix: the active-run fallback used to key off `lastRun`
 * alone (the literal newest row, including in-progress) and return
 * `lastSuccessfulRun` outright — "is something running right now with no
 * coverage evidence of its own." That question is honest for an active run
 * with NO settled evidence between it and the last success, but it is wrong
 * whenever a real settled failure/gap sits strictly between them: `lastRun`
 * being active says nothing about whether `latestSettledRun` is that same
 * old success or a genuine intervening failure, so blindly returning
 * `lastSuccessfulRun` let the Collection Report (and any other coverage
 * reader) show stale "complete" coverage for a stream a settled failure had
 * already invalidated — disagreeing with the connection-health headline,
 * which already reads `latestSettledRun` directly via `healthClassifyingRun`.
 * The active-run fallback now applies ONLY when `latestSettledRun` itself
 * carries no coverage evidence to lose (unset, or itself the same run as
 * `lastSuccessfulRun`) — never when it is a distinct terminal failure/gap.
 * `activeRun`/progress evidence remains a SEPARATE overlay either way, never
 * folded into this function's coverage answer.
 */
function coverageClassifyingRun(
  lastRun: ConnectorRunSummary | null,
  lastSuccessfulRun: ConnectorRunSummary | null,
  latestSettledRun: ConnectorRunSummary | null = lastRun
): ConnectorRunSummary | null {
  if (isDeviceTerminalRun(latestSettledRun)) {
    return null;
  }
  const selected = selectCoverageClassifyingRun(lastRun, lastSuccessfulRun, latestSettledRun);
  return isDeviceTerminalRun(selected) ? null : selected;
}

/**
 * Whether a run may be a device terminal commit, so it is never coverage
 * evidence. The authority is the run's provenance, `run_history.actor_type`:
 * the actor_type of its terminal spine event, which both device terminal
 * writers set to `local_device` (server/stores/terminal-run-commit-store.ts,
 * operations/local-device-terminal-collection.ts) and no server run uses. It
 * does not depend on what the row's facts carry (a revision stamp, a stored
 * ineligibility marker), which a device terminal written before those existed
 * lacks.
 *
 * - `local_device`: a device run. Dropped.
 * - another actor_type: a server run. Kept.
 * - `null` on a settled run (provenance unknown): dropped, because the run may
 *   be a device run and a non-device connection must not credit one. It means
 *   the row has not been backfilled yet (server/stores/run-history-actor-backfill.ts
 *   fills it at boot, so after a deploy such rows read as no evidence until
 *   that pass finishes), or its run has spine events but no terminal one.
 *   `scheduler_managed` is NOT evidence of a server run: the column defaults to
 *   true, so device rows carry it too. A scheduler append stamps `runtime`
 *   itself, so it never reaches this branch.
 * - `null` on a nonterminal run: kept. A device run is recorded only at its
 *   terminal commit, so a running row is not one.
 * - `undefined`: the summary did not come from `run_history`; not judged here.
 *
 * Source kind is applied before this point: a local-device connection
 * quarantines non-scheduler-managed runs (`localDeviceBacked`), and the
 * Collection Report skips run facts for it. So a device run is coverage
 * evidence for no connection through this selector, and the stream-facts fold
 * credits it only while the connection is `local_device`.
 */
function isDeviceTerminalRun(run: ConnectorRunSummary | null): boolean {
  if (run === null || run.actor_type === undefined) {
    return false;
  }
  if (run.actor_type === null) {
    return !isActiveRunSummaryStatus(run.status);
  }
  return run.actor_type === LOCAL_DEVICE_ACTOR_TYPE;
}

/**
 * A run the connection's own scheduler recorded. `scheduler_managed` says so,
 * but a device terminal commit is never scheduler history whatever the flag
 * holds: a database whose column default was once `true` can still carry such
 * a row stamped `true`.
 */
function isSchedulerOwnedRun(run: ConnectorRunSummary | null): boolean {
  return run?.scheduler_managed === true && !isDeviceTerminalRun(run);
}

function selectCoverageClassifyingRun(
  lastRun: ConnectorRunSummary | null,
  lastSuccessfulRun: ConnectorRunSummary | null,
  latestSettledRun: ConnectorRunSummary | null
): ConnectorRunSummary | null {
  const settledIsIntervening =
    latestSettledRun !== null &&
    latestSettledRun !== lastSuccessfulRun &&
    !isActiveRunSummaryStatus(latestSettledRun.status) &&
    !isOwnerCancelledRun(latestSettledRun) &&
    // A restart-abandoned run is not an intervening piece of provider
    // evidence either (see `isControllerAbandonedRun`) — it observed nothing,
    // so it must not displace a real run's proven coverage.
    !isControllerAbandonedRun(latestSettledRun);
  if (lastRun && isActiveRunSummaryStatus(lastRun.status) && !settledIsIntervening) {
    return lastSuccessfulRun ?? null;
  }
  if (latestSettledRun && latestSettledRun.status === "succeeded" && latestSettledRun.recovery_only) {
    return lastSuccessfulRun ?? latestSettledRun;
  }
  return healthClassifyingRun(latestSettledRun, lastSuccessfulRun);
}

/**
 * Narrow `coverageClassifyingRun`'s result — the SAME classifying run
 * health/coverage already resolved to (owner review, 2026-07-09) — down to
 * the minimal shape `ownerStateCausalEvidenceFrom` (`owner-state.ts`) needs.
 * `owner-state.ts` owns the causal-evidence-selection CONCEPT; this file
 * keeps owning run classification (`coverageClassifyingRun`,
 * `healthClassifyingRun`, `isOwnerCancelledRun`) since those already depend
 * on this file's local `ConnectorRunSummary`/run-status helpers. An
 * owner-cancelled `lastRun` is excluded by `coverageClassifyingRun` exactly
 * like the coverage/health projection — its own timestamp/status is never
 * passed through here when the classifying run is actually
 * `lastSuccessfulRun`.
 */
function classifiedRunForOwnerState(
  lastRun: ConnectorRunSummary | null,
  lastSuccessfulRun: ConnectorRunSummary | null,
  latestSettledRun: ConnectorRunSummary | null = lastRun
): ClassifiedRunForOwnerState | null {
  const classifyingRun = coverageClassifyingRun(lastRun, lastSuccessfulRun, latestSettledRun);
  if (isNullish(classifyingRun)) {
    return null;
  }
  return {
    last_at: classifyingRun.last_at,
    succeeded: mapRunStatus(classifyingRun.status) === "succeeded",
  };
}

// Generic terminal reasons that carry NO specific cause. Owner-facing text
// withholds them (see the placeholder filter below). A credential reason is
// never derived from connector text or a connector claim (Collection Profile
// Section 5.11), so these reasons pass through unchanged.
const GENERIC_TERMINAL_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "connector_reported_failed",
  "connector_exited",
  "unknown",
]);

/**
 * Roll per-stream evidence into the connection-scoped coverage axis.
 *
 * Stream/scope boundary: each `pendingDetailGap` and each `known_gap` is
 * already scoped to a stream (and, for detail gaps, parent_stream and
 * record_key as well). When *any* stream has pending durable retry
 * intent, we surface `retryable_gap` so a list row can never paint an
 * otherwise-clean run green over a pending backlog. When the only gap
 * evidence is terminal (owner-action required, or unclassified shape),
 * we surface `terminal_gap`. If both flavors exist, `terminal_gap`
 * dominates because it is the more urgent claim.
 *
 * Pending detail gaps are themselves runtime-retryable: the store only
 * surfaces rows with `status = 'pending'`, and the runtime has a retry
 * loop keyed on `next_attempt_after`. They never roll up as terminal on
 * their own — only the known_gap severity can promote to terminal.
 *
 * Manifest-declared accepted-coverage:
 *
 *   - A stream may declare `coverage_policy` of `unsupported`,
 *     `unavailable`, `deferred`, or `inventory_only`. When the run has
 *     no degrading gaps and at least one stream declares such a policy,
 *     the rollup surfaces the most-precise accepted-coverage label
 *     (precedence: `unsupported` > `unavailable` > `deferred` >
 *     `inventory_only`). Headline state can still be healthy because
 *     the manifest declared the absence as accepted.
 *
 *   - A stream that is declared BOTH `required: true` AND an accepted-
 *     coverage policy is contradictory (load-bearing AND accepted-
 *     absent). We surface the accepted-coverage label but record that
 *     the rollup is contradictory by also degrading via the
 *     `requiredButUnsupported` channel — see callers.
 */
function mapCoverageAxis(
  lastRun: ConnectorRunSummary | null,
  pendingDetailGaps: readonly PendingDetailGapSummary[] = [],
  manifestStreams: readonly ManifestStream[] = []
): CoverageAxis {
  const manifestByStream = firstManifestStreamsByName(manifestStreams);
  const requiredStreamEvidence = (stream: unknown): boolean => {
    if (typeof stream !== "string") {
      return true;
    }
    const manifestStream = manifestByStream.get(stream);
    return manifestStream ? isRequiredStream(manifestStream) : true;
  };
  const relevantEvidence = filterRunCoverageEvidence(lastRun, pendingDetailGaps, requiredStreamEvidence);
  const relevantPendingDetailGaps = relevantEvidence.pendingDetailGaps;
  const relevantRun = relevantEvidence.run;
  const hasDetailGap = hasPendingDetailGap(relevantPendingDetailGaps);
  const hasTerminal = hasTerminalKnownGap(relevantRun, relevantPendingDetailGaps);
  const hasRetryable = relevantRun ? relevantRun.known_gaps.some((gap) => isRetryableKnownGap(gap)) : false;
  // Contradictory manifest (required AND accepted-absent) takes precedence
  // over the success path so a misconfigured manifest can never paint
  // green. The label still names the declared accepted-coverage policy
  // so the dashboard can show *why* the projection refused to go green.
  const requiredAccepted = pickRequiredAcceptedCoverage(manifestStreams);
  if (requiredAccepted !== null) {
    return requiredAccepted;
  }
  if (hasTerminal) {
    return "terminal_gap";
  }
  if (hasDetailGap || hasRetryable) {
    return "retryable_gap";
  }
  if (!lastRun) {
    return "unknown";
  }
  if (isCoverageSuccessRunStatus(lastRun.status)) {
    // Promote an accepted-coverage label only when the success path is
    // otherwise clean; this surfaces the most-precise honest claim
    // ("we accept that `messages` is unsupported on this connector")
    // without inventing precision the run did not justify.
    const accepted = pickAcceptedCoverage(manifestStreams);
    return accepted ?? "complete";
  }
  if (isCoverageFailureRunStatus(lastRun.status)) {
    return "partial";
  }
  return "unknown";
}

const DEGRADING_REPORT_COVERAGE_ROLLUP_ORDER = ["terminal_gap", "retryable_gap", "gaps", "partial"] as const;

export function rollupCollectionReportCoverageOverride(
  currentAxis: CoverageAxis,
  report: readonly CollectionReportEntry[],
  manifestStreams: readonly ManifestStream[] = []
): CoverageAxis | null {
  const manifestByStream = firstManifestStreamsByName(manifestStreams);
  const requiredReport = report.filter((entry) => {
    const manifestStream = manifestByStream.get(entry.stream);
    return manifestStream ? isRequiredStream(manifestStream) : entry.required;
  });
  const currentIndex = DEGRADING_REPORT_COVERAGE_ROLLUP_ORDER.indexOf(
    currentAxis as (typeof DEGRADING_REPORT_COVERAGE_ROLLUP_ORDER)[number]
  );
  const currentRank = currentIndex === -1 ? DEGRADING_REPORT_COVERAGE_ROLLUP_ORDER.length : currentIndex;
  const conditions = new Set(requiredReport.map((entry) => entry.coverage_condition));
  const degrading =
    DEGRADING_REPORT_COVERAGE_ROLLUP_ORDER.slice(0, currentRank).find((axis) => conditions.has(axis)) ?? null;
  if (degrading) {
    return degrading;
  }
  // A required stream resting at unknown coverage blocks the clean-success
  // promotion: the connection axis resolves to `unknown`, which
  // `sourceCoverageCondition` reads as a non-true `SourceCoverageComplete`
  // (never Healthy) and `deriveForwardDisposition` reads as `unmeasured` —
  // a maintainer/system disposition, not an owner CTA. Applied ONLY when the
  // current axis is non-degrading (worst-wins preserved): an existing
  // terminal_gap / retryable_gap / gaps / partial axis is never upgraded to
  // `unknown` by missing measurement evidence.
  if (
    currentIndex === -1 &&
    currentAxis !== "unknown" &&
    requiredReport.some((entry) => entry.coverage_condition === "unknown")
  ) {
    return "unknown";
  }
  // Symmetric promotion: when the run-classification stage (buildCoverageEvidence /
  // mapCoverageAxis) has no run to classify and lands on `unknown` — for any reason,
  // on any connector — but the independently-built collection_report already proves
  // every required stream `complete` from its own durable evidence, promote the
  // connection axis to match. Never touches an already-resolved degrading axis
  // (worst-wins preserved) and never fires on partial evidence (every required
  // stream must be complete).
  if (
    currentAxis === "unknown" &&
    requiredReport.length > 0 &&
    requiredReport.every((entry) => entry.coverage_condition === "complete")
  ) {
    return "complete";
  }
  return null;
}

/**
 * Connection-level unfillable-accounted rollup (§10-A / `unfillableAccounted`),
 * a sibling of {@link rollupCollectionReportCoverageOverride}: `true` only when
 * the resolved connection coverage axis is `terminal_gap`, EVERY required
 * stream whose own `coverage_condition` is `terminal_gap` is itself
 * `coverage_unfillable_accounted`, AND no OTHER required stream is sitting at
 * any less-settled condition (`unknown`, `retryable_gap`, `gaps`, `partial` —
 * anything that is not `terminal_gap` and not an accepted/complete axis).
 *
 * That last clause is load-bearing: `terminal_gap` outranks `unknown` in
 * {@link DEGRADING_REPORT_COVERAGE_ROLLUP_ORDER}'s worst-wins precedence, so a
 * connection can resolve to `terminal_gap` even when a SECOND required stream
 * is merely unmeasured (never a `terminal_gap` entry at all — it is invisible
 * to a filter that only looks at `terminal_gap` entries). Without this check,
 * proving one stream's terminal gap accounted-for would silently paper over
 * an unrelated stream that was simply never measured — exactly the false
 * green the design intends to forbid (google-maps/whatsapp are the concrete
 * shape of that other stream: zero coverage evidence, not a proven
 * shortfall). Kept as a separate boolean-returning function rather than
 * folded into the axis rollup's return shape so that function's existing
 * bare-`CoverageAxis` contract (and its tests) is untouched — this is
 * strictly additive.
 *
 * `resolvedAxis` must be the SAME axis `rollupCollectionReportCoverageOverride`
 * settled on (its return value, or the pre-override axis when it returned
 * `null`) — never independently re-derived, so the two can never disagree
 * about whether the connection is even in `terminal_gap` state. When
 * `resolvedAxis !== "terminal_gap"` this always returns `false`: partial
 * proof of a `retryable_gap`/`gaps`/`partial` axis is not this claim.
 */
/**
 * `true` when the connection's resolved coverage is `unknown` only because its
 * required streams rest on the connector's own collected report: every required
 * stream is `complete` or a reported-collected `unknown`, and at least one is the
 * latter. Any stream unknown for another reason (no proof, an unbound release)
 * makes it `false`, so a report never hides a measurement gap.
 */
export function rollupCollectionReportReportedCollected(
  resolvedAxis: CoverageAxis,
  report: readonly CollectionReportEntry[],
  manifestStreams: readonly ManifestStream[] = []
): boolean {
  if (resolvedAxis !== "unknown") {
    return false;
  }
  const manifestByStream = firstManifestStreamsByName(manifestStreams);
  const requiredEntries = report.filter((entry) => {
    const manifestStream = manifestByStream.get(entry.stream);
    return manifestStream ? isRequiredStream(manifestStream) : entry.required;
  });
  const isReported = (entry: CollectionReportEntry): boolean =>
    entry.coverage_condition === "unknown" && entry.coverage_reported_collected === true;
  return (
    requiredEntries.length > 0 &&
    requiredEntries.some(isReported) &&
    requiredEntries.every((entry) => entry.coverage_condition === "complete" || isReported(entry))
  );
}

export function rollupCollectionReportUnfillableAccounted(
  resolvedAxis: CoverageAxis,
  report: readonly CollectionReportEntry[],
  manifestStreams: readonly ManifestStream[] = []
): boolean {
  if (resolvedAxis !== "terminal_gap") {
    return false;
  }
  const manifestByStream = firstManifestStreamsByName(manifestStreams);
  const requiredEntries = report.filter((entry) => {
    const manifestStream = manifestByStream.get(entry.stream);
    return manifestStream ? isRequiredStream(manifestStream) : entry.required;
  });
  const requiredTerminalGapEntries = requiredEntries.filter((entry) => entry.coverage_condition === "terminal_gap");
  // Every OTHER required stream must already be settled non-degrading
  // (`complete`, or an accepted-coverage label) — never `unknown`,
  // `retryable_gap`, `gaps`, or `partial`. Those axes are invisible to the
  // terminal-gap-only filter above but must still block the connection.
  const anyOtherRequiredStreamUnsettled = requiredEntries.some(
    (entry) =>
      entry.coverage_condition !== "terminal_gap" &&
      entry.coverage_condition !== "complete" &&
      entry.coverage_condition !== "unsupported" &&
      entry.coverage_condition !== "unavailable" &&
      entry.coverage_condition !== "deferred" &&
      entry.coverage_condition !== "inventory_only"
  );
  if (anyOtherRequiredStreamUnsettled) {
    return false;
  }
  // The resolved axis is terminal_gap, so at least one required stream must be
  // — this guard only protects against a caller passing a mismatched
  // `resolvedAxis`/`report` pair (a mismatch is a caller bug, not a state to
  // claim accounted for).
  return (
    requiredTerminalGapEntries.length > 0 &&
    requiredTerminalGapEntries.every((entry) => entry.coverage_unfillable_accounted === true)
  );
}

/**
 * Oldest proof time among required streams whose coverage is proven complete —
 * the anchor the connection's Healthy gate ages against. Accepted-policy,
 * non-required, and unproven streams never contribute: an accepted absence
 * has no proof to age, and an unproven stream already blocks Healthy through
 * the coverage axis.
 */
function oldestRequiredCompleteEvidenceAsOf(report: readonly CollectionReportEntry[]): string | null {
  let oldest: string | null = null;
  for (const entry of report) {
    if (!(entry.required && entry.coverage_condition === "complete" && entry.evidence_as_of)) {
      continue;
    }
    if (oldest === null || entry.evidence_as_of < oldest) {
      oldest = entry.evidence_as_of;
    }
  }
  return oldest;
}

/**
 * Cap an ISO-8601 anchor at an older proof time: the result is never NEWER
 * than the cap, and a `null` anchor stays `null` (a cap must not invent
 * proof). ISO-8601 UTC strings compare lexicographically.
 */
function capIsoAnchor(anchor: string | null, cap: string | null): string | null {
  if (anchor === null || cap === null) {
    return anchor;
  }
  return cap < anchor ? cap : anchor;
}

/**
 * Whether a run SUCCEEDED recently enough to satisfy the connection's own
 * staleness window — the affirmative "this source is collecting" fact.
 *
 * Deliberately reads the last SUCCESSFUL run, not the last attempt: a failed
 * attempt proves nothing collected, and `deriveReferenceFreshness` already
 * stales a connection whose newest attempt failed after its newest success.
 * `null`/unparseable anchors and an absent window all answer `false`, so this
 * predicate can only ever WITHHOLD an override, never manufacture one.
 */
function hasSucceededWithinStalenessWindow(
  lastSuccessfulRunAt: string | null,
  nowIso: string | null,
  maximumStalenessSeconds: number
): boolean {
  if (lastSuccessfulRunAt === null) {
    return false;
  }
  const successTime = Date.parse(lastSuccessfulRunAt);
  const nowTime = nowIso === null ? Date.now() : Date.parse(nowIso);
  if (!(Number.isFinite(successTime) && Number.isFinite(nowTime))) {
    return false;
  }
  return nowTime - successTime <= maximumStalenessSeconds * 1000;
}

/**
 * Proof-age freshness override: the Healthy gate is anchored to the OLDEST
 * required-stream proof, not the newest run. When stored latest-attempt
 * evidence carried an older proof than the classifying run, freshness is
 * RECOMPUTED with its anchors capped at that proof time — the anchor feeds
 * the freshness computation itself (same derivation, same staleness policy,
 * injected `nowIso`), never a post-hoc status comparison. Connections with
 * no staleness window (`maximum_staleness_seconds` absent) have no window to
 * age the proof against and keep their computed freshness unchanged.
 *
 * THE CRY-WOLF GUARD (live defect 2026-08-26). `apple_contacts`
 * (`cin_bdec2f6aff86505009582452`) ran SUCCEEDED four times on 2026-08-26 and
 * rendered "Needs refresh · Last refreshed yesterday. Refreshes on schedule."
 * Nothing was wrong with it and the owner had nothing to do.
 *
 * The cause is one signal counted twice. `apple_contacts` collects contacts by
 * incremental CardDAV sync, so a no-change run legitimately commits its
 * checkpoint while carrying no `covered`/`considered` keys. The stream-fact
 * fold's measured-boundary guard (`mergeEventStreamFacts`,
 * `connector-summary-read-model.ts`) then — correctly — KEEPS the older, fully
 * enumerated `contacts` fact rather than letting an unmeasured pass destroy a
 * genuine proof. That preserved fact keeps its original provenance, so its
 * `evidence_as_of` is deliberately frozen at the last full enumeration. Feeding
 * that intentionally-frozen timestamp back in as a FRESHNESS clock re-reads
 * "we chose not to overwrite this proof" as "this source has not collected",
 * flipping `freshness` to `stale`. From there the cascade is mechanical: the
 * `Fresh` condition goes false at `warning` severity -> `state: degraded` ->
 * amber tone -> `staleFreshnessIsSoleDegradation` -> the "Needs refresh" pill.
 *
 * So: when a run SUCCEEDED inside the connection's own staleness window, this
 * override is withheld. Proof age is still reported — through
 * `coverage_proven_at`, which renders "Coverage last proven N days ago." beside
 * a green pill (80872b1fc). That annotation is the honest channel for this
 * fact: it states the proof's real age without claiming an owner action that
 * does not exist. "Needs refresh" must mean the owner has something to do; the
 * clock advancing past a proof the system deliberately preserved is not that.
 *
 * The guard is narrow by construction. It requires an affirmative recent
 * SUCCESS, so a connection that has genuinely stopped collecting — no
 * successful run inside its window — still ages against the proof anchor and
 * still stales exactly as before. Silencing a real staleness would be a worse
 * defect than the false alarm this removes.
 */
function proofAgeFreshnessOverride(
  healthInput: Parameters<typeof projectConnectorSummaryConnectionHealth>[0],
  report: readonly CollectionReportEntry[]
): Freshness | null {
  const proofAnchor = oldestRequiredCompleteEvidenceAsOf(report);
  if (!proofAnchor) {
    return null;
  }
  const maximumStalenessSeconds = getMaximumStalenessSeconds(healthInput.refreshPolicy);
  if (maximumStalenessSeconds === null) {
    return null;
  }
  if (
    hasSucceededWithinStalenessWindow(
      healthInput.lastSuccessfulRun?.last_at ?? null,
      healthInput.nowIso ?? null,
      maximumStalenessSeconds
    )
  ) {
    return null;
  }
  const current = healthInput.freshness;
  const classifyingRun = coverageClassifyingRun(
    healthInput.lastRun ?? null,
    healthInput.lastSuccessfulRun ?? null,
    healthInput.latestSettledRun ??
      fallbackLatestSettledRun(healthInput.lastRun ?? null, healthInput.lastSuccessfulRun ?? null)
  );
  const recomputed = deriveReferenceFreshness({
    lastAttemptedAt: classifyingRun ? classifyingRun.last_at : null,
    lastAttemptStatus: classifyingRun ? classifyingRun.status : null,
    lastSuccessfulRunAt: capIsoAnchor(healthInput.lastSuccessfulRun?.last_at ?? null, proofAnchor),
    maximumStalenessSeconds,
    now: healthInput.nowIso ?? new Date().toISOString(),
    recordLastUpdatedAt: capIsoAnchor(current?.captured_at ?? null, proofAnchor),
  });
  if (recomputed.status === current?.status && recomputed.captured_at === current?.captured_at) {
    return null;
  }
  return recomputed;
}

export function refineConnectionHealthWithCollectionReport(
  healthInput: Parameters<typeof projectConnectorSummaryConnectionHealth>[0],
  initialConnectionHealth: ConnectionHealthSnapshot,
  collectionReport: readonly CollectionReportEntry[],
  options: { readonly promoteToComplete?: boolean } = {}
): ConnectionHealthSnapshot {
  const lastRun = filterRunGapsProvenCompleteByReport(healthInput.lastRun ?? null, collectionReport);
  const lastSuccessfulRun = filterRunGapsProvenCompleteByReport(
    healthInput.lastSuccessfulRun ?? null,
    collectionReport
  );
  const latestSettledRunInput =
    healthInput.latestSettledRun ??
    fallbackLatestSettledRun(healthInput.lastRun ?? null, healthInput.lastSuccessfulRun ?? null);
  const latestSettledRun = filterRunGapsProvenCompleteByReport(latestSettledRunInput, collectionReport);
  const runEvidenceRefined =
    lastRun !== healthInput.lastRun ||
    lastSuccessfulRun !== healthInput.lastSuccessfulRun ||
    latestSettledRun !== latestSettledRunInput;
  const refinedHealthInput = runEvidenceRefined
    ? { ...healthInput, lastRun, lastSuccessfulRun, latestSettledRun }
    : healthInput;
  const reportAlignedHealth = runEvidenceRefined
    ? projectConnectorSummaryConnectionHealth(refinedHealthInput)
    : initialConnectionHealth;
  const rolledUpOverride = rollupCollectionReportCoverageOverride(
    reportAlignedHealth.axes.coverage,
    collectionReport,
    healthInput.manifestStreams
  );
  // A caller that cannot date the proof (a local-device connection with no
  // as-of) must not see the connection lifted to complete by its streams.
  const coverageOverride =
    rolledUpOverride === "complete" && options.promoteToComplete === false ? null : rolledUpOverride;
  // The axis the connection actually settles on: the override when the report
  // degraded/upgraded it, otherwise the pre-report axis unchanged. Computing
  // `unfillableAccounted` against THIS resolved axis (not blindly whenever a
  // report exists) means a stream proof can only ever soften an ALREADY
  // `terminal_gap` connection — it can never manufacture a `terminal_gap`
  // classification that didn't already exist, and it is correctly `false`
  // whenever the resolved axis is anything else.
  const resolvedAxis = coverageOverride ?? reportAlignedHealth.axes.coverage;
  const unfillableAccounted = rollupCollectionReportUnfillableAccounted(
    resolvedAxis,
    collectionReport,
    healthInput.manifestStreams
  );
  const unknownReportedCollected = rollupCollectionReportReportedCollected(
    resolvedAxis,
    collectionReport,
    healthInput.manifestStreams
  );
  const freshnessOverride = proofAgeFreshnessOverride(refinedHealthInput, collectionReport);
  if (coverageOverride === null && freshnessOverride === null && !unfillableAccounted && !unknownReportedCollected) {
    return reportAlignedHealth;
  }
  return projectConnectorSummaryConnectionHealth({
    ...refinedHealthInput,
    ...(freshnessOverride ? { freshness: freshnessOverride } : {}),
    ...(coverageOverride || unfillableAccounted || unknownReportedCollected
      ? {
          coverageOverride: {
            axis: resolvedAxis,
            unfillableAccounted,
            ...(unknownReportedCollected ? { unknownReportedCollected } : {}),
          },
        }
      : {}),
  });
}

function applyCoverageOverride(
  resolvedCoverage: {
    axis: CoverageAxis;
    requiredButAccepted: boolean;
    unfillableAccounted?: boolean;
  },
  coverageOverride:
    | {
        readonly axis: CoverageAxis | undefined;
        readonly requiredButAccepted?: boolean;
        readonly unfillableAccounted?: boolean;
        readonly unknownReportedCollected?: boolean;
      }
    | null
    | undefined
): {
  axis: CoverageAxis;
  requiredButAccepted: boolean;
  unfillableAccounted?: boolean;
  unknownReportedCollected?: boolean;
} {
  if (!coverageOverride || coverageOverride.axis === undefined) {
    return resolvedCoverage;
  }
  return {
    axis: coverageOverride.axis,
    requiredButAccepted: coverageOverride.requiredButAccepted ?? resolvedCoverage.requiredButAccepted,
    // Unlike `requiredButAccepted`, this is NEVER inherited from
    // `resolvedCoverage` when the override is silent about it: an override
    // that changes the axis but says nothing about unfillable-proof must not
    // accidentally carry forward a `true` that was only ever proven for the
    // PRE-override axis/report pairing. Absent/`false` on the override always
    // means `false` here.
    unfillableAccounted: coverageOverride.unfillableAccounted === true,
    ...(coverageOverride.unknownReportedCollected === true ? { unknownReportedCollected: true } : {}),
  };
}

// ─── Per-stream Collection Report (Tranche C — derived on read) ───────────────
//
// `buildCollectionReport` is the control-plane projection half of the per-run
// Collection Report (`define-connector-progress-evidence-contract`). It reads the
// runtime `collection_facts` block (objective per-stream facts the runtime
// stamped on the terminal event — collected count, considered-or-`unknown`,
// checkpoint, skip, pending-detail-gap count) and DERIVES, on read, each stream's
// coverage condition and forward disposition from those facts plus the
// connection-level freshness / refresh-policy / open-attention evidence only this
// layer holds. The runtime never stamped either derived axis; deriving on read
// keeps the report honest as data ages.
//
// The load-bearing honesty mechanism is the per-stream coverage gate: a stream
// that collected records, recorded no gaps, and declared NO considered
// denominator reads `unknown` — never `complete`. The pure `deriveForwardDisposition`
// back-stop then maps `unknown` -> `checking`, so collected-count alone can never
// be projected as a completed stream or a recoverable gap. This is the Collection
// Report's reason for existing.

/** Considered axis: a known non-negative integer denominator, or `unknown`. */
type ConsideredAxis = number | "unknown";

/** One derived per-stream Collection Report entry on the owner/control-plane surface. */
export interface CollectionReportEntry {
  /** Committed-checkpoint status from the runtime fact block, or `unknown`. */
  readonly checkpoint: string;
  /** Raw per-stream collected count from the runtime fact block (never a verdict). */
  readonly collected: number;
  /** How many of `collected` were older than the owner's start date and not saved. Omitted when zero. */
  readonly records_before_start_date?: number;
  /** Known considered denominator, or `unknown` when the connector declared none. */
  readonly considered: ConsideredAxis;
  /** Derived coverage condition from the canonical {@link CoverageAxis} vocabulary. */
  readonly coverage_condition: CoverageAxis;
  /** Manifest-declared coverage proof strategy, or `null` when not yet instrumented. */
  readonly coverage_strategy: CoverageEvidenceStrategy | null;
  /**
   * `true` only when `coverage_condition === "terminal_gap"` AND every
   * terminal detail gap on this stream carries durable per-item impossibility
   * proof ({@link isStreamFullyUnfillableAccounted}). `false`/absent for every
   * other coverage condition (including a `terminal_gap` stream with even one
   * unproven gap) — this is never a hint, only a settled per-stream fact the
   * connection-level rollup can trust without re-deriving it. Optional so
   * every pre-existing `CollectionReportEntry` literal (test fixtures, older
   * callers) that omits it is read as `false` — the same "absent means not
   * accounted for" convention every other field on this rollup already uses.
   */
  readonly coverage_unfillable_accounted?: boolean;
  /**
   * `true` when this stream's `unknown` condition is the connector's own
   * positive report, cross-checked against the host's delivery accounting but
   * not against the source. It is a stated state, not a gap: a reader shows it
   * as "the connector reports it collected this", never as `complete`. Omitted
   * for every other condition.
   */
  readonly coverage_reported_collected?: boolean;
  /**
   * Connector-declared `covered` count (in-boundary items accounted for: emitted +
   * suppressed-because-unchanged), or `unknown` when the connector declared none.
   * When known it is the numerator the coverage gate compares against `considered`,
   * so a steady-state full-sync run reads `complete` without a false `partial`.
   */
  readonly covered: ConsideredAxis;
  /**
   * Terminal time of the run that produced this stream's fact — the classifying
   * run's terminal time, or the stored latest-attempt evidence's terminal time
   * when the classifying run did not attempt the stream. `null` when no fact
   * exists. This is the proof age the connection's Healthy gate anchors to.
   */
  readonly evidence_as_of: string | null;
  /** Derived forward disposition (what the next run is expected to do on this stream). */
  readonly forward_disposition: ForwardDisposition;
  /** Manifest-declared freshness proof strategy, or `null` when not yet instrumented. */
  readonly freshness_strategy: FreshnessEvidenceStrategy | null;
  /** Current retry state from the durable gap store. Absent when no such state was observed. */
  readonly detail_gap_retry?: "pending" | "exhausted";
  /** Open items DataConnect set aside on this stream (terminal `quarantined` rows). Absent when none or unmeasured. */
  readonly set_aside_items?: number;
  /** Open items that cannot be copied: set aside after repeated tries, or lost at the source. Absent when none or unmeasured. */
  readonly permanent_items?: number;
  /** Those items by recorded reason (`reason: null` holds the rows with none worded). Sums to `permanent_items`. */
  readonly permanent_reasons?: readonly PermanentReasonBucket[];
  /** True when a bounded read produced `permanent_items`, so it is a floor, not a count. */
  readonly permanent_items_is_floor?: boolean;
  /**
   * Open retryable items, one per gap row read, oldest first, with when each first failed and the try
   * evidence its row holds. The owner's day is cut by the reader. Rows read are bounded, so this can understate.
   */
  readonly waiting_items?: readonly WaitingItem[];
  /** The owner-scoped distinct projection covers the exact pending count for this kind. */
  readonly waiting_items_complete?: true;
  /** Count of pending recoverable detail gaps for this stream (locators stay in the detail-gap backlog). */
  readonly pending_detail_gaps: number;
  readonly pending_detail_gaps_is_floor: boolean;
  /**
   * Manifest-declared load-bearing flag (`required !== false`). `false` for a
   * stream with no manifest entry — an undeclared fact-only stream never
   * blocks the connection verdict.
   */
  readonly required: boolean;
  /** The `SKIP_RESULT` fact for this stream, or `null`. */
  readonly skipped: RuntimeCollectionFactSkip | null;
  readonly stream: string;
}

/** One durable latest-attempt stream fact read from the connector-summary read model. */
export interface LatestStreamFactRecord {
  readonly evidenceAsOf: string | null;
  readonly fact: RuntimeCollectionFact;
  readonly runId: string | null;
}

/**
 * A stream's effective fact plus its provenance. `source`/`runId` bound
 * `state_stream` checkpoint inheritance to facts from the SAME run — a child
 * carried from one run never inherits a parent checkpoint committed by a
 * different run.
 */
interface EffectiveStreamFact {
  readonly evidenceAsOf: string | null;
  readonly fact: RuntimeCollectionFact;
  readonly runId: string | null;
  readonly source: "classifying" | "stored";
}

/**
 * Whether a stream fact carries a MEASURED enumeration boundary — a
 * `considered` denominator the connector measured at the enumeration site.
 *
 * Mirrors `factCarriesMeasuredBoundary` in `connector-summary-read-model.ts`
 * (the store-layer fold's second, INDEPENDENT floor). That floor exists
 * because `checkpointProvesStreamCoverage` alone is not proof: an
 * incremental change-feed pass can commit its checkpoint honestly while
 * withholding coverage keys entirely (its `considered` would count only
 * CHANGED resources), so a checkpoint-only re-measurement must never be
 * treated as strong enough to erase a stream's prior measured proof. This is
 * a test of PRESENCE, never magnitude — even a genuine zero counts.
 */
function factCarriesMeasuredBoundary(fact: RuntimeCollectionFact): boolean {
  return typeof fact.considered === "number" && Number.isFinite(fact.considered) && fact.considered >= 0;
}

/**
 * Resolve each stream's effective fact: the classifying run's own facts,
 * overlaid onto the durable latest-attempt store. The classifying run wins
 * for streams it attempted (it is the newest terminal run, so its fact is
 * the newest attempt even when the fold has not caught up) UNLESS doing so
 * would erase durable proof with an attempt that proves nothing — the same
 * TWO monotonic durable-proof floors `mergeEventStreamFacts`
 * (`connector-summary-read-model.ts`) already enforces at the store layer:
 *
 *   1. Checkpoint floor: once a stream's STORED fact proves durable coverage
 *      (`checkpointProvesStreamCoverage`), a classifying attempt whose OWN
 *      fact does not also prove durable coverage keeps the existing
 *      (stronger) stored fact and its provenance instead of shadowing it.
 *   2. Measured-boundary floor (independent of #1): once a stream's STORED
 *      fact carries a measured `considered` denominator
 *      (`factCarriesMeasuredBoundary`), a classifying attempt that carries
 *      none does not replace it — a checkpoint can commit honestly on a run
 *      that structurally cannot measure (e.g. an incremental change-feed
 *      pass), and letting that checkpoint-only attempt win would silently
 *      regress a proven stream back to "not measured" (ledger item B7: Apple
 *      Contacts' `contacts` stream measured `considered: 1, covered: 1` on
 *      one run, then a later run committed the same checkpoint with no
 *      `considered` at all — the checkpoint floor alone let the weaker
 *      attempt win and shadow the durable store's still-correct proof).
 *
 * A classifying fact that itself clears BOTH floors (a genuine
 * `committed`/`disabled` re-measurement that also measures a boundary)
 * still replaces the stored fact normally — forward progress is unaffected.
 * A stream with no durably-proven stored fact is unaffected by either floor:
 * the classifying run's attempt — resolved or not — still wins, so a
 * never-proven stream keeps surfacing its newest (possibly unresolved)
 * attempt. The store fills streams the classifying run did not attempt at
 * all. Stored run-local pending-gap counts are dropped — the durable gap
 * store is the current retry contract, and a stale stored count must not
 * fabricate a retryable gap.
 *
 * A recovery-only classifying run's `collection_facts` is always `null`
 * (see `buildCollectionFacts`'s `recoveryOnly` handling in
 * connector-gap-bounding.ts — a recovery-only run performs no forward/list
 * inventory pass, so it cannot produce a trustworthy fact for any stream),
 * so every stream falls through to the stored/prior fact below with its own
 * unmodified provenance. No recovery-only special case is needed here.
 */
function resolveEffectiveStreamFacts(input: {
  readonly collectionFacts: RuntimeCollectionFacts | null;
  readonly collectionFactsAsOf?: string | null;
  readonly collectionFactsRunId?: string | null;
  readonly latestStreamFacts?: ReadonlyMap<string, LatestStreamFactRecord> | null;
}): Map<string, EffectiveStreamFact> {
  const factByStream = new Map<string, EffectiveStreamFact>();
  for (const fact of input.collectionFacts?.streams ?? []) {
    if (!factByStream.has(fact.stream)) {
      factByStream.set(fact.stream, {
        evidenceAsOf: input.collectionFactsAsOf ?? null,
        fact,
        runId: input.collectionFactsRunId ?? null,
        source: "classifying",
      });
    }
  }
  for (const [stream, record] of input.latestStreamFacts ?? []) {
    if (record.fact.stream !== stream) {
      continue;
    }
    const classifying = factByStream.get(stream);
    const storedProvesDurableCoverage = checkpointProvesStreamCoverage(record.fact.checkpoint);
    const classifyingProvesDurableCoverage = classifying
      ? checkpointProvesStreamCoverage(classifying.fact.checkpoint)
      : false;
    const storedCarriesMeasuredBoundary = factCarriesMeasuredBoundary(record.fact);
    const classifyingCarriesMeasuredBoundary = classifying ? factCarriesMeasuredBoundary(classifying.fact) : false;
    if (
      classifying &&
      (!storedProvesDurableCoverage || classifyingProvesDurableCoverage) &&
      (!storedCarriesMeasuredBoundary || classifyingCarriesMeasuredBoundary)
    ) {
      // A classifying attempt exists for this stream and it clears BOTH
      // floors relative to the stored fact — either the stored fact has
      // nothing durable to protect on that floor, or the classifying fact
      // matches its strength — so the classifying run's own newest attempt
      // wins as usual.
      continue;
    }
    // No classifying attempt shadows this stream, OR the stored fact clears a
    // floor (durable checkpoint proof, or a measured boundary) that the
    // classifying run's own attempt for this stream does not: keep the
    // stronger, already-proven stored fact and its provenance — do not let a
    // newer, weaker attempt regress it (mirrors `mergeEventStreamFacts`'s
    // two independent monotonicity guards).
    factByStream.set(stream, {
      evidenceAsOf: record.evidenceAsOf,
      fact: {
        ...record.fact,
        pending_detail_gaps: 0,
        ...(record.fact.permanent_detail_gaps ? { permanent_detail_gaps: 0 } : {}),
      },
      runId: record.runId,
      source: "stored",
    });
  }
  return factByStream;
}

/**
 * Build the per-stream Collection Report for a connection: one derived entry per
 * in-scope stream (the union of the manifest's declared streams and the streams
 * the runtime fact block reported), each carrying a derived coverage condition and
 * forward disposition. Pure: a function of the runtime fact block plus the
 * connection-level freshness / attention / refresh evidence the projection already
 * assembled. Derived on read — never frozen at run completion.
 *
 * Absence tolerances (each reads honestly, never as `complete`):
 *   - no fact block (old run / failed-early / malformed)  -> one `unknown` entry
 *     per manifest stream;
 *   - a manifest stream missing from the fact block        -> honest zero entry
 *     (`collected: 0`, `considered: unknown`, `checkpoint: unknown`);
 *   - a malformed `considered`                             -> `unknown` (re-validated
 *     defensively on read).
 */
/**
 * Whether committed evidence was measured under a boundary the connection no
 * longer declares.
 *
 * Pure string comparison of two fingerprints; the caller reads the declared one
 * once per connection. `undefined` declared means the caller holds no scope
 * (server-side connector, or a test), so no comparison is made and prior
 * behavior is preserved.
 *
 * Evidence carrying NO fingerprint came from a collector predating the scope
 * contract, which by definition ran a full pass — it satisfies only an
 * `unscoped` declaration. Crediting it for a narrowed boundary would claim an
 * enforcement that never happened.
 */
function collectionEvidenceScopeIsStale(
  evidenceScope: string | null | undefined,
  declaredScope: string | null | undefined
): boolean {
  if (declaredScope === undefined || declaredScope === null) {
    return false;
  }
  const declared = declaredScope.trim();
  const measured = typeof evidenceScope === "string" && evidenceScope.trim() ? evidenceScope.trim() : null;
  if (measured === null) {
    // The evidence records no boundary. That is a pre-scope collector, which by
    // definition ran a full pass, so it satisfies an `unscoped` declaration and
    // nothing narrower. Defaulting it to "unscoped" and comparing equal would
    // credit a bound it never enforced; defaulting it to stale would strand
    // every legacy connection. Neither -- the claim is exactly as strong as the
    // evidence.
    return declared !== "unscoped";
  }
  return measured !== declared;
}

export function buildCollectionReport(input: {
  readonly collectionFacts: RuntimeCollectionFacts | null;
  /** Terminal time of the classifying run (stamps evidence_as_of on its facts). */
  readonly collectionFactsAsOf?: string | null;
  /** Run id of the classifying run (bounds state_stream inheritance to one run). */
  readonly collectionFactsRunId?: string | null;
  /**
   * Durable per-stream latest-attempt evidence from the connector-summary
   * read model. Fills streams the classifying run did not attempt; never
   * overrides the classifying run's own facts.
   */
  readonly latestStreamFacts?: ReadonlyMap<string, LatestStreamFactRecord> | null;
  readonly manifestStreams: readonly ManifestStream[];
  /**
   * Whether the composed projection still authorizes a required stream to
   * claim `complete`. Defaults to true for callers that have no health
   * projection; owner-summary projection supplies the typed reliability gate.
   */
  readonly requiredCoverageEvidenceAuthoritative?: boolean;
  /**
   * Current durable pending DETAIL_GAP rows read from the gap store. Runtime
   * `collection_facts` are run-local; these rows are the current retry contract.
   * Threading them here keeps the per-stream report aligned with the connection
   * rollup when a pending gap exists but no terminal run fact block is available.
   */
  readonly pendingDetailGaps?: readonly PendingDetailGapSummary[];
  readonly pendingDetailGapsReadLimit?: number | null;
  /** Exact pending (retryable) counts per stream from one count query; replaces the bounded-row count and clears the floor. */
  readonly exactPendingGapCountByStream?: ReadonlyMap<string, number> | null;
  /** The exact count was asked for and could not be read: row and run counts are floors, never totals. */
  readonly pendingGapCountUnavailable?: boolean;
  readonly terminalDetailGapsByStream?: ReadonlyMap<string, number> | null;
  /**
   * Per-stream unfillable-accounted verdict (§10-A / `unfillableAccounted`),
   * read from the durable detail-gap store's terminal rows. `null`/absent
   * means unmeasured (the store has not implemented the read); every stream
   * then reports `coverage_unfillable_accounted: false`, preserving the prior
   * (never-set) behavior.
   */
  readonly unfillableAccountedByStream?: ReadonlyMap<string, boolean> | null;
  readonly freshness: FreshnessAxis;
  readonly attentionOpen: boolean;
  readonly refresh: ConnectionRefreshEvidence | null;
  readonly schedule?: { readonly enabled: boolean } | null;
  /**
   * Fingerprint of the boundary this connection CURRENTLY declares, read once
   * per connection by the caller (never per stream — this must not become an
   * N+1). When the classifying run's evidence was measured under a different
   * boundary, that evidence describes a region the owner is no longer asking
   * about, so it is declassified here rather than reinterpreted: coverage falls
   * back to the honest `unknown` until a fresh run recomputes it.
   *
   * Omitted by callers that hold no scope (server-side connectors, tests), in
   * which case no staleness comparison is performed and behavior is unchanged.
   */
  readonly declaredCollectionScope?: string | null;
}): CollectionReportEntry[] {
  const { inScope, ...entryIndexes } = indexCollectionReportInputs(input);
  // One comparison for the whole report, not one per stream.
  const evidenceScopeIsStale = collectionEvidenceScopeIsStale(
    input.collectionFacts?.collection_scope,
    input.declaredCollectionScope
  );
  const entries = [...inScope].map((stream) =>
    buildCollectionReportEntry({
      stream,
      ...entryIndexes,
      attentionOpen: input.attentionOpen,
      evidenceScopeIsStale,
      freshness: input.freshness,
      refresh: input.refresh,
      schedule: input.schedule ?? null,
    })
  );
  return inheritStateStreamCoverageCondition(entries, entryIndexes.manifestByStream, {
    attentionOpen: input.attentionOpen,
    freshness: input.freshness,
    refresh: input.refresh,
    schedule: input.schedule ?? null,
  }).sort((a, b) => a.stream.localeCompare(b.stream));
}

/**
 * A projected child stream (manifest `state_stream: <parent>`) is FORBIDDEN
 * from emitting its own DETAIL_COVERAGE (`validateDetailCoverageAgainstManifest`
 * fails the run if it does) — its own `considered` is always blank, so
 * `deriveStreamCoverageCondition` always reads it as the honest `unknown`. That
 * per-stream `unknown` is correct evidence, but `rollupCollectionReportCoverageOverride`
 * treats a REQUIRED stream at `unknown` as blocking, which would void an
 * otherwise fully-proven source on a stream that was never supposed to carry
 * its own proof (Slack's `message_attachments`/`reactions`, e.g. B-166).
 *
 * This inherits the child's coverage condition from its declared parent
 * stream's entry, ONLY when:
 *
 *   1. the child's own condition is `unknown` (never overrides a real
 *      per-stream verdict — a genuinely-observed skip/gap/partial on the
 *      child itself is never masked by the parent);
 *   2. the manifest declares `state_stream` for the child (never invented —
 *      an ordinary sibling stream with no declared parent stays `unknown`);
 *   3. the parent's OWN entry (read from the SAME already-built report, never
 *      re-derived) is genuinely proven complete (`coverage_condition ===
 *      "complete"`, which `deriveGapFreeStreamCoverageCondition` only reaches
 *      via `evaluateStreamCoherence`'s `proven` verdict — never a bare
 *      committed checkpoint). An unproven parent (partial, unknown, any gap
 *      axis) leaves the child `unknown` — fail closed, exactly as an
 *      undeclared stream would.
 *
 * `forward_disposition` is re-derived from the inherited condition so it never
 * disagrees with the entry it sits on (mirrors `buildCollectionReportEntry`).
 * One pass, no transitive walk: a child whose parent is itself a child that
 * awaits inheritance stays `unknown`, which claims nothing.
 */
function inheritStateStreamCoverageCondition(
  entries: readonly CollectionReportEntry[],
  manifestByStream: ReadonlyMap<string, ManifestStream>,
  dispositionInput: {
    readonly attentionOpen: boolean;
    readonly freshness: FreshnessAxis;
    readonly refresh: ConnectionRefreshEvidence | null;
    readonly schedule?: { readonly enabled: boolean } | null;
  }
): CollectionReportEntry[] {
  const entryByStream = new Map(entries.map((entry) => [entry.stream, entry] as const));
  return entries.map((entry) => {
    if (entry.coverage_condition !== "unknown") {
      return entry;
    }
    const parentStream = stateStreamParent(manifestByStream.get(entry.stream));
    if (!parentStream) {
      return entry;
    }
    const parentEntry = entryByStream.get(parentStream);
    if (!parentEntry || parentEntry.coverage_condition !== "complete") {
      return entry;
    }
    const coverageCondition = parentEntry.coverage_condition;
    return {
      ...entry,
      coverage_condition: coverageCondition,
      forward_disposition: deriveForwardDisposition({
        attentionOpen: dispositionInput.attentionOpen,
        coverage: coverageCondition,
        freshness: dispositionInput.freshness,
        gapRetryable: false,
        refresh: dispositionInput.refresh,
        schedule: dispositionInput.schedule ?? null,
        unfillableAccounted: false,
      }),
    };
  });
}

interface IndexedCollectionReportInputs {
  readonly factByStream: ReadonlyMap<string, EffectiveStreamFact>;
  readonly inScope: ReadonlySet<string>;
  readonly manifestByStream: ReadonlyMap<string, ManifestStream>;
  readonly pendingGapCountByStream: ReadonlyMap<string, number>;
  readonly permanentGapCountByStream: ReadonlyMap<string, number>;
  readonly pendingGapCountIsFloor: boolean;
  /** The pending counts are the exact current counts: they alone decide the number, zero included. */
  readonly pendingGapCountsExact: boolean;
  readonly requiredCoverageEvidenceAuthoritative: boolean;
  readonly terminalGapCountByStream: ReadonlyMap<string, number>;
  readonly unfillableAccountedByStream: ReadonlyMap<string, boolean>;
}

/**
 * Normalize each source of per-stream evidence before any stream is assembled.
 * First-observed facts and manifest declarations remain authoritative, while the
 * in-scope union keeps missing evidence visible as an honest unknown entry.
 */
function indexCollectionReportInputs(input: {
  readonly collectionFacts: RuntimeCollectionFacts | null;
  readonly collectionFactsAsOf?: string | null;
  readonly collectionFactsRunId?: string | null;
  readonly latestStreamFacts?: ReadonlyMap<string, LatestStreamFactRecord> | null;
  readonly manifestStreams: readonly ManifestStream[];
  readonly requiredCoverageEvidenceAuthoritative?: boolean;
  readonly pendingDetailGaps?: readonly PendingDetailGapSummary[];
  readonly pendingDetailGapsReadLimit?: number | null;
  readonly exactPendingGapCountByStream?: ReadonlyMap<string, number> | null;
  readonly pendingGapCountUnavailable?: boolean;
  readonly terminalDetailGapsByStream?: ReadonlyMap<string, number> | null;
  readonly unfillableAccountedByStream?: ReadonlyMap<string, boolean> | null;
}): IndexedCollectionReportInputs {
  const factByStream = resolveEffectiveStreamFacts(input);
  const manifestByStream = firstManifestStreamsByName(input.manifestStreams);
  const pendingDetailGaps = input.pendingDetailGaps ?? [];
  const pendingReadLimit =
    typeof input.pendingDetailGapsReadLimit === "number" &&
    Number.isFinite(input.pendingDetailGapsReadLimit) &&
    input.pendingDetailGapsReadLimit > 0
      ? Math.floor(input.pendingDetailGapsReadLimit)
      : null;
  const exactPending = input.exactPendingGapCountByStream ?? null;
  const pendingGapCountByStream = exactPending ?? pendingDetailGapCountsByStream(pendingDetailGaps);
  const permanentGapCountByStream = pendingDetailGapCountsByStream(pendingDetailGaps, true);
  const terminalGapCountByStream = input.terminalDetailGapsByStream ?? new Map<string, number>();
  return {
    factByStream,
    // In-scope universe: manifest streams ∪ fact-block streams. A zero-record or
    // unreported stream is an honest entry, never silently dropped (dropping reads
    // as "not owed" when it is "unknown").
    inScope: new Set<string>([
      ...manifestByStream.keys(),
      ...factByStream.keys(),
      ...pendingGapCountByStream.keys(),
      ...permanentGapCountByStream.keys(),
      ...terminalGapCountByStream.keys(),
    ]),
    manifestByStream,
    pendingGapCountByStream,
    permanentGapCountByStream,
    pendingGapCountIsFloor:
      exactPending === null &&
      (input.pendingGapCountUnavailable === true || (pendingReadLimit !== null && pendingDetailGaps.length >= pendingReadLimit)),
    pendingGapCountsExact: exactPending !== null,
    requiredCoverageEvidenceAuthoritative: input.requiredCoverageEvidenceAuthoritative !== false,
    terminalGapCountByStream,
    unfillableAccountedByStream: input.unfillableAccountedByStream ?? new Map<string, boolean>(),
  };
}

function firstManifestStreamsByName(manifestStreams: readonly ManifestStream[]): ReadonlyMap<string, ManifestStream> {
  const manifestByStream = new Map<string, ManifestStream>();
  for (const stream of manifestStreams) {
    if (stream && typeof stream.name === "string" && stream.name && !manifestByStream.has(stream.name)) {
      manifestByStream.set(stream.name, stream);
    }
  }
  return manifestByStream;
}

function buildCollectionReportEntry(input: {
  readonly stream: string;
  readonly factByStream: ReadonlyMap<string, EffectiveStreamFact>;
  readonly pendingGapCountByStream: ReadonlyMap<string, number>;
  readonly permanentGapCountByStream: ReadonlyMap<string, number>;
  readonly terminalGapCountByStream: ReadonlyMap<string, number>;
  readonly unfillableAccountedByStream: ReadonlyMap<string, boolean>;
  readonly pendingGapCountIsFloor: boolean;
  readonly pendingGapCountsExact: boolean;
  readonly requiredCoverageEvidenceAuthoritative: boolean;
  readonly manifestByStream: ReadonlyMap<string, ManifestStream>;
  readonly freshness: FreshnessAxis;
  readonly attentionOpen: boolean;
  readonly refresh: ConnectionRefreshEvidence | null;
  readonly schedule?: { readonly enabled: boolean } | null;
  /** Whether this run's evidence was measured under a boundary no longer declared. */
  readonly evidenceScopeIsStale?: boolean;
}): CollectionReportEntry {
  const derived = deriveCollectionReportEntryCoverage(input);
  const { effective, effectiveFact, manifestStream } = derived;
  // Evidence measured under a boundary the owner has since changed describes a
  // region they are no longer asking about. It is not proof of the current one,
  // so it is declassified to the honest `unknown` rather than reinterpreted --
  // the same treatment `scoped: false` already gets, one level up. An accepted
  // -absence axis is a manifest statement about the stream itself, not a
  // measurement, so it survives a scope change untouched.
  const evidenceScopeStale = input.evidenceScopeIsStale === true && !readAcceptedCoveragePolicy(manifestStream);
  const coverageCondition = evidenceScopeStale ? "unknown" : derived.coverageCondition;
  // A stale-scope declassification to `unknown` must also withdraw any
  // unfillable-accounted claim: `unfillableAccounted` is only ever meaningful
  // paired with the SAME `terminal_gap` condition it was proven against.
  const unfillableAccounted = evidenceScopeStale ? false : derived.unfillableAccounted;
  const forwardDisposition = deriveForwardDisposition({
    attentionOpen: input.attentionOpen,
    coverage: coverageCondition,
    freshness: input.freshness,
    gapRetryable: coverageCondition === "retryable_gap",
    refresh: input.refresh,
    schedule: input.schedule ?? null,
    // The same withdrawn-on-stale-scope boolean the entry publishes as
    // `coverage_unfillable_accounted`, so this entry's disposition and its
    // coverage condition are read off one fact.
    unfillableAccounted,
  });
  return {
    checkpoint: effectiveFact.checkpoint ?? "unknown",
    collected: effectiveFact.collected,
    ...(effectiveFact.records_before_start_date
      ? { records_before_start_date: effectiveFact.records_before_start_date }
      : {}),
    considered: effectiveFact.considered === null ? "unknown" : effectiveFact.considered,
    coverage_condition: coverageCondition,
    coverage_strategy: readCoverageEvidenceStrategy(manifestStream),
    coverage_unfillable_accounted: unfillableAccounted,
    ...(coverageCondition === "retryable_gap" && input.pendingGapCountByStream.has(input.stream)
      ? { detail_gap_retry: "pending" }
      : {}),
    covered: effectiveFact.covered === null ? "unknown" : effectiveFact.covered,
    evidence_as_of: effective?.evidenceAsOf ?? null,
    forward_disposition: forwardDisposition,
    freshness_strategy: readFreshnessEvidenceStrategy(manifestStream),
    pending_detail_gaps: effectiveFact.pending_detail_gaps,
    pending_detail_gaps_is_floor: effectiveFact.pending_detail_gaps > 0 && input.pendingGapCountIsFloor,
    required: isRequiredStream(manifestStream),
    skipped: effectiveFact.skipped,
    stream: input.stream,
  };
}

interface CollectionReportEntryCoverage {
  readonly coverageCondition: CoverageAxis;
  readonly effective: EffectiveStreamFact | undefined;
  readonly effectiveFact: RuntimeCollectionFact;
  readonly manifestStream: ManifestStream | undefined;
  readonly unfillableAccounted: boolean;
}

function deriveCollectionReportEntryCoverage(input: {
  readonly stream: string;
  readonly factByStream: ReadonlyMap<string, EffectiveStreamFact>;
  readonly pendingGapCountByStream: ReadonlyMap<string, number>;
  readonly permanentGapCountByStream: ReadonlyMap<string, number>;
  readonly terminalGapCountByStream: ReadonlyMap<string, number>;
  readonly unfillableAccountedByStream: ReadonlyMap<string, boolean>;
  readonly manifestByStream: ReadonlyMap<string, ManifestStream>;
  readonly pendingGapCountsExact: boolean;
  readonly requiredCoverageEvidenceAuthoritative: boolean;
}): CollectionReportEntryCoverage {
  const effective = input.factByStream.get(input.stream);
  const hasRuntimeFact = effective !== undefined;
  const baseFact: RuntimeCollectionFact = effective?.fact ?? {
    checkpoint: null,
    collected: 0,
    considered: null,
    covered: null,
    pending_detail_gaps: 0,
    skipped: null,
    stream: input.stream,
  };
  const permanentGaps = Math.max(
    baseFact.permanent_detail_gaps ?? 0,
    input.permanentGapCountByStream.get(input.stream) ?? 0
  );
  const fact: RuntimeCollectionFact = {
    ...baseFact,
    // The exact current count alone decides the number, zero included: a stale run that said
    // 200 never outvotes a current 0. Without it, run and row counts stay floors (see the entry).
    pending_detail_gaps: input.pendingGapCountsExact
      ? input.pendingGapCountByStream.get(input.stream) ?? 0
      : Math.max(baseFact.pending_detail_gaps, input.pendingGapCountByStream.get(input.stream) ?? 0),
    ...(permanentGaps > 0 ? { permanent_detail_gaps: permanentGaps } : {}),
  };
  const manifestStream = input.manifestByStream.get(input.stream);
  const effectiveFact = applyStateStreamCheckpointInheritance({
    child: effective,
    fact,
    hasRuntimeFact,
    manifestStream,
    parentFacts: input.factByStream,
  });
  const terminalDetailGaps = input.terminalGapCountByStream.get(input.stream) ?? 0;
  const derivedCoverageCondition =
    terminalDetailGaps > 0
      ? "terminal_gap"
      : deriveStreamCoverageCondition(effectiveFact, manifestStream);
  // Only meaningful when the stream actually landed on `terminal_gap`: a
  // stream whose per-stream unfillable read happened to be `true` for some
  // other axis (it can't be — the map is only ever populated from terminal
  // gaps — but the guard keeps this honest by construction rather than by
  // coincidence of the current terminal-gap-only population path) must never
  // leak into a non-terminal_gap coverage condition.
  const unfillableAccounted =
    derivedCoverageCondition === "terminal_gap" && input.unfillableAccountedByStream.get(input.stream) === true;
  return {
    // A failed projection repair means the typed health layer cannot vouch for
    // its required evidence. A local policy result such as `inventory_only` or
    // `deferred` remains meaningful; only an authoritative `complete` claim is
    // withheld until that evidence is reliable again.
    coverageCondition:
      !input.requiredCoverageEvidenceAuthoritative &&
      isRequiredStream(manifestStream) &&
      derivedCoverageCondition === "complete"
        ? "unknown"
        : derivedCoverageCondition,
    effective,
    effectiveFact,
    manifestStream,
    unfillableAccounted,
  };
}

function applyStateStreamCheckpointInheritance(input: {
  readonly child: EffectiveStreamFact | undefined;
  readonly fact: RuntimeCollectionFact;
  readonly manifestStream: ManifestStream | undefined;
  readonly parentFacts: ReadonlyMap<string, EffectiveStreamFact>;
  readonly hasRuntimeFact: boolean;
}): RuntimeCollectionFact {
  const { child, fact, hasRuntimeFact, manifestStream, parentFacts } = input;
  if (
    !hasRuntimeFact ||
    fact.skipped ||
    fact.pending_detail_gaps > 0 ||
    readCoverageEvidenceStrategy(manifestStream) !== "checkpoint_window" ||
    checkpointProvesStreamCoverage(fact.checkpoint)
  ) {
    return fact;
  }
  const parentStream = stateStreamParent(manifestStream);
  if (!parentStream) {
    return fact;
  }
  const parent = parentFacts.get(parentStream);
  // Inheritance is bound to ONE run: a co-emitted child rides its parent's
  // cursor within the same pass, so a child fact carried from run N may only
  // inherit run N's parent checkpoint — never a checkpoint committed by a
  // different run.
  if (!(parent && child && parent.source === child.source && parent.runId === child.runId)) {
    return fact;
  }
  if (!checkpointProvesStreamCoverage(parent.fact.checkpoint)) {
    return fact;
  }
  return { ...fact, checkpoint: parent.fact.checkpoint };
}

function checkpointProvesStreamCoverage(checkpoint: string | null): boolean {
  return checkpoint === "committed" || checkpoint === "disabled";
}

function collectionReportClassifyingRun(input: {
  readonly lastRun: ConnectorRunSummary | null;
  readonly lastSuccessfulRun: ConnectorRunSummary | null;
  readonly latestSettledRun?: ConnectorRunSummary | null;
  readonly localDeviceBacked?: boolean;
}): ConnectorRunSummary | null {
  if (input.localDeviceBacked) {
    return null;
  }
  return coverageClassifyingRun(
    input.lastRun,
    input.lastSuccessfulRun,
    input.latestSettledRun ?? fallbackLatestSettledRun(input.lastRun, input.lastSuccessfulRun)
  );
}

/**
 * Project the per-stream Collection Report from the assembly inputs both the list
 * and detail surfaces already hold. The disposition's freshness and
 * open-attention inputs are read from the SAME connection-health snapshot the
 * headline is built from — `axes.freshness` and `axes.attention` — so a stream
 * entry's `forward_disposition` never disagrees with the connection-level
 * `forward_disposition` or the `needs_attention` pill. The refresh evidence is
 * the same `buildRefreshEvidence(refreshPolicy)` the snapshot used.
 */
export function projectCollectionReport(input: {
  readonly lastRun: ConnectorRunSummary | null;
  readonly lastSuccessfulRun?: ConnectorRunSummary | null;
  /**
   * The newest TERMINAL run (`status <> 'running'`), independent of whatever
   * is currently active. P1-1: without this, a settled failure strictly
   * between `lastSuccessfulRun` and an active retry is invisible to
   * `coverageClassifyingRun` here, and the per-stream Collection Report can
   * disagree with the (already-fixed) connection-health headline — showing
   * the old success's coverage/gaps instead of the real intervening
   * failure's. Defaults to `lastRun`, preserving prior behavior for callers
   * that have not been wired to the settled-run read.
   */
  readonly latestSettledRun?: ConnectorRunSummary | null;
  readonly connectionHealth: ConnectionHealthSnapshot;
  readonly latestStreamFacts?: ReadonlyMap<string, LatestStreamFactRecord> | null;
  readonly localDeviceBacked?: boolean;
  readonly manifestStreams: readonly ManifestStream[];
  /**
   * Typed summary-evidence authority for required complete claims. Omit only
   * in pure callers that have no evidence row; those retain the health-derived
   * compatibility default below.
   */
  readonly requiredCoverageEvidenceAuthoritative?: boolean;
  readonly pendingDetailGaps?: readonly PendingDetailGapSummary[];
  readonly distinctWaitingGaps?: readonly PendingDetailGapSummary[] | null;
  readonly pendingDetailGapsReadLimit?: number | null;
  readonly terminalDetailGapsByStream?: ReadonlyMap<string, number> | null;
  readonly unfillableAccountedByStream?: ReadonlyMap<string, boolean> | null;
  readonly terminalGapEvidence?: ReadonlyMap<string, TerminalGapStreamEvidence> | null;
  /** Exact open-gap totals per stream; when present they replace the bounded-read counts and no floor is flagged. */
  readonly openGapCounts?: ReadonlyMap<string, OpenGapStreamCounts> | null;
  readonly refreshPolicy: unknown;
  readonly schedule?: { readonly enabled: boolean } | null;
  /**
   * Fingerprint of the boundary this connection currently declares, read ONCE
   * per connection by the caller. Threaded straight through to
   * `buildCollectionReport`, which declassifies evidence measured under a
   * different boundary. Omitted where no scope applies, preserving behavior.
   */
  readonly declaredCollectionScope?: string | null;
}): CollectionReportEntry[] {
  // Select source authority before run precedence: local-device scheduler facts
  // are audit history, never coverage evidence.
  const classifyingRun = collectionReportClassifyingRun({
    lastRun: input.lastRun,
    lastSuccessfulRun: input.lastSuccessfulRun ?? null,
    latestSettledRun: input.latestSettledRun ?? null,
    localDeviceBacked: input.localDeviceBacked === true,
  });
  const report = buildCollectionReport({
    attentionOpen: input.connectionHealth.axes.attention !== "none",
    collectionFacts: classifyingRun?.collection_facts ?? null,
    collectionFactsAsOf: classifyingRun ? classifyingRun.last_at : null,
    collectionFactsRunId: classifyingRun?.run_id ?? null,
    freshness: input.connectionHealth.axes.freshness,
    latestStreamFacts: input.localDeviceBacked ? null : (input.latestStreamFacts ?? null),
    manifestStreams: input.manifestStreams,
    pendingDetailGaps: input.pendingDetailGaps ?? [],
    pendingDetailGapsReadLimit: input.pendingDetailGapsReadLimit ?? null,
    exactPendingGapCountByStream: input.openGapCounts
      ? new Map([...input.openGapCounts].filter(([, counts]) => counts.pending > 0).map(([stream, counts]) => [stream, counts.pending]))
      : null,
    pendingGapCountUnavailable: input.openGapCounts === null,
    refresh: buildRefreshEvidence(input.refreshPolicy),
    requiredCoverageEvidenceAuthoritative:
      input.requiredCoverageEvidenceAuthoritative ??
      input.connectionHealth.conditions?.find((condition) => condition.type === "ProjectionReliable")?.status !==
        "false",
    schedule: input.schedule ?? null,
    terminalDetailGapsByStream: input.terminalDetailGapsByStream ?? null,
    unfillableAccountedByStream: input.terminalGapEvidence
      ? new Map([...input.terminalGapEvidence].map(([stream, evidence]) => [stream, evidence.unfillableAccounted]))
      : input.unfillableAccountedByStream ?? null,
  });
  const pendingDetails = pendingGapDetailsByStream(input.pendingDetailGaps ?? []);
  const distinctWaitingDetails = input.distinctWaitingGaps
    ? pendingGapDetailsByStream(input.distinctWaitingGaps)
    : null;
  const distinctWaitingTotals = new Map((input.distinctWaitingGaps ?? []).map(row => [row.stream, row.display_waiting_count]));
  const pendingReadLimit = input.pendingDetailGapsReadLimit ?? null;
  const pendingReadHitLimit = pendingReadLimit !== null && pendingReadLimit > 0 && (input.pendingDetailGaps ?? []).length >= pendingReadLimit;
  return report.map(entry => {
    const evidence = input.terminalGapEvidence?.get(entry.stream);
    // One exact count when the count query ran; otherwise the bounded rows, flagged as a floor where they stopped.
    const exact = input.openGapCounts ? input.openGapCounts.get(entry.stream) ?? null : undefined;
    const countUnavailable = input.openGapCounts === null;
    const setAside = exact !== undefined ? exact?.setAside ?? 0 : countUnavailable ? 0 : evidence?.setAside ?? 0;
    const withRetry =
      entry.coverage_condition === "terminal_gap" && evidence?.retryExhausted
        ? { ...entry, detail_gap_retry: "exhausted" as const }
        : entry;
    const pending = pendingDetails.get(entry.stream);
    const waiting = distinctWaitingDetails ? distinctWaitingDetails.get(entry.stream)?.waiting : pending?.waiting;
    const waitingComplete = distinctWaitingDetails !== null && waiting !== undefined &&
      distinctWaitingTotals.get(entry.stream) === waiting.length && exact?.pending === waiting.length && withRetry.pending_detail_gaps === waiting.length &&
      !withRetry.pending_detail_gaps_is_floor;
    const terminalPermanent = evidence?.permanentItems ?? 0;
    const pendingPermanent = pending?.permanent.length ?? 0;
    const permanent = exact !== undefined ? exact?.permanentItems ?? 0 : terminalPermanent + pendingPermanent;
    const permanentReasons = exact !== undefined
      ? exact?.permanentReasons ?? []
      : mergeReasonBuckets(evidence?.permanentReasons ?? [], permanentReasonBuckets(pending?.permanent ?? []));
    const permanentIsFloor = exact === undefined && (countUnavailable || (terminalPermanent > 0 && evidence?.capped === true) || (pendingPermanent > 0 && pendingReadHitLimit));
    return {
      ...withRetry,
      ...(setAside > 0 ? { set_aside_items: setAside } : {}),
      ...(permanent > 0 ? { permanent_items: permanent, permanent_reasons: permanentReasons } : {}),
      ...(permanent > 0 && permanentIsFloor ? { permanent_items_is_floor: true } : {}),
      ...(waiting && waiting.length > 0 ? { waiting_items: waiting } : {}),
      ...(waitingComplete ? { waiting_items_complete: true as const } : {}),
    };
  });
}

/**
 * Normalize a label for containment testing: lowercase, non-alphanumerics
 * collapsed to single spaces. Mirrors the console's `normalizeLabelForContainment`
 * so both sides agree on when a connector name is already present in a label.
 */
function normalizeLabelForContainment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Append `qualifier` to `label` unless the label already says it.
 *
 * Containment is normalized (case- and punctuation-insensitive) so a label the
 * owner already qualified by hand is never doubled — "workstation Codex" stays
 * "workstation Codex", not "workstation Codex Codex".
 */
function qualifyLabel(label: string, qualifier: string, join: string): string {
  const trimmedQualifier = qualifier.trim();
  if (!trimmedQualifier) {
    return label;
  }
  const normalizedQualifier = normalizeLabelForContainment(trimmedQualifier);
  if (!normalizedQualifier || normalizeLabelForContainment(label).includes(normalizedQualifier)) {
    return label;
  }
  return `${label}${join}${trimmedQualifier}`;
}

/**
 * The owner-facing display name for one configured connection.
 *
 * B8 (owner ledger 2026-08-22). ONE RULE, stated once: **a source's label must
 * identify WHICH source it is.** Two owner complaints are the same defect:
 *
 *   1. A local-device source's stored `display_name` is whatever the owner typed
 *      into the enrollment form's free-text field, passed through verbatim as
 *      `--device-label`. Nothing ever composed the connector name into it, so
 *      the owner typed "workstation Codex" by hand but only "workstation" for
 *      Signal — a bare hostname saying nothing about WHAT it collects.
 *      (Owner: "it should have been called 'signal' then".)
 *
 *   2. Two Amazon connections both rendered as literally "Amazon", so the owner
 *      could not tell which account survived a tombstoning.
 *      (Owner: "I only see one Amazon source... I don't know which one remains,
 *      and I don't know where the other one went.")
 *
 * Both are answered by the same composition, applied in identity order —
 * the label carries the connector, then whatever distinguishes this connection
 * from its siblings of the same connector:
 *
 *   - device-backed  →  "<device> <Connector>"        e.g. "workstation Signal"
 *   - account-backed →  "<Connector> - <account>"     e.g. "H-E-B - a@b.com"
 *
 * The account identifier is the manifest-declared, NON-SECRET identity field
 * (`verified_identity` on `source_binding`, read via the provider-neutral
 * `staticSecretVerifiedIdentityFromBinding`). The `identity: true` +
 * `secret: false` pair is the manifest's own declaration that a field is a safe
 * account label rather than a credential — so a connector that marks its
 * username `secret: true` (H-E-B does) can never leak it through this path.
 * Provider-neutral: no connector is named here.
 *
 * HONESTY / SCOPE: when a connection exposes no declared account identity this
 * does NOT invent one, and it does NOT decorate the label with an opaque id by
 * default. Most connectors (including Amazon) declare no identity field today,
 * so the honest fix for two identically-named Amazon rows is upstream — the
 * connector must declare an identity field, or the owner renames the
 * connection. Inventing a distinguishing suffix here would manufacture the
 * appearance of identity the system does not actually have. See the report for
 * what this does and does not close.
 *
 * Derived at RENDER time, never stored, because:
 *   1. The owner's typed label is their data. Rewriting
 *      `connector_instances.display_name` would silently restate an
 *      owner-authored name and make the owner's own rename
 *      (`owner-connections.ts` `setDisplayName`) indistinguishable from a
 *      machine edit.
 *   2. It fixes EXISTING rows and future enrollments in one step — no
 *      migration, nothing to reverse.
 *   3. Every input is already on the projected row; no join, no extra read.
 *
 * PII: an account identifier in a display name is the existing shipped pattern
 * (H-E-B). It stays confined to this owner-facing label — never logs, never
 * diagnostics.
 */
function projectedConnectionDisplayName(input: {
  readonly connectorDisplayName: string;
  readonly sourceBinding: unknown;
  readonly sourceKind: string | null | undefined;
  readonly storedDisplayName: string | null | undefined;
}): string {
  const stored = typeof input.storedDisplayName === "string" ? input.storedDisplayName.trim() : "";
  const connectorName = input.connectorDisplayName.trim();

  // Device-backed: the stored label is a DEVICE name, so the connector is the
  // qualifier that says what this source collects.
  if (input.sourceKind === "local_device" || input.sourceKind === "browser_collector") {
    return stored ? qualifyLabel(stored, connectorName, " ") : connectorName;
  }

  // Account-backed and everything else is connector-first: the base is the
  // owner's label when they set one, qualified by the declared account identity
  // when the manifest exposes a non-secret one.
  const base = stored || connectorName;
  const accountIdentity = staticSecretVerifiedIdentityFromBinding(input.sourceBinding);
  return accountIdentity ? qualifyLabel(base, accountIdentity, " - ") : base;
}

/**
 * Whether a pending detail gap is a **local-collector runner condition** rather
 * than a real stream gap.
 *
 * B9 (owner ledger 2026-08-22): the detail-gap store is keyed by stream, but a
 * local-collector gap is not stream-scoped — `connector_child_failure` means the
 * collector's child process died, and `policy_budget` means it hit a scan
 * budget. Neither has a stream. To fit the stream-shaped primary key,
 * `parseGapBodyBase` (`routes/ref-device-exporters.ts`) mints a synthetic name
 * like `local-collector/connector_child_failure` and stores it in the `stream`
 * column. Unfiltered, that pseudo-stream flowed into the collection report's
 * in-scope universe and the console rendered a PROCESS FAILURE as one of the
 * owner's DATA STREAMS.
 *
 * The gap already carries the structured discriminator the route wrote next to
 * the synthetic name: `detail_locator.kind === "local_collector_gap"`. We key on
 * that (not on the stream-name prefix) because it is the authored field and is
 * immune to separator drift between emitters.
 *
 * This ONLY removes the failure from the per-stream data list. The failure still
 * reaches the owner through the channel that already carries it: the
 * `local_collector_gaps` diagnostics block, which aggregates the pending count
 * and the `reasons` array and renders with a warning tone
 * (`routes/ref-device-exporters.ts` → `connection-diagnostics.tsx`).
 */
function isLocalCollectorRunnerGap(gap: PendingDetailGapSummary): boolean {
  const locator = gap.detail_locator;
  if (
    locator &&
    typeof locator === "object" &&
    !Array.isArray(locator) &&
    (locator as { kind?: unknown }).kind === "local_collector_gap"
  ) {
    return true;
  }
  // Fallback for rows written before the locator was populated, and as a guard
  // against separator drift (`local-collector/` vs `local_collector/`).
  const stream = typeof gap.stream === "string" ? gap.stream : "";
  return stream.startsWith("local-collector/") || stream.startsWith("local_collector/");
}

/**
 * Per-stream pending gap counts. `permanent` selects the explicit-false
 * (`retryable: false`) rows; the default counts only recoverable pending gaps so a
 * permanent loss never reads as retryable work.
 */
function pendingDetailGapCountsByStream(
  gaps: readonly PendingDetailGapSummary[],
  permanent = false
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const gap of gaps) {
    if (!gap || typeof gap !== "object" || Array.isArray(gap) || gap.status !== "pending") {
      continue;
    }
    if ((gap.retryable === false) !== permanent) {
      continue;
    }
    // B9: a collector-runner condition is not a data stream. Excluded here so it
    // never enters the collection report's in-scope stream universe; it stays
    // visible to the owner via the local_collector_gaps diagnostics block.
    if (isLocalCollectorRunnerGap(gap)) {
      continue;
    }
    const stream = typeof gap.stream === "string" ? gap.stream : "";
    if (!stream) {
      continue;
    }
    counts.set(stream, (counts.get(stream) ?? 0) + 1);
  }
  return counts;
}

/** Project only a complete, current, authenticated v2 terminal inventory. */
function terminalCoverageByStream(
  run: Pick<ConnectorRunSummary, "local_terminal_coverage"> | null,
  manifest: ConnectorManifest,
  declaredScope: string | null,
  bindingGeneration: number | null,
  expectedArtifactDigest: string | null,
  expectedManifestFingerprint: string | null
): {
  readonly conditions: ReadonlyMap<string, CoverageAxis>;
  readonly bindingReason: "artifact_digest_mismatch" | "artifact_digest_unknown" | null;
  /**
   * Streams whose every store is the connector's own `collected` claim, held
   * only as a report. Their condition is `unknown`: the runtime holds no
   * evidence of coverage, so nothing here may read as `complete`.
   */
  readonly reported: ReadonlySet<string>;
} | null {
  const terminal = run?.local_terminal_coverage;
  if (
    !terminal ||
    terminal.coverageEligibilityReason !== null ||
    !terminal.eligibleLocalRun ||
    declaredScope === null ||
    terminal.collectionScope !== declaredScope ||
    !Array.isArray(terminal.streams)
  ) {
    return null;
  }
  const normalized = normalizeTerminalCoverageFacts(terminal.streams, manifest, declaredScope, {
    allowSubset: true,
    bindingGeneration,
    expectedArtifactDigest,
    expectedManifestFingerprint,
    validateBindingGeneration: true,
    validateServerArtifactDigest: true,
  });
  if (!normalized) {
    return null;
  }
  const bindingReason = normalized.find((fact) => typeof fact.artifact_binding_reason === "string")
    ?.artifact_binding_reason as "artifact_digest_mismatch" | "artifact_digest_unknown" | undefined;
  const conditions = new Map<string, CoverageAxis>();
  const reported = new Set<string>();
  for (const fact of normalized) {
    if (typeof fact.stream !== "string" || !Array.isArray(fact.stores)) {
      return null;
    }
    // A whole-corpus run (`unscoped`) has no boundary to miss, so a stream
    // without a positive scope assertion is not evidence there. A bounded run
    // may lose the assertion for one stream: its store statuses stay visible,
    // but a reported-collected status from it proves nothing, not even as the
    // connector's report.
    if (fact.scoped !== true && declaredScope === "unscoped") {
      return null;
    }
    const statuses = (fact.coverage_statuses as string[]).map((status) =>
      fact.scoped !== true && status === "reported_collected" ? "unknown" : status
    );
    conditions.set(fact.stream, terminalCoverageCondition(statuses, bindingReason));
    if (!bindingReason && statuses.length > 0 && statuses.every((status) => status === "reported_collected")) {
      reported.add(fact.stream);
    }
  }
  return { bindingReason: bindingReason ?? null, conditions, reported };
}

function terminalCoverageCondition(
  statuses: readonly string[],
  bindingReason: "artifact_digest_mismatch" | "artifact_digest_unknown" | undefined
): CoverageAxis {
  if (bindingReason || statuses.includes("unknown")) {
    return "unknown";
  }
  // The connector's own claim is a report, not evidence: only worse statuses
  // outrank it, and by itself it never reaches `complete`.
  if (statuses.every((status) => status === "reported_collected") && statuses.length > 0) {
    return "unknown";
  }
  if (statuses.includes("failed") || statuses.includes("unaccounted")) {
    return "gaps";
  }
  if (statuses.includes("partial")) {
    return "partial";
  }
  if (statuses.includes("unavailable")) {
    return "unavailable";
  }
  // Every status the normalizer can emit is handled above. Anything else is not
  // evidence the runtime holds, so it never defaults to `complete`.
  return "unknown";
}

/**
 * A connection's health as the owner projections embed it. It carries the
 * coverage as-of itself, so a health object read on its own still names what
 * its coverage axis is a fact about.
 */
export type ConnectorConnectionHealth = ConnectionHealthSnapshot & {
  readonly coverage_as_of: LocalCoverageAsOf | null;
};

/**
 * What a shown local coverage proof is a fact about. A proof is shown only while
 * the connection's revision fence admits it, so the run, its release digest, and
 * the revision and time it was committed at travel with the coverage they qualify.
 */
export interface LocalCoverageAsOf {
  readonly artifact_digest: string;
  readonly collection_revision: number;
  readonly committed_at: string | null;
  readonly evidence: "terminal_run";
  readonly run_id: string;
  /** The sequence the server issued to the run at its start. */
  readonly run_sequence: number;
}

/**
 * Whether the boundary read with the proof and its fence (one statement) is
 * the boundary the rest of this projection was built from: the declared scope
 * of the coverage read, the manifest generation of the summary evidence, and
 * the manifest itself. A difference means a scope or manifest change landed
 * between those reads. The projection then composes no positive from the two
 * moments; the coverage is unknown.
 */
function proofBoundaryIsCoherent(
  fence: LocalCoverageRevisionFence | null | undefined,
  declaredCollectionScope: string | null | undefined,
  manifestGeneration: number | null,
  manifest: ConnectorManifest
): boolean {
  const boundary = fence?.boundary;
  if (!boundary?.manifestJson || boundary.manifestGeneration === null) {
    return false;
  }
  let proofManifest: unknown;
  try {
    proofManifest = JSON.parse(boundary.manifestJson) as unknown;
  } catch {
    return false;
  }
  return (
    boundary.declaredCollectionScope === declaredCollectionScope &&
    boundary.manifestGeneration === manifestGeneration &&
    JSON.stringify(proofManifest) === JSON.stringify(manifest)
  );
}

/**
 * The terminal run the revision fence names, shaped for
 * {@link terminalCoverageByStream}. The fence reads the run by id, so a
 * skewed `completed_at` cannot hide a newer proof behind an older one.
 */
function localProofRun(
  fence: LocalCoverageRevisionFence | null | undefined,
  connectorInstanceId: string
): {
  readonly artifactDigest: string | null;
  readonly collectionRevision: number | null;
  readonly run: Pick<ConnectorRunSummary, "last_at" | "local_terminal_coverage">;
  readonly runId: string;
  readonly runSequence: number | null;
  readonly storageEpoch: number | null;
} | null {
  const proofRun = fence?.proofRun;
  // A terminal run record always has a completion time; one without it is not a proof.
  if (!proofRun?.completedAt) {
    return null;
  }
  const terminal = readLocalTerminalCoverage(proofRun.facts, {
    connectorInstanceId,
    runId: proofRun.runId,
    status: proofRun.status,
  });
  if (!terminal) {
    return null;
  }
  const digests = new Set(
    (Array.isArray(terminal.streams) ? terminal.streams : []).map((fact) => {
      const digest = (fact as { artifact_digest?: unknown } | null)?.artifact_digest;
      return typeof digest === "string" ? digest : null;
    })
  );
  const [digest] = digests;
  return {
    artifactDigest: digests.size === 1 && typeof digest === "string" ? digest : null,
    collectionRevision: readCollectionRevision(proofRun.facts?.collection_revision),
    run: { last_at: proofRun.completedAt, local_terminal_coverage: terminal },
    runId: proofRun.runId,
    runSequence: readCollectionRevision(proofRun.facts?.run_sequence),
    storageEpoch: readCollectionRevision(proofRun.facts?.storage_epoch),
  };
}

/**
 * Keep a local terminal proof only while it is the run-order marker: the
 * newest observation of the highest observed run sequence, in the current
 * storage epoch.
 *
 * Run order decides eligibility. The server issues each run a sequence at its
 * start, and every observation that takes a commit revision (state commits,
 * terminal runs, admitted and refused batches, delivered failure reports) also
 * moves the marker when its run sequence is at least the highest observed one.
 * A proof is current only when the marker is its terminal record: the same
 * run, sequence and commit revision, in the connection's current storage
 * epoch. An older run's proof that arrives after a newer run's terminal record
 * stays history. The commit revision orders observations and dates the as-of.
 * No wall clock is compared. The proof must also name its release digest.
 *
 * Only a v2 terminal run record is a positive proof. A legacy
 * `coverage_diagnostics` state row names no run and no release, so it never
 * shows positive coverage: the projection is unknown.
 *
 * Fails closed: a missing fence, an unreadable or NULL revision, sequence or
 * epoch, a run without an issued sequence, any mismatch, a proof without a
 * single release digest, or a newest settled device run that is not the proof
 * and carries no revision, whose order is ambiguous, leaves the connection
 * without current coverage.
 */
function fenceTerminalCoverageProof(
  coverage: ReturnType<typeof terminalCoverageByStream>,
  proof: ReturnType<typeof localProofRun>,
  fence: LocalCoverageRevisionFence | null | undefined,
  latestSettledRun: Pick<ConnectorRunSummary, "collection_revision" | "run_id" | "scheduler_managed"> | null
): { asOf: LocalCoverageAsOf | null; coverage: ReturnType<typeof terminalCoverageByStream> } {
  const runOrder = fence?.runOrder ?? null;
  // A settled device run record with no revision cannot be ordered against a
  // terminal proof (a pre-revision row, or a writer that assigns none). If it
  // is the newest settled run and not the proof itself, the order is
  // ambiguous. A scheduler-managed run is not a device collection attempt.
  const unorderedLaterRun =
    proof !== null &&
    latestSettledRun !== null &&
    latestSettledRun.scheduler_managed !== true &&
    latestSettledRun.run_id !== proof.runId &&
    (latestSettledRun.collection_revision === null || latestSettledRun.collection_revision === undefined);
  if (
    coverage === null ||
    proof === null ||
    proof.artifactDigest === null ||
    runOrder === null ||
    proof.collectionRevision === null ||
    unorderedLaterRun ||
    runOrder.event !== "terminal_run" ||
    runOrder.runId !== proof.runId ||
    runOrder.revision !== proof.collectionRevision ||
    proof.runSequence === null ||
    proof.runSequence !== runOrder.sequence ||
    proof.storageEpoch === null ||
    proof.storageEpoch !== fence?.storageEpoch
  ) {
    // A proof the fence does not admit shows no per-stream coverage. The
    // release-binding reason stays, so the owner still sees why it is unknown.
    return {
      asOf: null,
      coverage:
        coverage === null
          ? null
          : { bindingReason: coverage.bindingReason, conditions: new Map(), reported: new Set<string>() },
    };
  }
  // The as-of dates every per-stream condition the proof supports: it is
  // present whenever at least one stream condition is not unknown, so a shown
  // Complete chip always names its run. A subset proof is dated for the streams
  // it covers; the connection axis still needs every required stream complete.
  // An unbound release or a proof that supports no stream names no run.
  const supportsAStream =
    coverage.reported.size > 0 || [...coverage.conditions.values()].some((condition) => condition !== "unknown");
  return {
    asOf:
      coverage.bindingReason === null && supportsAStream
        ? {
            artifact_digest: proof.artifactDigest,
            collection_revision: proof.collectionRevision,
            committed_at: proof.run.last_at ?? null,
            evidence: "terminal_run",
            run_id: proof.runId,
            run_sequence: proof.runSequence,
          }
        : null,
    coverage,
  };
}

function stateStreamParent(stream: ManifestStream | undefined): string | null {
  if (!stream || typeof stream !== "object") {
    return null;
  }
  const parent = stream.state_stream;
  return typeof parent === "string" && parent ? parent : null;
}

/**
 * Pull device-side source-instance heartbeat evidence for `connectorId`
 * from the device-exporter store and project the rollup outbox axis.
 *
 * Returns `unknown` (with `unreliable: false`) when the connector has
 * no enrolled device — that is honest absence of evidence, not a
 * projection failure. Returns `unreliable: true` only when the store
 * read itself fails or named evidence is untrustworthy.
 */
export async function getConnectorOutboxAxis(
  connectorId: string,
  options: { readonly connectorInstanceId?: string | null } = {}
): Promise<{
  axis: OutboxAxis;
  cause: OutboxStalledCause | null;
  heartbeats: readonly HeartbeatRow[];
  unreliable: boolean;
}> {
  const store = getDefaultDeviceExporterStore();
  if (typeof store.listSourceInstanceHeartbeatsByConnector !== "function") {
    return { axis: "unknown", cause: null, heartbeats: [], unreliable: false };
  }
  const connectorInstanceId = options.connectorInstanceId ?? null;
  try {
    // Scope to a single `connector_instance_id` when the caller knows it.
    // Two enrolled devices that share a `connector_id` (e.g. two Claude
    // Code laptops) project independent rows; without this scope a stalled
    // heartbeat on device A would degrade device B's connection-health pill.
    const rows = (await store.listSourceInstanceHeartbeatsByConnector(
      connectorId,
      connectorInstanceId === null ? undefined : { connectorInstanceId }
    )) as readonly HeartbeatRow[];
    const result = projectConnectorOutboxAxisFromHeartbeats(rows, { nowIso: new Date().toISOString() });
    return { axis: result.axis, cause: result.cause, heartbeats: rows, unreliable: result.unreliable };
  } catch {
    return { axis: "unknown", cause: null, heartbeats: [], unreliable: true };
  }
}

/**
 * Gather every durable connection-grain fact for one identity page.  This is
 * intentionally a single page-only adapter rather than an optional branch in
 * the singleton readers: its small interface makes it impossible for the
 * bounded route to accidentally enumerate an owner or borrow a sibling's
 * connector-id facts.
 */
async function loadPageProductEvidence(scope: PersonScope, connectorInstanceIds: readonly string[], ownerGaps: OwnerGapReader | undefined): Promise<{
  readonly product: PageProductEvidence;
  readonly retainedSizeSnapshot: RetainedSizeProjectionSnapshot;
}> {
  const ids = [...new Set(connectorInstanceIds.filter((id) => id.length > 0))];
  const detailStore = getDefaultConnectorDetailGapStore() as ConnectorDetailGapStoreLike;
  const nowIso = new Date().toISOString();
  const [
    connections,
    streams,
    pending,
    recovered,
    terminal,
    terminalByStream,
    openGapRows,
    attention,
    acquisition,
    credentials,
    heartbeats,
    terminalGapEvidence,
    coverageHorizons,
    revisionFences,
  ] = await Promise.all([
    listRetainedSizeConnectionsByInstanceIds(scope, ids),
    listRetainedSizeStreamsByInstanceIds(scope, ids),
    Promise.resolve(
      detailStore.listPendingGapsByConnectorInstanceIds?.(ids, { limit: DETAIL_GAP_PROJECTION_LIMIT, now: nowIso })
    ).catch(() => null),
    Promise.resolve(
      detailStore.countGapsByStatusForConnectorInstanceIds?.(ids, {
        reasons: [...SOURCE_PRESSURE_GAP_REASONS],
        status: "recovered",
      })
    ).catch(() => null),
    Promise.resolve(detailStore.countGapsByStatusForConnectorInstanceIds?.(ids, { status: "terminal" })).catch(
      () => null
    ),
    Promise.resolve(detailStore.countGapsByStatusByStreamForConnectorInstanceIds?.(ids, { status: "terminal" })).catch(
      () => null
    ),
    ownerGaps ? ownerGaps.page(ids) : null,
    getDefaultConnectorAttentionStore()
      .listOpenAttentionByConnectorInstanceIds(ids, { limit: 50, now: nowIso })
      .catch(() => null),
    Promise.resolve(getAcquisitionBatchStore().listByConnectionIds(ids, { limit: 5 })).catch(() => null),
    getConnectorCredentialStore()
      .getMetadataByInstanceIds(ids)
      .catch(() => null),
    listSourceInstanceHeartbeatsByConnectionIds(ids).catch(() => null),
    getTerminalGapEvidenceForInstanceIds(detailStore, ids),
    getDefaultConnectorCoverageHorizonStore()
      .getCurrentCoverageHorizonsByInstanceIds(ids)
      .catch(() => null),
    readLocalCoverageRevisionFences(ids).catch(() => null),
  ]);
  const connectionsByInstanceId = new Map<string, RetainedSizeConnectionProjectionRow>();
  for (const [id, row] of connections) {
    connectionsByInstanceId.set(id, row as RetainedSizeConnectionProjectionRow);
  }
  const streamsByInstanceId = new Map<string, readonly RecordProjectionRow[]>();
  for (const [id, rows] of streams) {
    streamsByInstanceId.set(id, rows as unknown as readonly RecordProjectionRow[]);
  }
  const detailGapsByInstanceId =
    pending && recovered && terminal && terminalByStream
      ? new Map(
          ids.map((id) => [
            id,
            {
              gaps: pending.get(id) ?? [],
              // The page batch has no latest-gap read, so list rows show no gap reason.
              latestGapReasons: [],
              readLimit: DETAIL_GAP_PROJECTION_LIMIT,
              recovered: recovered.get(id) ?? 0,
              terminal: terminal.get(id) ?? 0,
              terminalByStream: terminalByStream.get(id) ?? new Map(),
              openGapCounts: openGapRows ? openGapCountsByStream(openGapRows.get(id) ?? []) : null,
              // The per-stream unfillable verdict needs the terminal-gap ROWS,
              // not the counts the line above reads, so this path takes its own
              // batched row read (`listTerminalGapsByConnectorInstanceIds`) and
              // runs the SAME `isStreamFullyUnfillableAccounted` classifier the
              // single-connection detail path runs. It used to hardcode `null`,
              // which silently degraded every stream to
              // `coverage_unfillable_accounted: false` on `/sources` while the
              // detail page reported the identical rows as `true`.
              //
              // `null` survives as the honest unmeasured signal in exactly two
              // cases, both decided upstream in
              // `getTerminalGapEvidenceForInstanceIds`: the whole read
              // was unavailable (store lacks the method, or it threw), or THIS
              // instance's read was truncated by the store's per-instance cap.
              // A truncated read is a partial row set and partial proof is not
              // proof, so it must never yield a verdict. Never derived from
              // counts.
              terminalGapEvidence: terminalGapEvidence?.get(id) ?? null,
              unreliable: false,
            } satisfies DetailGapProjection,
          ])
        )
      : null;
  const outboxByInstanceId = heartbeats
    ? new Map(
        ids.map((id) => {
          const rows = heartbeats.get(id) ?? [];
          const projected = projectConnectorOutboxAxisFromHeartbeats(rows as readonly HeartbeatRow[], { nowIso });
          return [id, { ...projected, heartbeats: rows as readonly HeartbeatRow[] }] as const;
        })
      )
    : null;
  return {
    product: {
      acquisitionByInstanceId: acquisition as ReadonlyMap<string, readonly AcquisitionBatchRow[]> | null,
      attentionByInstanceId: attention,
      coverageHorizonsByInstanceId: coverageHorizons,
      credentialMetadataByInstanceId: credentials as ReadonlyMap<string, CredentialStoreMetadata> | null,
      detailGapsByInstanceId,
      outboxByInstanceId,
      localRevisionFenceByInstanceId: revisionFences,
    },
    retainedSizeSnapshot: {
      connectionsByInstanceId,
      streamsByConnectorId: new Map(),
      streamsByInstanceId,
    },
  };
}

function combineUnreliableSources(
  detailGapsUnreliable: boolean,
  outboxUnreliable: boolean,
  attentionUnreliable = false,
  remoteSurfaceUnreliable = false,
  // biome-ignore lint/suspicious/noShadow: The local name follows the external payload vocabulary at this boundary.
  evidenceUnreliableSources: readonly string[] = []
): readonly string[] {
  const sources: string[] = [];
  if (detailGapsUnreliable) {
    sources.push("detail_gaps");
  }
  if (outboxUnreliable) {
    sources.push("outbox");
  }
  if (attentionUnreliable) {
    sources.push("attention_store");
  }
  if (remoteSurfaceUnreliable) {
    sources.push("remote_surface_store");
  }
  sources.push(...evidenceUnreliableSources);
  return sources;
}

/**
 * Feed the connector-summary evidence row's orthogonal component states
 * into the existing highest-precedence `ProjectionReliable` fail-closed
 * condition (see `runtime/connection-health.ts`
 * `projectionReliableCondition`/`classifyUnreliableProjection`): any
 * non-current `record_snapshot`/`terminal_facts`/`manifest_declaration`, or
 * a current-manifest stream marked `unexpected`, forces the connection
 * unknown regardless of otherwise-healthy run/coverage evidence. `null`
 * evidence (barrier could not produce a row) is itself unreliable — never
 * treated as "nothing to report."
 * Spec: openspec/changes/reconcile-active-summary-evidence/design.md
 *       "Health boundary"
 */
function evidenceUnreliableSources(
  evidence: ConnectorSummaryEvidenceRow | null,
  evidenceReadFailed = false
): readonly string[] {
  if (evidenceReadFailed) {
    return ["summary_evidence_read_failed"];
  }
  if (!evidence) {
    // A total read failure is distinct from a genuine "no evidence row
    // exists yet" (design.md task 5.4): both read `evidence === null` here,
    // but only the former means the read itself could not be trusted.
    return ["summary_missing"];
  }
  const sources: string[] = [];
  if (evidence.record_snapshot.state !== "current") {
    sources.push(evidence.record_snapshot.reason_code || "record_checkpoint_lag");
  }
  if (evidence.terminal_facts.state !== "current") {
    sources.push(evidence.terminal_facts.reason_code || "terminal_fold_failed");
  }
  if (evidence.manifest_declaration.state !== "current") {
    sources.push(evidence.manifest_declaration.reason_code || "manifest_unavailable");
  }
  const hasUnexpectedDeclaredStream =
    evidence.manifest_declaration.state === "current" &&
    evidence.stream_records.some((entry) => entry.declaration_state === "unexpected");
  if (hasUnexpectedDeclaredStream) {
    sources.push("manifest_declaration_unexpected_stream");
  }
  // Defensive backstop (design.md "fail closed"): even if some future code
  // path fails to degrade a component state correctly, the row's own
  // generic honesty envelope (`dirty`/`state`) is a second, independent
  // signal that this pass's evidence cannot be trusted as fully current.
  // Only fires when none of the three component checks above already
  // pushed a reason — a component check firing already forces the
  // connection unknown, so a redundant generic reason would be a
  // duplicate, not a correction.
  const NON_FRESH_STATES = new Set(["stale", "failed", "unknown", "rebuilding"]);
  if (sources.length === 0 && (evidence.dirty === true || NON_FRESH_STATES.has(evidence.state))) {
    sources.push("summary_evidence_dirty_backstop");
  }
  return sources;
}

/**
 * A local-device (push-mode) connection's outbox is a SEPARATE evidence
 * source from `ConnectorSummaryEvidenceRow` (a materialized record/manifest
 * snapshot with no notion of live transport state) — so a stalled outbox
 * with open dead-letter/backlog work can sit underneath an otherwise-clean
 * evidence row and let a stream's `collection_report` keep reading `complete`
 * from proof gathered before the stall began.
 *
 * `openspec/changes/define-stream-coverage-freshness-evidence/design.md:344-345`
 * is explicit that the durable-proof promotion is admitted "only while the
 * device is fresh, healthy, idle/drained, and its read is reliable: no
 * unhealthy/stale heartbeat, open outbox work, ...". This function is the
 * evidence gate `deriveCollectionReportEntryCoverage` withholds a required
 * `complete` claim behind (`ref-control.ts:4166-4172`); an `axis === "stalled"`
 * outbox on a `localDeviceBacked` connection is exactly the "open outbox
 * work" the design doc names, so it withholds authority the same way a dirty
 * or non-current evidence row already does. Scoped to `localDeviceBacked`
 * only: scheduler-managed connections have no local push-mode outbox, so
 * their axis is always `"unknown"`/`"idle"` and this check is a no-op for
 * them — no connector ID is read anywhere here.
 */
export function requiredCoverageEvidenceIsAuthoritative(
  evidence: ConnectorSummaryEvidenceRow | null,
  outbox: { readonly axis: OutboxAxis; readonly localDeviceBacked: boolean }
): boolean {
  return (
    evidence !== null &&
    evidence.dirty === false &&
    evidence.state === "fresh" &&
    evidence.record_snapshot.state === "current" &&
    evidence.terminal_facts.state === "current" &&
    evidence.manifest_declaration.state === "current" &&
    !(outbox.localDeviceBacked && outbox.axis === "stalled")
  );
}

/**
 * Map durable pending-gap summaries onto the cooldown governor's
 * `PendingPressureGap` shape so the runtime source-pressure backlog derivation
 * can reason-scope and roll them up. Reads only the non-secret count/reason/
 * timestamp fields the rollup needs; never the locator, payload, or source
 * identity. Reason-filtering and the floor/null honesty rules live in
 * `deriveSourcePressureBacklog`, not here.
 */
/**
 * Lifecycles the connection-health projection treats as "open" for a
 * structured attention record. `attention.isHealthRelevant` enforces
 * additional axes-based filtering on top of this.
 */
const OPEN_LIFECYCLES = new Set(["acknowledged", "in_progress", "open"]);

/**
 * Pick the single most-urgent health-relevant structured attention record
 * for a connection, and project it onto the
 * `ConnectionAttentionEvidence` shape the runtime expects. Falls back to
 * the schedule's `human_attention_needed` flag when no structured record
 * is present, so the projection stays compatible with controllers that
 * have not yet adopted the durable attention store.
 *
 * The fallback emits a `ConnectionAttentionEvidence` with `id: null` and
 * `ownerAction: null`, which causes
 * `connection-health::projectNextAction` to mark the CTA's `source` as
 * `schedule_fallback` — the dashboard renders a caveated "owner action
 * needed" without inventing precision the evidence cannot support.
 *
 * Returns `null` when there is no open attention and no schedule flag,
 * so the projection falls through to the next precedence rung.
 */
function selectAttentionEvidence(input: {
  readonly attentionRecords: readonly AttentionRecord[];
  readonly humanAttentionNeeded: boolean;
  readonly lastErrorCode: string | null;
  readonly nowIso: string;
}): ConnectionAttentionEvidence | null {
  const candidates = input.attentionRecords.filter(
    (record) => OPEN_LIFECYCLES.has(record.lifecycle) && isHealthRelevant(record, input.nowIso)
  );
  const [first, ...restCandidates] = candidates;
  if (first) {
    const picked = pickMostUrgentAttention([first, ...restCandidates]);
    return {
      actionTarget: picked.action_target,
      expiresAt: picked.expires_at,
      id: picked.id,
      lifecycle: picked.lifecycle as ConnectionAttentionEvidence["lifecycle"],
      notificationState: pickedNotificationState(picked),
      ownerAction: ownerActionForEvidence(picked.owner_action),
      reasonCode: picked.reason_code,
      responseContract: picked.response_contract,
      runId: picked.run_id,
      sensitivity: picked.sensitivity,
    };
  }
  if (input.humanAttentionNeeded) {
    return {
      actionTarget: null,
      expiresAt: null,
      id: null,
      lifecycle: "open",
      notificationState: null,
      ownerAction: null,
      reasonCode: input.lastErrorCode ?? "needs_human_attention",
      responseContract: null,
      runId: null,
    };
  }
  return null;
}

/**
 * Pick the most-urgent record from a non-empty list of health-relevant
 * candidates. Urgency ordering:
 *
 *   1. `response_required` beats observability-only.
 *   2. Blocked posture beats running.
 *   3. Sooner expiry beats later/no expiry.
 *   4. Earliest `created_at` as a stable tiebreak (don't flip CTAs on
 *      every refresh when two records are equally urgent).
 */
function ownerActionForEvidence(action: OwnerAction): ConnectionAttentionEvidence["ownerAction"] {
  if (action === "none") {
    return null;
  }
  return action;
}

/**
 * Read the durable notification axis off the persisted attention record.
 * Older rows persisted before the `notification_state` field landed
 * default to `"pending"` so the projection stays honest without
 * fabricating delivery evidence. Returns a non-null, non-undefined
 * value so the projection contract stays exact.
 */
function pickedNotificationState(
  record: AttentionRecord
): "acknowledged" | "failed" | "pending" | "sent" | "suppressed" {
  const raw = (record as { notification_state?: unknown }).notification_state;
  if (raw === "acknowledged" || raw === "failed" || raw === "pending" || raw === "sent" || raw === "suppressed") {
    return raw;
  }
  return "pending";
}

/**
 * Roll the browser-surface lease store's per-connector evidence into a
 * single {@link ConnectionRemoteSurfaceEvidence} the connection-health
 * projection consumes.
 *
 * Live evidence sources:
 *
 *   - `browser_surfaces` rows — durable surface instances and their
 *     `health` (`ready | starting | stopping | unhealthy`). An
 *     `unhealthy` surface is the canonical live failure signal: when
 *     the allocator marks a surface unhealthy, the runtime turns any
 *     in-flight lease terminal and stops dispatching new runs at it
 *     until it heals or is replaced.
 *   - `listNonTerminalLeases()` — leases currently queued, starting,
 *     or held against a surface. Terminal failure rows
 *     (`surface_failed`) are not returned here; their effect is
 *     reflected in the surface row's `health` instead.
 *
 * Urgency rollup (one axis per connection, most-urgent first):
 *
 *   1. any unhealthy surface or any non-terminal lease whose backing
 *      surface is unhealthy -> `failed` (design.md: capacity failure
 *      degrades the connection);
 *   2. an active `leased` lease against a ready surface -> `leased`;
 *   3. a `waiting_for_browser_surface` / `starting_surface` lease ->
 *      `waiting`;
 *   4. a managed surface with no active lease -> `idle`;
 *   5. no rows at all -> `none` (host browser / API connector).
 *
 * When the store throws, we return `{ axis: "unknown", unreliable: true }`
 * so the projection can mark `remote_surface_store` as an unreliable
 * source and route the headline to `unknown` rather than silently
 * accepting a stale axis.
 */
export interface ConnectorBrowserSurfaceProjection {
  readonly evidence: ConnectionRemoteSurfaceEvidence | null;
  readonly unreliable: boolean;
}

interface BrowserSurfaceLeaseStoreReader {
  listLeases: () => Promise<readonly BrowserSurfaceLease[]>;
  listNonTerminalLeases: () => Promise<readonly BrowserSurfaceLease[]>;
  listSurfaces: () => Promise<readonly BrowserSurface[]>;
}

/**
 * Project the most-urgent remote-surface evidence for a single connector
 * id from the durable browser-surface lease store. Returns `null`
 * evidence for connectors that have no managed remote surface at all
 * (host browser / API connectors), so they cannot be silently degraded
 * by the absence of a lease/surface row.
 */
function projectActiveBrowserSurfaceLease(
  picked: BrowserSurfaceLease,
  surface: BrowserSurface | undefined
): ConnectorBrowserSurfaceProjection | null {
  if (surface?.health === "unhealthy") {
    return {
      evidence: {
        axis: "failed",
        leaseId: picked.lease_id,
        leaseStatus: picked.status,
        profileKey: surface.profile_key,
        surfaceHealth: surface.health,
        surfaceId: surface.surface_id,
        waitReason: "surface_unhealthy",
      },
      unreliable: false,
    };
  }
  if (picked.status === "leased") {
    return {
      evidence: {
        axis: "leased",
        leaseId: picked.lease_id,
        leaseStatus: picked.status,
        profileKey: picked.profile_key,
        surfaceHealth: surface?.health ?? null,
        surfaceId: picked.surface_id ?? null,
        waitReason: null,
      },
      unreliable: false,
    };
  }
  if (ACTIVE_WAITING_LEASE_STATUSES.has(picked.status)) {
    return {
      evidence: {
        axis: "waiting",
        leaseId: picked.lease_id,
        leaseStatus: picked.status,
        profileKey: picked.profile_key,
        surfaceHealth: surface?.health ?? null,
        surfaceId: picked.surface_id ?? null,
        waitReason: picked.wait_reason ?? null,
      },
      unreliable: false,
    };
  }
  return null;
}

function projectIdleBrowserSurfaceFromSurface(surface: BrowserSurface): ConnectorBrowserSurfaceProjection {
  return {
    evidence: {
      axis: "idle",
      leaseId: null,
      leaseStatus: null,
      profileKey: surface.profile_key,
      surfaceHealth: surface.health,
      surfaceId: surface.surface_id,
      waitReason: null,
    },
    unreliable: false,
  };
}

function projectCurrentUnleasedBrowserSurfaceFailure(surface: BrowserSurface): ConnectorBrowserSurfaceProjection {
  return {
    evidence: {
      axis: "failed",
      leaseId: null,
      leaseStatus: null,
      profileKey: surface.profile_key,
      surfaceHealth: surface.health,
      surfaceId: surface.surface_id,
      waitReason: "surface_unhealthy",
    },
    unreliable: false,
  };
}

function projectNoCurrentBrowserSurfaceEvidence(
  connectorLeaseHistory: ReadonlySet<string>
): ConnectorBrowserSurfaceProjection {
  return connectorLeaseHistory.size > 0
    ? BROWSER_SURFACE_UNKNOWN_PROJECTION
    : {
        evidence: null,
        unreliable: false,
      };
}

function projectConnectorBrowserSurfaceEvidence(
  connectorLeases: readonly BrowserSurfaceLease[],
  connectorSurfaces: readonly BrowserSurface[],
  connectorLeaseHistory: ReadonlySet<string>
): ConnectorBrowserSurfaceProjection {
  const picked = pickMostUrgentLease(connectorLeases);
  if (picked) {
    const surface = picked.surface_id ? connectorSurfaces.find((s) => s.surface_id === picked.surface_id) : undefined;
    const projection = projectActiveBrowserSurfaceLease(picked, surface);
    if (projection) {
      return projection;
    }
  }

  if (connectorSurfaces.length === 0) {
    return projectNoCurrentBrowserSurfaceEvidence(connectorLeaseHistory);
  }

  const currentFailureSurface = pickMostRecentSurface(
    connectorSurfaces.filter(
      (item) => item.health === "unhealthy" && !item.active_lease_id && !connectorLeaseHistory.has(item.surface_id)
    )
  );
  if (currentFailureSurface) {
    return projectCurrentUnleasedBrowserSurfaceFailure(currentFailureSurface);
  }

  const surface = pickMostRecentCurrentSurface(connectorSurfaces);
  if (surface) {
    return projectIdleBrowserSurfaceFromSurface(surface);
  }

  return BROWSER_SURFACE_UNKNOWN_PROJECTION;
}

const BROWSER_SURFACE_UNRELIABLE_PROJECTION: ConnectorBrowserSurfaceProjection = {
  evidence: {
    axis: "unknown",
    leaseId: null,
    leaseStatus: null,
    profileKey: null,
    surfaceHealth: null,
    surfaceId: null,
    waitReason: null,
  },
  unreliable: true,
};

const BROWSER_SURFACE_UNKNOWN_PROJECTION: ConnectorBrowserSurfaceProjection = {
  evidence: {
    axis: "unknown",
    leaseId: null,
    leaseStatus: null,
    profileKey: null,
    surfaceHealth: null,
    surfaceId: null,
    waitReason: null,
  },
  unreliable: false,
};

export async function getConnectorBrowserSurfaceProjection(
  connectorId: string,
  options: {
    readonly profileKey?: string | null;
    readonly store?: BrowserSurfaceLeaseStoreReader;
    readonly manifestHasBrowserBinding?: boolean;
    readonly connectorUsesNekoSurface?: boolean;
  } = {}
): Promise<ConnectorBrowserSurfaceProjection> {
  // A connector whose CURRENT manifest declares no browser binding at all
  // (required or optional) never places a managed remote surface under its
  // present design — e.g. Slack authenticates via a static-secret sidecar
  // (slackdump), not a leased browser. Rows in `browser_surface_leases` /
  // `browser_surfaces` can still exist from an earlier connector version that
  // did use a browser phase; those are permanent history under
  // `projectConnectorBrowserSurfaceEvidence`'s design (retired evidence must
  // not silently resolve to "current"), so without this gate such a connector
  // reports `remote_surface: unknown` forever, degrading its headline to
  // "Not measured" even on a clean, fully-covered run. Checking the manifest
  // first — the same "declaration is a stable required-capability fact"
  // pattern as `manifestRequiresBrowserSessionRepair` — answers "does this
  // connector kind use a remote surface at all?" before any DB row is
  // consulted, so legacy rows from a since-migrated setup flow can't leak in.
  if (options.manifestHasBrowserBinding === false) {
    return { evidence: null, unreliable: false };
  }
  // A manifest can require a browser binding while THIS deployment never
  // routes that connector through the neko lease store at all -- e.g. a
  // deployment that dropped the docker-compose.neko.yml overlay and now runs
  // every browser connector through the in-image managed Chromium/Xvfb
  // runtime instead. `browser_surface_leases`/`browser_surfaces` rows from an
  // earlier neko-backed deployment are permanent history, same as Slack's
  // retired static-secret-migration rows above, so they must not keep
  // blocking health on a deployment that will never write a new row for this
  // connector. `connectorUsesNekoSurface === false` is the caller telling us
  // that fact; `undefined` (caller didn't compute it) preserves prior
  // behavior and still falls through to history.
  if (options.connectorUsesNekoSurface === false) {
    return { evidence: null, unreliable: false };
  }
  const store = options.store ?? (getDefaultBrowserSurfaceLeaseStore() as BrowserSurfaceLeaseStoreReader);
  let leases: readonly BrowserSurfaceLease[];
  let allLeases: readonly BrowserSurfaceLease[];
  let surfaces: readonly BrowserSurface[];
  try {
    [leases, allLeases, surfaces] = await Promise.all([
      store.listNonTerminalLeases(),
      store.listLeases(),
      store.listSurfaces(),
    ]);
  } catch {
    return BROWSER_SURFACE_UNRELIABLE_PROJECTION;
  }

  const matchesProfile = (profileKey: string | null | undefined): boolean =>
    !options.profileKey || profileKey === options.profileKey;
  const connectorLeases = leases.filter(
    (lease) => lease.connector_id === connectorId && matchesProfile(lease.profile_key)
  );
  const connectorSurfaces = surfaces.filter(
    (surface) => surface.connector_id === connectorId && matchesProfile(surface.profile_key)
  );
  const connectorLeaseHistory = new Set(
    allLeases
      .filter(
        (lease): lease is BrowserSurfaceLease & { readonly surface_id: string } =>
          lease.connector_id === connectorId &&
          matchesProfile(lease.profile_key) &&
          typeof lease.surface_id === "string" &&
          lease.surface_id.length > 0
      )
      .map((lease) => lease.surface_id)
  );

  if (connectorLeases.length === 0 && connectorSurfaces.length === 0) {
    // Host browser / API connector — no managed remote surface. Routine
    // absence of evidence, not unreliable evidence.
    return projectNoCurrentBrowserSurfaceEvidence(connectorLeaseHistory);
  }

  // 1-2. Active lease evidence is the freshest signal. A stale unhealthy
  // surface from an earlier failed launch must not poison a connection that
  // subsequently leased a ready surface successfully.
  const projection = projectConnectorBrowserSurfaceEvidence(connectorLeases, connectorSurfaces, connectorLeaseHistory);
  return projection;
}

/**
 * Reads the global browser-surface tables (`listNonTerminalLeases`,
 * `listLeases`, and `listSurfaces`) ONCE and returns a
 * {@link BrowserSurfaceLeaseStoreReader} that replays the snapshot for every
 * connector. `getConnectorBrowserSurfaceProjection` already filters those
 * global rows by `connector_id` in memory, so the rows do not depend on which
 * connector is asking — reading them once per `listConnectorSummaries` call
 * instead of once per connector turns a 3N full-table read into 3. The
 * per-connector projection (filter / pick / classify) is unchanged.
 *
 * Failure parity: if the single snapshot read throws, the returned reader
 * re-throws on every call, so each connector still routes through the existing
 * per-projection `catch` to `BROWSER_SURFACE_UNRELIABLE_PROJECTION`. The output
 * is byte-identical to the prior per-connector reads on both the success and the
 * store-outage paths; only the query count drops.
 */
export async function loadSharedBrowserSurfaceReader(
  injectedStore?: BrowserSurfaceLeaseStoreReader
): Promise<BrowserSurfaceLeaseStoreReader> {
  const store = injectedStore ?? (getDefaultBrowserSurfaceLeaseStore() as BrowserSurfaceLeaseStoreReader);
  let snapshot: {
    leases: readonly BrowserSurfaceLease[];
    allLeases: readonly BrowserSurfaceLease[];
    surfaces: readonly BrowserSurface[];
  } | null = null;
  let snapshotError: unknown = null;
  try {
    const [leases, allLeases, surfaces] = await Promise.all([
      store.listNonTerminalLeases(),
      store.listLeases(),
      store.listSurfaces(),
    ]);
    snapshot = { allLeases, leases, surfaces };
  } catch (err) {
    snapshotError = err;
  }
  // The replay accessors return resolved/rejected promises rather than `async`
  // closures: there is nothing left to await once the snapshot is captured, and
  // the reject branch preserves the prior per-connector failure path so each
  // projection still routes to `BROWSER_SURFACE_UNRELIABLE_PROJECTION`.
  return {
    listLeases: () => (snapshot === null ? Promise.reject(snapshotError) : Promise.resolve(snapshot.allLeases)),
    listNonTerminalLeases: () => (snapshot === null ? Promise.reject(snapshotError) : Promise.resolve(snapshot.leases)),
    listSurfaces: () => (snapshot === null ? Promise.reject(snapshotError) : Promise.resolve(snapshot.surfaces)),
  };
}

interface BackoffEvidenceProjection {
  readonly backoff: {
    readonly backoffApplied: boolean;
    readonly consecutiveFailures: number;
    readonly nextRunAt: string | null;
    readonly reasonClass: string | null;
    readonly dailySlotBlocked?: boolean;
  } | null;
  readonly schedulerFailureStatus: "failed" | null;
}

interface ConnectionHealthScheduleEvidence {
  readonly activeRunId: string | null;
  readonly backoffEvidence: BackoffEvidenceProjection;
  readonly humanAttentionNeeded: boolean;
  readonly lastErrorCode: string | null;
  readonly lastSuccessfulAt: string | null;
  /**
   * `intervalSeconds` is the source's OWN declared cadence, carried here so
   * `deriveCadenceLateness` can size lateness against it rather than against a
   * global constant. Previously this projection narrowed the schedule row to
   * `{ enabled }` and discarded the interval, which is why no cadence-relative
   * judgement was possible downstream.
   */
  readonly schedule: (ConnectionScheduleEvidence & { readonly intervalSeconds: number | null }) | null;
}

function projectConnectionHealthScheduleEvidence(
  schedule: Record<string, unknown> | null,
  lastRun: ConnectorRunSummary | null,
  activeRunId: string | null
): ConnectionHealthScheduleEvidence {
  const schedulerBackoff = asBackoffRecord(schedule);
  // The explicit ordinary daily stint has already resolved its own durable
  // success/reset boundary by insertion order. A timestamp-based success
  // from another run (e.g. recovery-only) must not clear it.
  const staleSchedulerBackoff = schedulerBackoff?.daily_slot_blocked !== true &&
    succeededRunSupersedesSchedulerBackoff(lastRun, schedule);
  const effectiveSchedulerBackoff = staleSchedulerBackoff ? null : schedulerBackoff;
  const scheduleActiveRunId =
    typeof schedule?.active_run_id === "string" && schedule.active_run_id ? schedule.active_run_id : null;
  const nextDueAt = !staleSchedulerBackoff && typeof schedule?.next_due_at === "string" ? schedule.next_due_at : null;
  const lastErrorCode =
    !staleSchedulerBackoff && typeof schedule?.last_error_code === "string" ? schedule.last_error_code : null;
  const lastSuccessfulAt = typeof schedule?.last_successful_at === "string" ? schedule.last_successful_at : null;
  return {
    activeRunId: activeRunId ?? scheduleActiveRunId,
    backoffEvidence: projectSchedulerBackoffEvidence({
      effectiveSchedulerBackoff,
      lastErrorCode,
      nextDueAt,
    }),
    humanAttentionNeeded: schedule?.human_attention_needed === true,
    lastErrorCode,
    lastSuccessfulAt,
    schedule: schedule
      ? {
          enabled: schedule.enabled !== false,
          ...scheduleEligibility(schedule),
          intervalSeconds:
            typeof schedule.interval_seconds === "number" && Number.isFinite(schedule.interval_seconds)
              ? schedule.interval_seconds
              : null,
        }
      : null,
  };
}

function buildLocalDeviceCollectionEvidence(input: {
  readonly coverage: { readonly axis: CoverageAxis; readonly unknownReportedCollected?: boolean };
  readonly freshnessAxis: FreshnessAxis;
  readonly localDeviceBacked: boolean | undefined;
  readonly outbox: { readonly axis: OutboxAxis; readonly cause?: OutboxStalledCause | null };
}): ConnectionLocalDeviceCollectionEvidence | null {
  if (
    input.localDeviceBacked === true &&
    input.outbox.axis === "idle" &&
    // The collection succeeded when the run committed and the outbox drained.
    // Whether coverage is also independently checked is a separate question
    // that `SourceCoverageComplete` answers, so a reported-only coverage must
    // not hide that the collection itself finished.
    (input.coverage.axis === "complete" || input.coverage.unknownReportedCollected === true) &&
    input.freshnessAxis === "fresh"
  ) {
    return { verdict: "succeeded" };
  }
  return null;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
export function projectConnectorSummaryConnectionHealth(input: {
  readonly activeRun?: ActiveRunRecord | null;
  /**
   * Whether a real terminal run proves this connection's one-time import
   * actually finished ingesting something — e.g. a `lastSuccessfulRun` with
   * `finished_at` and `collection_facts`/`records_emitted` present. This
   * SHALL NOT be derived from `source_kind`/schedule absence alone: a manual
   * connection that has never run is not "complete," it simply has not run
   * yet. Passed straight through to `computeConnectionHealth` as
   * `acquisition.complete`, which governs `CollectionSucceeded`.
   * `false`/omitted preserves the prior no-run behavior (`CollectionSucceeded`
   * stays `unknown` until proven).
   */
  readonly acquisitionReceiptProven?: boolean;
  /**
   * Whether this connection's data acquisition is finished BY DESIGN
   * (`instance.sourceKind === "manual"`) rather than recurring. A one-time
   * import has no future capture to age, so freshness is a category error
   * for it, not a pending answer. This is a durable fact about the
   * connection KIND, safe to derive from the immutable `source_kind` value
   * alone — it makes no claim that any particular import ever finished.
   * Passed straight through to `computeConnectionHealth` as
   * `acquisition.freshnessNotApplicable`; `false`/omitted preserves the
   * prior behavior for every recurring source kind (freshness stays
   * `unknown` until proven).
   */
  readonly freshnessNotApplicable?: boolean;
  /**
   * Whether this connection authenticates to a provider at all. `false` only
   * for a file-import connector (manifest `setup.modality =
   * "manual_or_upload"` with no `setup.credential_capture`) — it parses an
   * artifact the owner supplied and contacts nobody, so it has no credential
   * to probe. Passed through to `computeConnectionHealth` as
   * `authentication`; `undefined`/omitted preserves the prior behavior for
   * every authenticating connector (credentials stay `unknown` until proven).
   */
  readonly authenticates?: boolean;
  /**
   * Durable structured attention records the caller has already filtered
   * to this connection. The projection picks the most urgent
   * health-relevant record via `attention.isHealthRelevant`. When
   * omitted, the schedule's `human_attention_needed` flag is the only
   * (coarse) fallback.
   */
  readonly attentionRecords?: readonly AttentionRecord[];
  /**
   * Durable stored-credential presence evidence for this connection, read from
   * the connector-instance credential store (never the secret itself). Passed
   * straight through to {@link computeConnectionHealth} so the
   * `CredentialsValid` condition can distinguish "no usable stored credential"
   * from "stored credential rejected" instead of relying solely on a transient
   * run reason code. `null`/omitted preserves the prior run-reason-derived
   * behavior (e.g. connectors that cannot store a credential, or callers that
   * have not been wired to read the store).
   */
  readonly credential?: ConnectionCredentialEvidence | null;
  /** Typed, provider-originated proof for at most one connection-scoped repair. */
  readonly browserSurfaceRepair?: BrowserSurfaceRepairContext | null;
  /**
   * Connection/runtime capability proving that a session-required failure can
   * be repaired through an owner browser session. This is deliberately
   * independent of `remoteSurface`: an idle managed runtime has no active
   * lease, but it still has the same browser-session repair path.
   */
  readonly browserSessionRepairCapable?: boolean;
  readonly ephemeralBrowserRuntime?: EphemeralBrowserRuntimeProjection | null;
  readonly freshness: Freshness;
  readonly lastRun: ConnectorRunSummary | null;
  readonly lastSuccessfulRun: ConnectorRunSummary | null;
  /**
   * Health/failure classification authority (P1-1): the newest TERMINAL run
   * regardless of whether something newer is currently active — distinct
   * from {@link lastRun}, which may be an in-progress/pending retry that has
   * not settled. `healthClassifyingRun` reads this, never `lastRun`, so an
   * active retry can never silently erase an intervening settled failure.
   * Optional and defaults to `lastRun` so callers that have not been wired
   * to the new settled-run read (e.g. older test fixtures) keep exactly
   * their prior behavior — `lastRun` was always used for this purpose
   * before this fix.
   */
  readonly latestSettledRun?: ConnectorRunSummary | null;
  /**
   * Whether this connection is backed by a local-device collector
   * (`sourceKind === "local_device"`). Only the caller knows the source
   * kind. When `true`, the projection MAY establish the local-device
   * collection verdict — a trusted idle/drained outbox plus a `complete`
   * local coverage axis is the device-side analog of a succeeded run, so
   * `CollectionSucceeded` can be satisfied without a spine run. The verdict
   * is gated entirely here; the run path always takes precedence. Defaults
   * to `false`, preserving the prior behavior for scheduler-managed
   * connections (device evidence never greens them).
   */
  readonly localDeviceBacked?: boolean;
  readonly unknownArtifactBinding?: "artifact_digest_mismatch" | "artifact_digest_unknown" | null;
  /**
   * Manifest-declared streams. The projection reads each stream's
   * `required` flag and `coverage_policy` to roll up accepted-coverage
   * labels (`unsupported`, `unavailable`, `deferred`, `inventory_only`)
   * and to detect contradictory `required: true` + accepted-absent
   * declarations. Optional; omitting it preserves the prior behavior
   * (coverage axis ignores manifest policy).
   */
  readonly manifestStreams?: readonly ManifestStream[];
  /**
   * Wall-clock anchor for attention expiry/health-relevance checks.
   * Defaults to `new Date().toISOString()`; tests pass a fixed value.
   */
  readonly nowIso?: string;
  /**
   * `counts` is the local-device outbox breakdown rolled up from trusted
   * heartbeat rows. Purely additive annotation carried to the rendered
   * remediation so a dead-letter backlog can be SIZED for the owner; no
   * classification step reads it.
   */
  readonly outbox?: {
    axis: OutboxAxis;
    cause?: OutboxStalledCause | null;
    counts?: OutboxDiagnosticCounts | null;
  };
  readonly pendingDetailGaps?: readonly PendingDetailGapSummary[];
  /**
   * `true` when the durable detail-gap evidence could not be read. Threaded
   * separately from {@link pendingDetailGaps} so the source-pressure backlog
   * rollup can distinguish "unreadable store" (`null` rollup) from "readable
   * but drained" (a real `0`). The same flag still feeds `unreliableSources`
   * via the caller; this carries it to the backlog derivation specifically.
   */
  readonly pendingDetailGapsUnreliable?: boolean;
  /**
   * The bound the caller applied when reading {@link pendingDetailGaps}. When
   * the returned rows hit it, the backlog `pending` count is reported as a
   * floor rather than an exact total. `null`/absent means the read was not
   * bounded.
   */
  readonly pendingDetailGapsReadLimit?: number | null;
  /**
   * Optional recovered-gap count from the store's reason-scoped
   * count-by-status aggregate, in the same connector + source-pressure reason
   * scope as {@link pendingDetailGaps}. `null`/absent when no aggregate was run
   * (the rollup then reports `recovered: null`, unmeasured — never a fabricated
   * `0`).
   */
  readonly pendingDetailGapsRecovered?: number | null;
  /** §10-A terminal-gap count (permanently unfillable); `null` when unmeasured. */
  readonly pendingDetailGapsTerminal?: number | null;
  /**
   * Pre-projected browser-surface evidence for the connection. The list
   * and detail operations read it via
   * {@link getConnectorBrowserSurfaceProjection}; tests pass synthetic
   * evidence. `null` means "host browser / API connector, no managed
   * remote surface" and never affects headline state. Omit the field
   * entirely for callers that have not opted into the remote-surface
   * axis.
   */
  readonly remoteSurface?: ConnectionRemoteSurfaceEvidence | null;
  /**
   * Manifest `capabilities.refresh_policy` (raw). The projection reads only
   * `background_safe` and `recommended_mode` to decide whether the connector
   * is manual / paused / background-unsafe — i.e. cannot auto-refresh, so
   * stale freshness is an owner-action advisory rather than a degradation.
   * Omitting it preserves the prior behavior (treated as schedulable;
   * staleness degrades).
   */
  /**
   * Adaptive collection rate controller snapshot derived from the latest run's
   * progress events. Passed through verbatim to `computeConnectionHealth` as a
   * pure annotation — no classification step reads it. `null`/absent when no
   * controller state has been observed for this connection.
   */
  readonly collectionRate?: CollectionRateSnapshot | null;
  /**
   * Provider coverage-horizon/provenance disclosures for this connection,
   * typically read via `ConnectorCoverageHorizonStore.getCurrentCoverageHorizons`.
   * Passed straight through to `computeConnectionHealth` as a pure
   * pass-through annotation — no classification step reads it. `undefined`
   * (the default) preserves byte-identical prior behavior (empty array on
   * the snapshot) for every caller not explicitly wired to the store.
   */
  readonly coverageHorizons?: readonly ConnectionCoverageHorizon[];
  readonly coverageOverride?: {
    readonly axis: CoverageAxis;
    readonly requiredButAccepted?: boolean;
    readonly unfillableAccounted?: boolean;
    readonly unknownReportedCollected?: boolean;
  } | null;
  readonly refreshPolicy?: unknown;
  readonly unreliableSources?: readonly string[];
  readonly schedule: unknown;
}): ConnectionHealthSnapshot {
  // Persisted source kind decides authority before health derives any scheduler
  // fact. A local device may have historical/foreign server runs, but they are
  // never evidence for its current device-side collection proof — UNLESS the
  // row itself proves it is this connection's own scheduler-managed run, not a
  // foreign/stale artifact. Keep that rule for historical rows written before
  // placement admission began refusing new server runs for local-device
  // connections.
  const localDeviceBacked = input.localDeviceBacked === true;
  const isOwnScopedRun = (run: ConnectorRunSummary | null): boolean => !localDeviceBacked || isSchedulerOwnedRun(run);
  const authoritativeLastRun = isOwnScopedRun(input.lastRun) ? input.lastRun : null;
  const authoritativeLastSuccessfulRun = isOwnScopedRun(input.lastSuccessfulRun) ? input.lastSuccessfulRun : null;
  const fallbackSettledRun = input.latestSettledRun ?? fallbackLatestSettledRun(input.lastRun, input.lastSuccessfulRun);
  const authoritativeLatestSettledRun = isOwnScopedRun(fallbackSettledRun) ? fallbackSettledRun : null;
  const authoritativeActiveRun = localDeviceBacked ? null : input.activeRun;
  const authoritativeCollectionRate = localDeviceBacked ? null : input.collectionRate;
  const authoritativeEphemeralBrowserRuntime = localDeviceBacked ? null : input.ephemeralBrowserRuntime;
  const authoritativeRemoteSurface = localDeviceBacked ? null : input.remoteSurface;
  const schedule = localDeviceBacked ? null : asScheduleRecord(input.schedule);
  const latestRunForHealth = healthClassifyingRun(authoritativeLatestSettledRun, authoritativeLastSuccessfulRun);
  const scheduleEvidence = projectConnectionHealthScheduleEvidence(
    schedule,
    authoritativeLastRun,
    authoritativeActiveRun ? authoritativeActiveRun.run_id : null
  );
  const pendingDetailGaps = input.pendingDetailGaps ?? [];
  const coverageRunForHealth = coverageClassifyingRun(
    authoritativeLastRun,
    authoritativeLastSuccessfulRun,
    authoritativeLatestSettledRun
  );
  const nowIso = input.nowIso ?? new Date().toISOString();
  const attention = selectAttentionEvidence({
    attentionRecords: input.attentionRecords ?? [],
    humanAttentionNeeded: scheduleEvidence.humanAttentionNeeded,
    lastErrorCode: scheduleEvidence.lastErrorCode,
    nowIso,
  });
  const coverage = {
    ...applyCoverageOverride({
      axis: mapCoverageAxis(coverageRunForHealth, pendingDetailGaps, input.manifestStreams ?? []),
      requiredButAccepted: pickRequiredAcceptedCoverage(input.manifestStreams ?? []) !== null,
    }, input.coverageOverride),
    ...(input.unknownArtifactBinding ? { unknownArtifactBinding: input.unknownArtifactBinding } : {}),
  };
  const outbox = input.outbox ?? { axis: "unknown" };
  const freshnessAxis = mapFreshnessAxis(input.freshness);
  // Cadence-relative lateness: "did the expected collection happen?", sized
  // against this source's OWN interval. Distinct from `freshnessAxis`, which
  // answers "is the retained data current enough to serve?" — a source can be
  // fresh and late (collected recently, then the scheduler stopped) or stale
  // and on time (a slow cadence whose data legitimately ages). Only lateness
  // may gate escalation on age, and only once mature; see cadence-lateness.ts.
  const cadenceLateness = deriveCadenceLateness({
    intervalSeconds: scheduleEvidence.schedule?.intervalSeconds ?? null,
    // The RUN's own terminal timestamp is authoritative: `scheduleEvidence`
    // carries the scheduler's bookkeeping copy, which is null for any
    // connection the scheduler has not written (and for every fixture that
    // drives the projection directly). Fall back to it only if the run has no
    // timestamp of its own.
    lastSuccessAtMs: (() => {
      const fromRun = input.lastSuccessfulRun?.finished_at ?? input.lastSuccessfulRun?.last_at ?? null;
      const iso = fromRun ?? scheduleEvidence.lastSuccessfulAt;
      const parsed = iso ? Date.parse(iso) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : null;
    })(),
    nowMs: Date.parse(nowIso),
  });
  // Local-device collection verdict: a local-device-backed connection whose
  // outbox is idle from trusted heartbeat evidence, whose resolved coverage is
  // `complete`, and whose freshness is genuinely `fresh` has finished a clean,
  // current collection cycle — the device-side analog of a recent succeeded
  // run. Establishing the verdict only when freshness is also `fresh` keeps
  // the change purely additive: a drained collector with complete coverage but
  // no satisfied freshness policy keeps `CollectionSucceeded` unknown and stays
  // `idle` exactly as before; only the fully-green case is upgraded to
  // `healthy`. The classifier still honors the verdict only when no run verdict
  // exists (a run is authoritative), and every degrading axis still wins via
  // the ordered precedence, so this can never green a stalled, gappy, stale, or
  // unproven connection. Scheduler-managed connections never reach here because
  // the caller passes `localDeviceBacked: false` for them.
  const localDeviceCollection = buildLocalDeviceCollectionEvidence({
    coverage,
    freshnessAxis,
    localDeviceBacked: input.localDeviceBacked,
    outbox,
  });
  // Source-pressure detail-gap backlog evidence: reuse the same durable pending
  // gaps already read for coverage/classification, mapped onto the cooldown
  // governor's gap shape. The runtime derivation
  // (`deriveSourcePressureBacklog`) reason-scopes them to source pressure and
  // applies the floor/null honesty rules. `null` is the unreadable signal.
  const detailGapBacklog: ConnectionDetailGapBacklogEvidence = {
    pendingGaps: mapPendingPressureGaps(pendingDetailGaps),
    readLimit: input.pendingDetailGapsReadLimit ?? null,
    recovered: input.pendingDetailGapsRecovered ?? null,
    terminal: input.pendingDetailGapsTerminal ?? null,
    unreadable: input.pendingDetailGapsUnreliable === true,
  };
  return computeConnectionHealth({
    acquisition:
      input.acquisitionReceiptProven === true || input.freshnessNotApplicable === true
        ? {
            complete: input.acquisitionReceiptProven === true,
            freshnessNotApplicable: input.freshnessNotApplicable === true,
          }
        : null,
    activity: { active: scheduleEvidence.activeRunId !== null },
    attention,
    authentication: input.authenticates === false ? { authenticates: false } : null,
    backoff: scheduleEvidence.backoffEvidence.backoff,
    browserSessionRepairCapable: input.browserSessionRepairCapable === true,
    browserSurfaceRepair: input.browserSurfaceRepair ?? null,
    collectionRate: authoritativeCollectionRate ?? null,
    coverage,
    coverageHorizons: input.coverageHorizons ?? [],
    credential: input.credential ?? null,
    detailGapBacklog,
    ephemeralBrowserRuntime: authoritativeEphemeralBrowserRuntime,
    freshness: { axis: freshnessAxis },
    lateness: cadenceLateness,
    localDeviceCollection,
    observedAt: nowIso,
    outbox,
    projection: { unreliableSources: input.unreliableSources ?? [] },
    refresh: buildRefreshEvidence(input.refreshPolicy),
    remoteSurface: authoritativeRemoteSurface ?? null,
    run: {
      hasDegradingGaps: hasPendingDetailGap(pendingDetailGaps) || hasDegradingKnownGap(latestRunForHealth),
      lastSuccessAt: authoritativeLastSuccessfulRun
        ? authoritativeLastSuccessfulRun.last_at
        : scheduleEvidence.lastSuccessfulAt,
      latestStatus: mapRunStatus(latestRunForHealth?.status) ?? scheduleEvidence.backoffEvidence.schedulerFailureStatus,
      // A known-gap reason is never the run's reason code: a SKIP_RESULT reason is the
      // connector's own text and must not reach the credential classifier
      // (Collection Profile Section 5.11).
      reasonCode:
        latestRunForHealth?.failure_reason ??
        firstPendingDetailGapReason(pendingDetailGaps) ??
        scheduleEvidence.lastErrorCode,
      ...(latestRunForHealth?.status === "failed" && resolveSyncCause({
        reason: latestRunForHealth.failure_reason ?? latestRunForHealth.terminal_reason,
        connector_error: latestRunForHealth.connector_error,
      }, "").unavailable === true ? { sourceUnavailable: true } : {}),
    },
    schedule: scheduleEvidence.schedule,
  });
}

function projectSchedulerBackoffEvidence(input: {
  readonly effectiveSchedulerBackoff: ReturnType<typeof asBackoffRecord>;
  readonly lastErrorCode: string | null;
  readonly nextDueAt: string | null;
}): BackoffEvidenceProjection {
  const { effectiveSchedulerBackoff, lastErrorCode, nextDueAt } = input;
  const backoffConsecutiveFailures = readNumber(effectiveSchedulerBackoff?.consecutive_failures) ?? 0;
  const hasRetryBackoffEvidence =
    effectiveSchedulerBackoff !== null &&
    (effectiveSchedulerBackoff.backoff_applied === true || backoffConsecutiveFailures > 0);
  if (!hasRetryBackoffEvidence) {
    return { backoff: null, schedulerFailureStatus: null };
  }
  const backoffNextRunAt =
    typeof effectiveSchedulerBackoff?.next_run_at === "string" ? effectiveSchedulerBackoff.next_run_at : nextDueAt;
  const backoffReasonClass =
    typeof effectiveSchedulerBackoff?.reason_class === "string"
      ? effectiveSchedulerBackoff.reason_class
      : lastErrorCode;
  return {
    backoff: {
      backoffApplied: effectiveSchedulerBackoff?.backoff_applied === true,
      consecutiveFailures: backoffConsecutiveFailures,
      nextRunAt: backoffNextRunAt,
      reasonClass: backoffReasonClass,
      ...(effectiveSchedulerBackoff?.daily_slot_blocked === true ? { dailySlotBlocked: true } : {}),
    },
    schedulerFailureStatus: "failed",
  };
}

export function buildConnectorFreshness({
  lastRun,
  lastSuccessfulRun,
  latestSettledRun,
  live,
  refreshPolicy,
  lastHeartbeatAt,
}: {
  lastRun: ConnectorRunSummary | null;
  lastSuccessfulRun: ConnectorRunSummary | null;
  /**
   * Health/failure classification authority (P1-1). Defaults to `lastRun`
   * when omitted, preserving prior behavior for callers not yet wired to
   * the settled-run read.
   */
  latestSettledRun?: ConnectorRunSummary | null;
  live: RecordProjection;
  refreshPolicy: unknown;
  /**
   * For local-device (push-mode) connections, eligible heartbeat evidence is the
   * freshness anchor even if old scheduler rows exist. Omit or pass `null` for
   * scheduler-managed connections.
   */
  lastHeartbeatAt?: string | null;
}): Freshness {
  const localProgressAt = lastHeartbeatAt ?? null;
  const latestRun = healthClassifyingRun(
    latestSettledRun ?? fallbackLatestSettledRun(lastRun, lastSuccessfulRun),
    lastSuccessfulRun
  );
  const maximumStalenessSeconds = getMaximumStalenessSeconds(refreshPolicy);
  const freshness = deriveReferenceFreshness({
    lastAttemptedAt: latestRun ? latestRun.last_at : null,
    lastAttemptStatus: latestRun ? latestRun.status : null,
    lastSuccessfulRunAt: localProgressAt ?? (lastSuccessfulRun ? lastSuccessfulRun.last_at : null),
    maximumStalenessSeconds,
    recordLastUpdatedAt: localProgressAt ?? live.freshness.captured_at ?? null,
  });
  if (
    freshness.status === "unknown" &&
    freshness.captured_at &&
    maximumStalenessSeconds === null &&
    isManualRefreshPolicy(refreshPolicy)
  ) {
    return { ...freshness, status: "current" };
  }
  return freshness;
}

/**
 * Whether a `stalled`/`dead_letter_backlog` outbox describes a backlog that is
 * entirely TERMINAL — every remaining row is dead-lettered, with nothing
 * pending, retrying, or leased.
 *
 * A dead-lettered row has exhausted its retries and will never drain on its
 * own; only an owner-run recovery can move it. That makes it a *settled* fact
 * about lost records, NOT evidence that the collector stopped working. The two
 * were conflated: one permanently-rejected record out of 10,001 (workstation
 * Claude Code, 2026-08-22) forced `backlog_open: 1` -> heartbeat `blocked` ->
 * outbox `stalled`, which disqualified the freshness heartbeat and rendered a
 * 2.5-million-record source as RED "can't collect - freshness has not been
 * measured yet" while its collector was checking in every few minutes and
 * every one of its 18,453 ingest batches had been accepted.
 *
 * This predicate is deliberately narrow. It requires POSITIVE evidence of a
 * dead letter and ZERO live work: an unknown (`undefined`) count never
 * qualifies, so missing diagnostics stay conservative exactly as before. It
 * does not touch the outbox axis, so `BacklogClear` / `LocalExporterAvailable`
 * keep reporting `dead_letter_backlog` with its "Recover local collector
 * uploads" remediation — the lost record stays visible and actionable. All it
 * decides is that a source whose collector is demonstrably alive should not
 * also be reported as having unmeasurable freshness.
 */
export function hasTerminalOnlyOutboxBacklog(
  counts: OutboxDiagnosticCounts | null,
  cause: OutboxStalledCause | null | undefined
): boolean {
  if (cause !== "dead_letter_backlog" || !counts) {
    return false;
  }
  return (
    (counts.dead_letter ?? 0) > 0 &&
    (counts.pending ?? 0) === 0 &&
    (counts.retrying ?? 0) === 0 &&
    (counts.leased ?? 0) === 0 &&
    (counts.stale_leases ?? 0) === 0
  );
}

/**
 * Whether a heartbeat timestamp is recent enough to prove the collector is
 * still checking in, on the same 30-minute policy the outbox axis uses
 * (`OUTBOX_STALE_HEARTBEAT_THRESHOLD_MS`). An unparseable or absent timestamp
 * is never fresh.
 *
 * Every branch that promotes a heartbeat to the freshness anchor needs this
 * explicitly, because none of the outbox states it keys on age out on their
 * own. The terminal-backlog carve-out: `classifyBlockedHeartbeat` returns
 * `dead_letter_backlog` BEFORE it consults heartbeat age, so a dead-lettered
 * outbox reports the same cause whether the collector checked in two minutes
 * ago or died six months ago. The idle branch: an empty outbox stays empty
 * after the collector dies. Without this guard either would green a long-dead
 * collector.
 */
function isHeartbeatFresh(lastHeartbeatAt: string | null, nowIso: string): boolean {
  if (!lastHeartbeatAt) {
    return false;
  }
  const heartbeatTime = Date.parse(lastHeartbeatAt);
  const nowTime = Date.parse(nowIso);
  if (!(Number.isFinite(heartbeatTime) && Number.isFinite(nowTime))) {
    return false;
  }
  return nowTime - heartbeatTime <= OUTBOX_STALE_HEARTBEAT_THRESHOLD_MS;
}

export function localDeviceFreshnessHeartbeatAt(
  localDeviceProgress: LocalDeviceProgress | null,
  outbox: { readonly axis: OutboxAxis; readonly cause?: OutboxStalledCause | null },
  manifestGeneration: number | null | undefined = null,
  nowIso: string = new Date().toISOString()
): string | null {
  if (!localDeviceProgress?.last_heartbeat_at) {
    return null;
  }
  if (!Number.isInteger(manifestGeneration) || localDeviceProgress.manifest_generation !== manifestGeneration) {
    return null;
  }
  if (outbox.axis === "active") {
    return localDeviceProgress.last_heartbeat_at;
  }
  // Same guard, same reason as the terminal-backlog carve-out below: an idle
  // axis means the outbox is empty, which is not by itself evidence that the
  // collector is still checking in. A collector that drained cleanly and then
  // died holds `healthy` + zero pending permanently, so without this the dead
  // heartbeat would be promoted to the freshness anchor and green the source.
  if (
    outbox.axis === "idle" &&
    localDeviceProgress.last_heartbeat_status === "healthy" &&
    (isNullish(localDeviceProgress.records_pending) || localDeviceProgress.records_pending === 0) &&
    isHeartbeatFresh(localDeviceProgress.last_heartbeat_at, nowIso)
  ) {
    return localDeviceProgress.last_heartbeat_at;
  }
  // A stalled outbox whose ONLY remaining work is dead-lettered still proves
  // the collector is checking in. The stall is real and stays surfaced by the
  // outbox axis; it just is not evidence that freshness is unmeasurable.
  if (
    outbox.axis === "stalled" &&
    hasTerminalOnlyOutboxBacklog(localDeviceProgress.outbox_counts, outbox.cause) &&
    (isNullish(localDeviceProgress.records_pending) || localDeviceProgress.records_pending === 0) &&
    isHeartbeatFresh(localDeviceProgress.last_heartbeat_at, nowIso)
  ) {
    return localDeviceProgress.last_heartbeat_at;
  }
  return null;
}

/**
 * Per-connector projection work fanout. Each list row triggers schedule,
 * run-spine, detail-gap, and heartbeat-rollup reads; without a bound the
 * dashboard's list call hits the DB with O(connectors × per-connector
 * queries) requests in flight at once. Eight is small enough to keep the
 * SQLite/Postgres work pool from thrashing while still letting most
 * deployments overlap most projections.
 */
export const LIST_CONNECTOR_SUMMARIES_CONCURRENCY = 8;

export function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  options: { readonly onInFlightChange?: (inFlight: number) => void } = {}
): Promise<R[]> {
  return runWithConcurrency(items, limit, worker, options);
}

export interface ListConnectorSummariesOptions {
  readonly concurrency?: number;
  /**
   * Full list routes hydrate only singleton active sources: enough evidence to
   * avoid false "Checking" on unambiguous configured sources, without borrowing
   * connector-wide runs across duplicate accounts/devices. Scoped
   * connection/detail reads keep full evidence enabled.
   */
  readonly includeRunSummaries?: ConnectorRunSummaryInclusion;
  /** Test hook: invoked whenever the in-flight worker count changes. */
  readonly onInFlightChange?: (inFlight: number) => void;
  /** Person whose configured, owner-visible connections are projected. */
  readonly scope: PersonScope;
  /**
   * Who is reading and whose data it is (`read-authority.ts`). Concurrent reads are
   * coalesced only when this is present, and only with an equal reader and data
   * owner; a read without it always runs on its own.
   */
  readonly readAuthority?: ReadAuthority;
  /**
   * A previously read owner-visible inventory. Supplying it makes inventory
   * reconciliation and summary projection consume one exact visibility set.
   */
  readonly visibleConnections?: readonly ConnectorInstanceRow[];
}

export type ConnectorRunSummaryInclusion = boolean | "singleton-active";

export type ConnectorSummariesCacheEntry = ConnectorSummaryCacheEntryForRuntime<ConnectorSummary>;

// In-flight-coalescing map ONLY (design.md "Central consumer and cache
// boundary": "the existing TTL/stale value cache is removed; only
// equivalent in-flight promise coalescing may remain"). No entry ever
// carries a value/freshUntil/staleUntil — the barrier inside
// `loadConnectorSummaryProjectionDeps` already reconciles on every read, so
// a cached verdict has nothing to add beyond deduping concurrent callers.
const connectorSummariesCache = new Map<string, ConnectorSummariesCacheEntry>();
let connectorSummariesCacheGeneration = 0;
const anonymousControllerCacheScopes = new WeakMap<object, string>();
let nextAnonymousControllerCacheScope = 0;

export function invalidateConnectorSummariesCache(): void {
  connectorSummariesCacheGeneration += 1;
  connectorSummariesCache.clear();
}

export type ConnectorSummariesCacheDecision = ConnectorSummariesCacheDecisionForRuntime;

export function decideConnectorSummariesCacheRead(
  entry: ConnectorSummariesCacheEntry | undefined
): ConnectorSummariesCacheDecision {
  return decideConnectorSummariesCacheReadForRuntime(entry);
}

function shouldCacheConnectorSummaries(options: ListConnectorSummariesOptions): boolean {
  // Coalesce only the all-list path. Hook/concurrency calls are explicit
  // diagnostics that must observe real worker behavior.
  return (
    isNullish(options.concurrency) &&
    isNullish(options.onInFlightChange) &&
    isNullish(options.visibleConnections) &&
    !isNullish(options.readAuthority)
  );
}

function connectorSummariesCacheStorageKey(): string {
  return isPostgresStorageBackend() ? "postgres" : getSqliteStoreCacheIdentity();
}

function controllerCacheScopeIdentity(controller: ControllerLike): string {
  const declaredScope = controller.getBrowserSurfaceRuntimeAllocatorScopeId?.();
  if (declaredScope) {
    return `allocator:${declaredScope}`;
  }
  // Legacy and test controllers do not declare an allocator scope. Keep their
  // cache entries isolated by controller object rather than collapsing all
  // dynamic readers into one process-global key.
  const objectController = controller as object;
  let scope = anonymousControllerCacheScopes.get(objectController);
  if (!scope) {
    nextAnonymousControllerCacheScope += 1;
    scope = `controller-instance:${nextAnonymousControllerCacheScope}`;
    anonymousControllerCacheScopes.set(objectController, scope);
  }
  return scope;
}

export function connectorSummariesCacheKey(
  controller: ControllerLike | null | undefined,
  options: ListConnectorSummariesOptions
): string {
  const storageKey = connectorSummariesCacheStorageKey();
  const controllerKey =
    controller === null || controller === undefined
      ? "no-controller"
      : `controller:${controllerCacheScopeIdentity(controller)}`;
  let runDepth = "deep-runs";
  if (options.includeRunSummaries === false) {
    runDepth = "shallow-runs";
  } else if (options.includeRunSummaries === "singleton-active") {
    runDepth = "singleton-active-runs";
  }
  const authorityKey = options.readAuthority ? readAuthorityCacheKey(options.readAuthority) : "reader:none";
  const listedOwner = options.scope.personId;
  return `${storageKey}:${controllerKey}:${runDepth}:${authorityKey}:listed:${listedOwner}`;
}

/**
 * Launch (or, via the caller's `decideConnectorSummariesCacheRead` check,
 * join) one compute for this key. Purely in-flight coalescing: the entry is
 * removed once the promise settles, success or failure, so the NEXT call
 * always re-runs the barrier + synthesis rather than serving a resolved
 * value. Concurrent callers during the in-flight window share this one
 * promise instead of each issuing their own barrier pass.
 */
function refreshConnectorSummariesCache(
  key: string,
  controller: ControllerLike | null | undefined,
  options: ListConnectorSummariesOptions
): Promise<ConnectorSummary[]> {
  const generation = connectorSummariesCacheGeneration;
  const promise = listAllConnectorSummariesByPaging(controller, options);
  connectorSummariesCache.set(key, { generation, promise });
  const clearIfCurrent = () => {
    const current = connectorSummariesCache.get(key);
    if (current?.promise === promise && current.generation === generation) {
      connectorSummariesCache.delete(key);
    }
  };
  promise.then(clearIfCurrent, clearIfCurrent);
  return promise;
}

// Shared inputs for `projectConnectorSummaryForInstance`. These are the reads
// that are identical across every connection in one request (the registered
// manifests and the once-per-request browser-surface snapshot) plus the optional
// controller used to resolve schedules. Hoisting them keeps the single-connection
// projection and the all-connection list on the exact same per-connection code
// path, so the two cannot drift.
interface ConnectorSummaryProjectionDeps {
  /** Per connection whose older history is still coming in. */
  readonly historyImports: ReadonlyMap<string, HistoryImport>;
  /** Per connection that leaves streams out: which. */
  readonly leftOutStreams: ReadonlyMap<string, ReadonlySet<string>>;
  readonly requestedDeletions: ReadonlyMap<string, RequestedDeletionNotice>;
  /** Per connection whose newest settled run stopped because DataConnect could not save: which automatic try that run was. */
  readonly savingResumeTries: ReadonlyMap<string, number>;
  /** Per connection whose saving chain ended with its newest run: the last automatic try failed or was cut short, and none comes after it. */
  readonly savingChainSpent: ReadonlySet<string>;
  readonly scheduledFailureStreaks: ReadonlyMap<string, { readonly failures: number; readonly since: string | null; readonly latestRunId: string | null }> | null;
  readonly activeRunsByInstanceId: ReadonlyMap<string, ActiveRunRecord>;
  /**
   * Which registered connectors the controller can run, read ONCE per
   * projection pass (see `readConnectorImplementationStates`), never per row.
   * Feeds `ConnectorSummary.connector_implementation`.
   */
  readonly connectorImplementationStates: ReadonlyMap<string, ConnectorImplementationState> | "failed" | null;
  readonly controller?: ControllerLike | null | undefined;
  /**
   * The maintained connector-summary evidence row per connection, read AFTER
   * the observation barrier reconciles it (see `loadConnectorSummaryProjectionDeps`).
   * Canonical `records`-authority counts/streams and the orthogonal
   * record_snapshot/terminal_facts/manifest_declaration/retained_bytes
   * component states; never re-derived from the live retained-size
   * projection here. Spec: openspec/changes/reconcile-active-summary-evidence.
   */
  readonly evidenceByInstanceId: ReadonlyMap<string, ConnectorSummaryEvidenceRow>;
  /**
   * `true` when the batched evidence read itself failed (e.g. the evidence
   * table/connection is unreachable), distinct from a genuine empty read.
   * Feeds a distinct `summary_evidence_read_failed` reason code into
   * `ProjectionReliable` instead of the ordinary per-connection
   * `summary_missing` code every connection would otherwise report
   * identically to "no evidence row exists yet" (design.md task 5.4).
   */
  readonly evidenceReadFailed: boolean;
  /**
   * Product LIST/detail run facts for ONE connection — the newest
   * `run_history` row of every kind (no `scheduler_managed` scope, no
   * spine fallback), composed with the page-scoped active-run/lease
   * overlay via `productRunHistoryToConnectorRunSummary`.
   * terminal-read-architecture-fable-0730.md §9/R9.2; replaces the R7
   * transitional `getLatestRunHistoryForConnection` +
   * `listRunSummariesForConnector` spine-first composition.
   */
  /**
   * `status: "settled"` (a resolver-level sentinel, not a stored run status)
   * routes to the health/failure classification authority — the newest
   * TERMINAL run for this connection — via
   * `getLatestSettledRunHistoryForProductByConnectionId`/
   * `listLatestSettledRunHistoryForProductByConnectionIds` (P1-1). Every
   * other `status` value (including `null`/omitted and `"succeeded"`)
   * behaves exactly as before.
   */
  readonly getLatestRunSummaryForConnectionId: (
    connectorInstanceId: string,
    status?: string | null
  ) => Promise<ConnectorRunSummary | null>;
  readonly includeRunSummaries: ConnectorRunSummaryInclusion;
  /**
   * `run_history.facts_json` for a run_id, keyed from the SAME batched
   * `run_history` read `getLatestRunSummaryForConnectionId` already
   * performed — zero new reads. `readLatestCollectionRateForRun` sources
   * `collection_rate` from here for both a terminal and a still-running
   * row (the latter merged in at `run.progress_reported` write time by
   * `run-history-writer.ts`) — never a per-run spine read (G1).
   */
  readonly latestRunFactsJsonByRunIdentity: ReadonlyMap<string, Record<string, unknown> | null>;
  /**
   * Durable per-stream latest-attempt evidence per connection, read from the
   * connector-summary read model in ONE batched query for the whole list
   * render — never per-connection history walking on the hot path.
   */
  readonly latestStreamFactsByInstanceId: ReadonlyMap<string, ReadonlyMap<string, LatestStreamFactRecord>>;
  /**
   * The parse-layer result for each connector's manifest (design.md
   * "Orthogonal projection evidence" — manifest_declaration is independent
   * of every other axis, including basic listability). `manifestsByConnectorId`
   * always has an entry (a safe empty placeholder on parse failure) so
   * every OTHER capability-dependent read stays defensive; this map is the
   * one place synthesis learns whether that placeholder is standing in for
   * a real manifest.
   */
  readonly manifestDeclarationByConnectorId: ReadonlyMap<
    string,
    { readonly state: "current" | "unavailable"; readonly reasonCode: string | null }
  >;
  readonly manifestsByConnectorId: ReadonlyMap<string, ConnectorManifest>;
  /**
   * Exact-id durable facts for an identity page. Its presence is the bounded
   * route's hard boundary: page synthesis must not fall back to singleton
   * readers or an owner-wide retained-size snapshot.
   */
  readonly pageProductEvidence?: PageProductEvidence;
  readonly retainedSizeSnapshot?: RetainedSizeProjectionSnapshot;
  /** One dynamic allocator inventory for this entire connection-summary refresh. */
  readonly runtimeInventory: BrowserSurfaceRuntimeInventorySnapshot | null;
  readonly runtimeOk: boolean;
  /**
   * `null` retains the direct single-connection controller read. A map is a
   * request-scoped replay of the controller's existing `listSchedules()`
   * projection, keyed by stable connection identity.
   */
  readonly schedulesByInstanceId: ReadonlyMap<string, unknown> | null;
  readonly sharedBrowserSurfaceReader: BrowserSurfaceLeaseStoreReader;
}

interface PageProductEvidence {
  readonly acquisitionByInstanceId: ReadonlyMap<string, readonly AcquisitionBatchRow[]> | null;
  readonly attentionByInstanceId: ReadonlyMap<string, readonly AttentionRecord[]> | null;
  readonly coverageHorizonsByInstanceId: ReadonlyMap<string, readonly ConnectionCoverageHorizon[]> | null;
  readonly credentialMetadataByInstanceId: ReadonlyMap<string, CredentialStoreMetadata> | null;
  readonly detailGapsByInstanceId: ReadonlyMap<string, DetailGapProjection> | null;
  readonly outboxByInstanceId: ReadonlyMap<
    string,
    {
      readonly axis: OutboxAxis;
      readonly cause: OutboxStalledCause | null;
      readonly heartbeats: readonly HeartbeatRow[];
      readonly unreliable: boolean;
    }
  > | null;
  /** Collection-revision fence per connection, or null when the batch read failed. */
  readonly localRevisionFenceByInstanceId: ReadonlyMap<string, LocalCoverageRevisionFence> | null;
}

// A revoked row whose binding is still a setup-shell kind: setup was started
// and never completed. This is exactly the population `deriveSetupFailedReason`
// answers for and exactly the population `deriveSourceVisibility` marks
// `setup_failed`, so hydration and rendering share ONE predicate — a row can
// never be rendered from a run the projection declined to read.
function isRetiredSetupShell(instance: ConnectorInstanceRow): boolean {
  const binding = instance.sourceBinding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return false;
  }
  const kind = (binding as Record<string, unknown>).kind;
  return instance.status === "revoked" && typeof kind === "string" && RETIRED_SETUP_SHELL_BINDING_KINDS.has(kind);
}

export function shouldHydrateRunSummariesForInstance(
  mode: ConnectorRunSummaryInclusion,
  instance: ConnectorInstanceRow,
  _activeVisibleConnectionCount: number
): boolean {
  if (mode === true) {
    return true;
  }
  if (mode === false) {
    return false;
  }
  // A retired setup shell is `revoked` BY CONSTRUCTION — that is the only
  // status a `setup_failed` row can have (`deriveSetupFailedReason` returns
  // null for anything else). Excluding `revoked` wholesale therefore
  // guaranteed `lastRun === null` for exactly the rows whose verdict reads a
  // run: `deriveSetupFailedReason` inspects `lastRun.terminal_reason` to tell
  // our own restart apart from the owner's or the provider's failure, so the
  // "we restarted on you" addendum could never render on the Sources list. The
  // reader was correct and simply never handed the run it reads.
  //
  // Scoped deliberately to retired setup shells rather than to `revoked` at
  // large: an ordinary revoked connection has no verdict that consults a run,
  // so hydrating it would buy nothing and cost a run-history read per row.
  if (instance.status === "revoked") {
    return isRetiredSetupShell(instance);
  }
  // "singleton-active" controls legacy connector-wide fallback, not whether
  // exact connection-scoped evidence is allowed. `getLatestRunSummaryForConnection`
  // still refuses connector-wide fallback unless the connector has exactly one
  // active visible source, but skipping hydration here would also drop exact
  // `connector_instance_id` / browser-profile matches for multi-account
  // connectors and render them as indefinitely "checking". Drafts are also
  // hydrated so owner surfaces can reuse the same terminal setup disposition
  // without making a second lifecycle projection.
  // A paused source says on the list what its own page says, so it reads the same runs. A removed one reads only its
  // last successful run (see `hydrateLastSuccess`): no verdict of its own consults the others.
  return instance.status === "active" || instance.status === "draft" || instance.status === "paused";
}

function groupRetainedSizeRowsByInstance(
  rows: readonly RecordProjectionRow[]
): Map<string, readonly RecordProjectionRow[]> {
  const map = new Map<string, RecordProjectionRow[]>();
  for (const row of rows) {
    if (!row.connector_instance_id) {
      continue;
    }
    const bucket = map.get(row.connector_instance_id) ?? [];
    bucket.push(row);
    map.set(row.connector_instance_id, bucket);
  }
  return map;
}

function groupRetainedSizeRowsByConnector(
  rows: readonly RecordProjectionRow[]
): Map<string, readonly RecordProjectionRow[]> {
  const map = new Map<string, RecordProjectionRow[]>();
  for (const row of rows) {
    if (!row.connector_id) {
      continue;
    }
    const bucket = map.get(row.connector_id) ?? [];
    bucket.push(row);
    map.set(row.connector_id, bucket);
  }
  return map;
}

async function loadRetainedSizeProjectionSnapshot(): Promise<RetainedSizeProjectionSnapshot> {
  const [streamRows, connectionRows] = await Promise.all([
    listRetainedSizeStreams({}) as unknown as Promise<readonly RecordProjectionRow[]>,
    listRetainedSizeConnections({}) as unknown as Promise<readonly RetainedSizeConnectionProjectionRow[]>,
  ]);
  const connectionsByInstanceId = new Map<string, RetainedSizeConnectionProjectionRow>();
  for (const row of connectionRows) {
    if (row.connector_instance_id) {
      connectionsByInstanceId.set(row.connector_instance_id, row);
    }
  }
  return {
    connectionsByInstanceId,
    streamsByConnectorId: groupRetainedSizeRowsByConnector(streamRows),
    streamsByInstanceId: groupRetainedSizeRowsByInstance(streamRows),
  };
}

function buildRenderedVerdictForSummary(input: {
  /**
   * The connection's durable owner-stamped acknowledgement that some data is
   * permanently gone for an external reason, read verbatim off the instance's
   * `source_binding` by {@link readAcknowledgedLoss}. `null` when the writer
   * never stamped one — this projection NEVER infers an acknowledgement from a
   * connector id, an error string, or a run outcome.
   */
  readonly acknowledgedLoss: AcknowledgedLossRecord | null;
  readonly collectionReport: readonly CollectionReportEntry[];
  readonly attentionRecords: readonly AttentionRecord[];
  readonly connectionHealth: ConnectionHealthSnapshot;
  readonly freshness: Freshness;
  readonly hasRecoveredDetailGaps: boolean;
  readonly latestGapReasons: readonly LatestPendingGapReason[];
  readonly localDeviceBacked: boolean;
  /**
   * Durable last-successful-ingest evidence for a local-device connection
   * (`LocalDeviceProgress.last_ingest_at`), independent of the current
   * heartbeat/outbox status. Only ever used as a fallback when
   * `freshness.captured_at` is null — e.g. a stalled outbox blanks the
   * heartbeat-derived freshness anchor (honesty invariant: a stall must
   * never read as `fresh`), but the connection may still have collected
   * real data before the stall began. Without this fallback the freshness
   * annotation falsely implies data was NEVER collected. `null` for
   * scheduler-managed connections and local-device connections with no
   * trusted ingest evidence yet.
   */
  readonly localDeviceLastIngestAt: string | null;
  readonly manifestStreams: readonly VerdictManifestStreamLike[];
  readonly observedAt: string;
  readonly refreshPolicy: unknown;
  /**
   * Retained-record count, or `null` when no measurement stands behind it.
   * NEVER coerce an absent measurement to `0` here: the renderer distinguishes
   * the two, and only `null` reaches the honest "Retained-record count is
   * unavailable" / "Refresh to update." wording. A fabricated `0` renders as a
   * confident "Holding 0 records." over data the owner still holds.
   */
  readonly retainedRecords: number | null;
  readonly runtimeOk: boolean;
  readonly schedule: unknown;
}): RenderedVerdict {
  const refresh = buildRefreshEvidence(input.refreshPolicy);
  const schedule = normalizeScheduleEvidence(input.schedule);
  const mode = progressMode({
    hasRecoveredDetailGaps: input.hasRecoveredDetailGaps,
    localDeviceBacked: input.localDeviceBacked,
    refresh,
    schedule,
  });
  const progressEvidence = buildProgressEvidence({
    // The COVERAGE anchor, alongside the record anchor below. `freshness`
    // reaching this function is deliberately NOT proof-capped (see the note at
    // the `refineConnectionHealthWithCollectionReport` call site: only the
    // health projection ages against the proof anchor), so `lastRefreshedAt`
    // alone can read "today" while required-stream coverage was last proven
    // days ago. Passing the same anchor the Healthy gate uses lets the
    // owner-facing sentence age against the proof instead of the flattering
    // run time. `null` when nothing is proven complete — the renderer then
    // says nothing about proof age rather than inventing one.
    coverageProvenAt: oldestRequiredCompleteEvidenceAsOf(input.collectionReport),
    // `detailGaps.recovered` is a connector-wide all-time count-by-status, not a
    // per-run delta. Keep the exact count in owner-only detail; do not relabel it
    // as "last run" progress.
    gapsDrainedLastRun: null,
    lastRefreshedAt: input.freshness.captured_at ?? input.localDeviceLastIngestAt ?? null,
    mode,
    observedAt: input.observedAt,
    recordsCommittedLastRun: null,
    retainedRecords: input.retainedRecords,
  });
  const structuredAttention = selectAttentionEvidence({
    attentionRecords: input.attentionRecords,
    humanAttentionNeeded: false,
    lastErrorCode: null,
    nowIso: input.observedAt,
  });
  // Wave 10a (owner review, 2026-07-09): `reattach_schedule` (the
  // previously-declared-but-never-emitted "Resume schedule" action) is
  // emitted INSIDE `synthesizeConnectorVerdict`'s single synthesis pass —
  // never as a post-pass mutation — so `channel`/`forward_statement`/
  // `annotations`/`trace` are always derived from the SAME action set the
  // owner sees.
  const scheduleEvidence: ScheduleEvidence = {
    ...scheduleEligibility(input.schedule),
    automaticRetryAt: automaticRetryAt(input.schedule as ArmableSchedule | null, new Date(input.observedAt)),
    hasPriorSuccess: input.connectionHealth.last_success_at !== null,
    mode: scheduleModeFrom(scheduleApiShape(input.schedule)),
  };
  return synthesizeConnectorVerdict({
    acknowledgedLoss: input.acknowledgedLoss,
    attention: structuredAttention,
    manifestStreams: input.manifestStreams,
    latestGapReasons: input.latestGapReasons,
    progress: progressEvidence,
    refresh,
    report: input.collectionReport,
    runtimeOk: input.runtimeOk,
    scheduleEvidence,
    snapshot: input.connectionHealth,
  });
}

/** The controller projects both the manifest policy and explicit consent into this field. */
function scheduleEligibility(schedule: unknown): Pick<ConnectionScheduleEvidence, "eligible"> {
  if (!schedule || typeof schedule !== "object" || !("ineligibility_reason" in schedule)) return {};
  return { eligible: schedule.ineligibility_reason === null };
}

function normalizeScheduleEvidence(schedule: unknown): ConnectionScheduleEvidence | null {
  if (!schedule || typeof schedule !== "object" || !("enabled" in schedule)) {
    return null;
  }
  return { enabled: Boolean(schedule.enabled), ...scheduleEligibility(schedule) };
}

/**
 * Narrow the opaque `schedule: unknown` boundary to the real `ScheduleApi`
 * field `scheduleModeFrom` (`owner-state.ts`) needs, without pretending the
 * caller has more evidence than it does. `null`/malformed input narrows to
 * `null` (manual — no schedule row), matching `scheduleModeFrom`'s own
 * "no schedule row" branch.
 *
 * Deliberately does NOT read `effective_mode`: `computeEffectiveMode`
 * (`controller.ts:1685-1696`) collapses operator-disabled and
 * system-ineligible-but-armed into the same `"paused"` value and never
 * returns `"manual"`, so it cannot serve as the owner-pause authority. The
 * row's own `enabled` flag is (see `scheduleModeFrom`'s doc comment).
 */
function scheduleApiShape(schedule: unknown): { readonly enabled: boolean } | null {
  if (!schedule || typeof schedule !== "object") {
    return null;
  }
  const row = schedule as { enabled?: unknown };
  if (typeof row.enabled !== "boolean") {
    return null;
  }
  return { enabled: row.enabled };
}

/** How long a save may stall before a sync stops: the sooner of the storage hold limit and the saving wait's 20 minutes. */
function savingStalledAfterMs(): number {
  return Math.min(connectorInstanceWriteHoldLimitMs(), DEFAULT_INGEST_MAX_BUSY_WAIT_MS);
}

interface ConnectorSummarySynthesisInput {
  readonly leftOutStreams: ReadonlySet<string>;
  readonly historyImport: ConnectorSummary["history_import"];
  readonly requestedDeletions: RequestedDeletionNotice | null;
  readonly savingChainSpent: boolean;
  readonly savingResumeTries: number | null;
  readonly liveCounts: readonly StreamLiveCount[] | null;
  readonly scheduledFailureStreak: number | null;
  /** When the current scheduled failure streak began, and the run it ends at; `null` when there is no streak. */
  readonly scheduledFailureStreakSince: string | null;
  readonly scheduledFailureStreakLatestRunId: string | null;
  readonly acquisitionCoverage: Awaited<ReturnType<typeof getAcquisitionCoverageSummary>>;
  readonly activeRun: ActiveRunRecord | null;
  readonly attention: Awaited<ReturnType<typeof getConnectorAttentionProjection>>;
  readonly collectionRate: Awaited<ReturnType<typeof readLatestCollectionRateForRun>>;
  readonly connectorId: string;
  /** Pre-resolved by the caller; see `ConnectorSummary.connector_implementation`. */
  readonly connectorImplementation: ConnectorImplementationSummary | null;
  readonly connectorInstanceId: string;
  /** Pre-resolved by the caller; see `ConnectorSummary.manual_start`. */
  readonly manualStart: ManualStartAdmission | null;
  /** Current owner boundary; null if the state read failed. */
  readonly declaredLocalCollectionScope: string | null;
  /** The connection's collection-revision fence; null off the local device path or when that read failed. */
  readonly localRevisionFence: LocalCoverageRevisionFence | null;
  /**
   * Provider coverage-horizon/provenance disclosures for this connection,
   * pre-fetched by the caller via `ConnectorCoverageHorizonStore` (kept out
   * of this function so it stays a pure projection over already-resolved
   * inputs, matching {@link credential}). Empty when no horizon has ever
   * been confirmed for this connection — never fabricated, never inferred
   * here. See `runtime/coverage-horizon.ts` and
   * `openspec/changes/add-coverage-horizon-and-actionability-banner/design.md`.
   */
  readonly coverageHorizons: readonly ConnectionCoverageHorizon[];
  /** Durable runtime-observed sign-in proof for this connection, pre-fetched by the caller; `null` when none. */
  readonly browserSurfaceRepair: BrowserSurfaceRepairContext | null;
  /**
   * Durable stored-credential presence evidence for this connection, pre-
   * fetched by the caller (kept out of this function so it stays a pure
   * projection over already-resolved inputs; see
   * {@link projectConnectorSummaryForInstance}). `null` for connectors that
   * cannot store a static-secret credential, or when the store was not
   * consulted.
   */
  readonly credential: ConnectionCredentialEvidence | null;
  readonly detailGaps: Awaited<ReturnType<typeof getConnectorDetailGapProjection>>;
  readonly ephemeralBrowserRuntime: EphemeralBrowserRuntimeProjection | null;
  /**
   * The maintained connector-summary evidence row for THIS connection, read
   * AFTER the central observation barrier reconciled it, or `null` when the
   * barrier could not produce one (evidence-read failure). Canonical
   * `records`-authority stream_records/total_records/retained_bytes and the
   * orthogonal manifest_declaration/record_snapshot/terminal_facts
   * component states. Spec: openspec/changes/reconcile-active-summary-evidence.
   */
  readonly evidence: ConnectorSummaryEvidenceRow | null;
  /**
   * `true` when `evidence` is `null` because the batched evidence read
   * itself failed, not because no row exists yet. Feeds a distinct
   * `summary_evidence_read_failed` reason code (design.md task 5.4).
   */
  readonly evidenceReadFailed: boolean;
  readonly instance: ConnectorInstanceRow;
  readonly lastRun: ConnectorRunSummary | null;
  readonly lastSuccessfulRun: ConnectorRunSummary | null;
  /**
   * Health/failure classification authority (P1-1): the newest TERMINAL run
   * for this connection, read via
   * `getLatestSettledRunHistoryForProductByConnectionId`/
   * `listLatestSettledRunHistoryForProductByConnectionIds`
   * (scheduler-store.ts) — distinct from {@link lastRun}, which may be a
   * still-active retry that has not settled.
   */
  readonly latestSettledRun: ConnectorRunSummary | null;
  /**
   * Durable per-stream latest-attempt evidence for THIS connection from the
   * connector-summary read model, or `null` when none exists. Connection-
   * scoped by construction (keyed by connector_instance_id upstream).
   */
  readonly latestStreamFacts: ReadonlyMap<string, LatestStreamFactRecord> | null;
  readonly live: RecordProjection;
  readonly manifest: ConnectorManifest;
  /**
   * The parse-layer manifest-declaration result (see
   * `resolveSummaryManifest`), authoritative over the evidence engine's own
   * `manifest_declaration` when it says `unavailable` — a malformed
   * manifest is known at parse time, before the observation barrier's
   * per-connection manifest-fingerprint comparison necessarily ran.
   */
  readonly manifestDeclaration: { readonly state: "current" | "unavailable"; readonly reasonCode: string | null };
  readonly nowIso: string;
  readonly outbox: Awaited<ReturnType<typeof getConnectorOutboxAxis>>;
  readonly refreshPolicy: ReturnType<typeof extractRefreshPolicy>;
  readonly remoteSurface: Awaited<ReturnType<typeof getConnectorBrowserSurfaceProjection>>;
  readonly runtimeOk: boolean;
  readonly schedule: Awaited<ReturnType<typeof getScheduleFrom>>;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
export function sourceWorkForFailure(input: { run: ConnectorRunSummary | null; schedule: unknown; streak: number | null; nowIso: string; fallback: SourceWorkGroup }): SourceWorkGroup {
  const { run, fallback } = input;
  if (!run || run.status !== "failed" || !["system_issue", "none", "not_measured"].includes(fallback)) return fallback;
  // The cause that words the source's row also decides its group. Only pages read this value; no retry, schedule or alert does.
  const cause = resolveSyncCause({ reason: run.failure_reason ?? run.terminal_reason, connector_error: run.connector_error }, "Source");
  if (cause.needsPerson) return "needs_owner";
  if (cause.known) return fallback;
  const schedule = input.schedule as { enabled?: boolean; effective_mode?: string; human_attention_needed?: boolean; ineligibility_reason?: string | null } | null;
  // "Scheduled" means the row is armed for automatic runs. Whether the next
  // check is due or overdue does not change that; the scheduler still retries.
  const scheduled = schedule?.enabled === true && schedule.effective_mode === "automatic" && !schedule.human_attention_needed && !schedule.ineligibility_reason;
  return !scheduled || (input.streak ?? 0) >= 3 ? "needs_owner" : "system_issue";
}

function synthesizeConnectorSummary(input: ConnectorSummarySynthesisInput): ConnectorSummary {
  const {
    acquisitionCoverage,
    activeRun,
    attention,
    collectionRate,
    connectorId,
    connectorInstanceId,
    credential,
    evidence,
    evidenceReadFailed,
    ephemeralBrowserRuntime,
    instance,
    lastRun,
    lastSuccessfulRun,
    latestSettledRun,
    latestStreamFacts,
    live,
    manifest,
    manifestDeclaration,
    nowIso,
    outbox,
    refreshPolicy,
    remoteSurface,
    runtimeOk,
    schedule,
  } = input;
  const { leftOutStreams } = input;
  const detailGaps = withoutLeftOutDetails(input.detailGaps, leftOutStreams);
  // Health, report and verdict ask what is owed. A stream the owner left out is not.
  const owedStreams = withLeftOutNotRequired(manifest.streams ?? [], leftOutStreams);
  const localDeviceBacked = isLocalDeviceConnection(instance);
  // See the matching comment in `projectConnectorSummaryConnectionHealth`: a
  // local device's run evidence is quarantined as foreign/historical unless
  // the row proves it is this connection's own scheduler-managed run. This
  // keeps historical rows readable after placement admission blocks new ones.
  const isOwnScopedRun = (run: ConnectorRunSummary | null): boolean => !localDeviceBacked || isSchedulerOwnedRun(run);
  const authoritativeActiveRun = localDeviceBacked ? null : activeRun;
  const authoritativeCollectionRate = localDeviceBacked ? null : collectionRate;
  const authoritativeEphemeralBrowserRuntime = localDeviceBacked ? null : ephemeralBrowserRuntime;
  const authoritativeLastRun = isOwnScopedRun(lastRun) ? lastRun : null;
  const authoritativeLastSuccessfulRun = isOwnScopedRun(lastSuccessfulRun) ? lastSuccessfulRun : null;
  const fallbackSettledRun = latestSettledRun ?? fallbackLatestSettledRun(lastRun, lastSuccessfulRun);
  const authoritativeLatestSettledRun = isOwnScopedRun(fallbackSettledRun) ? fallbackSettledRun : null;
  const localCollectorRelease = localDeviceBacked ? readLocalCollectorRelease(connectorId) : null;
  // The proof is the terminal run the run-order marker names. Fenced here,
  // once, so every reader of `terminalCoverage` below (the collection report,
  // the artifact binding) and the as-of sees the same decision. A scope or
  // manifest change between the fence read and this projection leaves no proof.
  const proofRun =
    localDeviceBacked &&
    proofBoundaryIsCoherent(
      input.localRevisionFence,
      input.declaredLocalCollectionScope,
      evidence?.manifest_generation ?? null,
      manifest
    )
      ? localProofRun(input.localRevisionFence, connectorInstanceId)
      : null;
  const fencedTerminal = localDeviceBacked
    ? fenceTerminalCoverageProof(
        terminalCoverageByStream(
          proofRun?.run ?? null,
          manifest,
          input.declaredLocalCollectionScope,
          input.localRevisionFence?.boundary.manifestGeneration ?? null,
          localCollectorRelease?.artifactDigest ?? null,
          localCollectorRelease ? fingerprintDeviceAttemptManifest(localCollectorRelease.manifest) : null
        ),
        proofRun,
        input.localRevisionFence,
        fallbackSettledRun
      )
    : null;
  const terminalCoverage = fencedTerminal?.coverage ?? null;
  const coverageAsOf = fencedTerminal?.asOf ?? null;
  const authoritativeLatestStreamFacts = localDeviceBacked ? null : latestStreamFacts;
  const terminalSetupDisposition =
    instance.status === "draft" && authoritativeLastRun
      ? classifyTerminalSetupDisposition({
          collectionFacts: authoritativeLastRun.collection_facts,
          manifestStreams: owedStreams.map((stream) => ({
            name: stream.name,
            ...(stream.required === undefined ? {} : { required: stream.required }),
          })),
          recordsEmitted: authoritativeLastRun.records_emitted,
          reportedRecordsEmitted: authoritativeLastRun.reported_records_emitted,
          status: authoritativeLastRun.status,
          yieldCountsPresent: authoritativeLastRun.yield_counts_present,
        })
      : null;
  const healthRemoteSurface = connectionHealthRemoteSurface({
    remoteSurface,
    runtime: authoritativeEphemeralBrowserRuntime,
  });
  const browserSessionRepairCapable = connectionHasBrowserSessionRepairCapability(instance, manifest);
  const localDeviceProgress = localDeviceBacked ? projectLocalDeviceProgress(outbox.heartbeats, nowIso) : null;
  // Push-mode freshness is device-progress based. An idle, healthy heartbeat
  // proves current collection; an active outbox proves the collector is checking
  // in and draining. Stalled/unknown outboxes remain load-bearing and do not get
  // greened by heartbeat freshness.
  const freshnessHeartbeatAt = localDeviceFreshnessHeartbeatAt(
    localDeviceProgress,
    outbox,
    evidence?.manifest_generation ?? null,
    nowIso
  );
  const freshness = buildConnectorFreshness({
    lastHeartbeatAt: freshnessHeartbeatAt,
    lastRun: authoritativeLastRun,
    lastSuccessfulRun: authoritativeLastSuccessfulRun,
    latestSettledRun: authoritativeLatestSettledRun,
    live,
    refreshPolicy,
  });
  const healthInput: Parameters<typeof projectConnectorSummaryConnectionHealth>[0] = {
    // A real terminal run — `authoritativeLastSuccessfulRun` present with a
    // `finished_at` timestamp — is positive receipt evidence this specific
    // import actually finished ingesting something. `source_kind === "manual"`
    // alone is NOT that evidence: a manual connection that has never run is
    // not "complete," it has simply not run yet. See the ruling recorded in
    // openspec/changes/add-coverage-horizon-and-actionability-banner/design.md.
    acquisitionReceiptProven:
      instance.sourceKind === "manual" &&
      authoritativeLastSuccessfulRun !== null &&
      authoritativeLastSuccessfulRun.finished_at !== null,
    activeRun: authoritativeActiveRun,
    attentionRecords: attention.records,
    // A file-import connector contacts no provider, so `CredentialsValid` has
    // no referent for it and must read `not_applicable`, not an indefinite
    // `unknown`. Derived from the manifest declaration, never from a missing
    // credential row.
    authenticates: connectionAuthenticatesToProvider(manifest),
    browserSessionRepairCapable,
    browserSurfaceRepair: input.browserSurfaceRepair,
    collectionRate: authoritativeCollectionRate,
    coverageHorizons: input.coverageHorizons,
    credential,
    ephemeralBrowserRuntime: authoritativeEphemeralBrowserRuntime,
    freshness,
    // `manual` is a CHECK-constrained, immutable source_kind written once at
    // creation (ref-manual-upload-draft-connection.ts) — a durable fact about
    // what this connection IS, never an inference from a missing run. A
    // one-time import has no future capture to age, so freshness does not
    // apply; see design-notes/source-state-truth-2026-08-18.md. This is
    // deliberately independent of `acquisitionReceiptProven` above — see
    // `ConnectionAcquisitionEvidence` in connection-health.ts.
    freshnessNotApplicable: instance.sourceKind === "manual",
    lastRun: authoritativeLastRun,
    lastSuccessfulRun: authoritativeLastSuccessfulRun,
    latestSettledRun: authoritativeLatestSettledRun,
    localDeviceBacked,
    manifestStreams: owedStreams,
    nowIso,
    // `counts` is the same trusted-row rollup `localDeviceProgress` already
    // carries. Passing it lets the rendered dead-letter remediation SIZE the
    // backlog instead of describing it as an unbounded "records"; it feeds no
    // classification step. Scheduler-managed connections have no local-device
    // progress, so they pass `null` and keep the uncounted wording.
    outbox: { axis: outbox.axis, cause: outbox.cause, counts: localDeviceProgress?.outbox_counts ?? null },
    pendingDetailGaps: detailGaps.gaps,
    pendingDetailGapsReadLimit: detailGaps.readLimit,
    pendingDetailGapsRecovered: detailGaps.recovered,
    pendingDetailGapsTerminal: detailGaps.terminal,
    pendingDetailGapsUnreliable: detailGaps.unreliable,
    refreshPolicy,
    remoteSurface: healthRemoteSurface.evidence,
    schedule: localDeviceBacked ? null : schedule,
    unknownArtifactBinding: terminalCoverage?.bindingReason ?? null,
    unreliableSources: combineUnreliableSources(
      detailGaps.unreliable,
      outbox.unreliable,
      attention.unreliable,
      healthRemoteSurface.unreliable,
      evidenceUnreliableSources(evidence, evidenceReadFailed)
    ),
  };
  const initialConnectionHealth = projectConnectorSummaryConnectionHealth(healthInput);
  const connectorDisplayName = dataSourceServiceName(manifest, connectorId);
  const wholeCollectionReport = projectCollectionReport({
    connectionHealth: initialConnectionHealth,
    lastRun: authoritativeLastRun,
    lastSuccessfulRun: authoritativeLastSuccessfulRun,
    latestSettledRun: authoritativeLatestSettledRun,
    latestStreamFacts: authoritativeLatestStreamFacts,
    localDeviceBacked,
    manifestStreams: owedStreams,
    pendingDetailGaps: detailGaps.gaps,
    pendingDetailGapsReadLimit: detailGaps.readLimit,
    refreshPolicy,
    requiredCoverageEvidenceAuthoritative: requiredCoverageEvidenceIsAuthoritative(evidence, {
      axis: outbox.axis,
      localDeviceBacked,
    }),
    schedule: localDeviceBacked ? null : normalizeScheduleEvidence(schedule),
    terminalDetailGapsByStream: detailGaps.terminalByStream,
    terminalGapEvidence: detailGaps.terminalGapEvidence,
    openGapCounts: detailGaps.openGapCounts,
    distinctWaitingGaps: "distinctWaitingGaps" in detailGaps ? detailGaps.distinctWaitingGaps ?? null : null,
  });
  const baseCollectionReport = wholeCollectionReport.filter((entry) => !leftOutStreams.has(entry.stream));
  const collectionReport = terminalCoverage
    ? baseCollectionReport.map((entry) => {
        const condition = terminalCoverage.conditions.get(entry.stream);
        if (!condition) {
          return entry;
        }
        const entryDegrades = ["terminal_gap", "retryable_gap", "gaps", "partial"].includes(entry.coverage_condition);
        const coverageCondition = entryDegrades ? entry.coverage_condition : condition;
        // The connector's report is shown as a report. A worse condition from
        // the run's own gap evidence still names the problem instead.
        const reportedCollected = !entryDegrades && terminalCoverage.reported.has(entry.stream);
        return {
          ...entry,
          checkpoint: "committed",
          coverage_condition: coverageCondition,
          ...(reportedCollected ? { coverage_reported_collected: true } : {}),
          evidence_as_of: proofRun?.run.last_at ?? null,
          forward_disposition: deriveForwardDisposition({
            attentionOpen: initialConnectionHealth.axes.attention !== "none",
            coverage: coverageCondition,
            ...(reportedCollected ? { reportedCollected: true } : {}),
            freshness: initialConnectionHealth.axes.freshness,
            gapRetryable: false,
            refresh: buildRefreshEvidence(refreshPolicy),
            schedule: null,
            unfillableAccounted: false,
          }),
        };
      })
    : baseCollectionReport;
  // `refineConnectionHealthWithCollectionReport` owns both report-derived
  // overrides: the required-unknown coverage refusal and the proof-age
  // freshness anchor (oldest required-stream proof). The owner-facing
  // `freshness` payload field keeps reporting record recency; only the
  // health projection ages against the proof anchor.
  // A local-device connection is never lifted to complete by its streams alone:
  // "complete" there is a fact about one proof run, so it needs the as-of.
  const connectionHealth = refineConnectionHealthWithCollectionReport(
    healthInput,
    initialConnectionHealth,
    collectionReport,
    { promoteToComplete: !localDeviceBacked || coverageAsOf !== null }
  );
  const recoveredCount = detailGaps.recovered;
  // A non-current `record_snapshot` means the stored counts predate a failure,
  // so they must never read as an authoritative exact count. Resolved here
  // because both the rendered verdict below and the `total_records` projection
  // further down gate on the same fact.
  const recordSnapshotCurrent = evidence ? evidence.record_snapshot.state === "current" : false;
  const lastDeviceRun = lastSuccessfulRun?.actor_type === LOCAL_DEVICE_ACTOR_TYPE
    ? lastSuccessfulRun.finished_at ?? lastSuccessfulRun.last_at
    : null;
  const lastDeviceRecord = recordSnapshotCurrent && evidence?.manifest_declaration.state === "current"
    ? evidence.last_record_updated_at
    : null;
  const lastDeviceSync = lastDeviceRecord && (!lastDeviceRun || lastDeviceRecord > lastDeviceRun)
    ? lastDeviceRecord
    : lastDeviceRun;
  const declaredDeviceKinds = deviceKindNames(instance, manifest);
  const { liveCounts } = input;
  const liveTotal = liveCounts?.reduce((sum, entry) => sum + entry.liveCount, 0) ?? null;
  const measuredOlderKinds = liveCounts?.map(({ stream, liveCount }) => ({ stream, record_count: liveCount }));
  const recordsRenamed = recordsRenamedNotice(attention.records);
  const olderRecordKinds = declaredDeviceKinds
    ? (measuredOlderKinds ?? (recordSnapshotCurrent && evidence
      ? evidence.stream_records
      : projectStreamRecordSummaries(live.byStream)))
      .flatMap(({ stream, record_count }) => record_count && record_count > 0 && !declaredDeviceKinds.has(stream)
        ? [{ stream, record_count }]
        : [])
    : [];
  // The retained-size projection (`live.totalRecords`) is a SPARSE, separately
  // maintained rollup: a connection it has never measured has no
  // `retained_size_stream`/`retained_size_connection` rows at all, and summing
  // zero rows yields `0` — indistinguishable, at that layer, from a connection
  // that genuinely holds nothing. Two paused manual file-import connections
  // (google-maps, whatsapp) held 250,000 and 120,000 records with no
  // retained-size rows, so the sparse sum reported `0` and the owner was told
  // "Holding 0 records." about data they still had.
  //
  // The maintained evidence row is the authoritative count for this connection
  // (`total_records`, counted from the canonical `records` read), and its
  // `record_snapshot` state says whether that count is still trustworthy. Use
  // it when it is current; otherwise make NO claim rather than a false zero.
  // `retainedRecordsForVerdict` is `null` exactly when nothing measured stands
  // behind a count — the renderer already turns that into honest "unavailable"
  // wording.
  const ownerLiveStreamRecords = evidence ? [] : ownerStreamRecords(
    instance,
    manifest,
    projectStreamRecordSummariesWithDeclaredZeros(live.byStream, manifest.streams, live.retainedSizeReliable)
  );
  const ownerLiveTotalRecords = localDeviceBacked && manifest.streams
    ? ownerLiveStreamRecords.reduce((count, kind) => count + (kind.record_count ?? 0), 0)
    : live.totalRecords;
  const retainedRecordsForVerdict: number | null = liveTotal ?? (evidence
    ? // biome-ignore lint/style/noNestedTernary: Mirrors the protocol's compact value selection contract used throughout this projection.
      recordSnapshotCurrent
      ? evidence.total_records
      : null
    : liveRetainedRecordsOrNull({ ...live, totalRecords: ownerLiveTotalRecords }));
  const builtRenderedVerdict = buildRenderedVerdictForSummary({
    // Read exactly as the writer stamped it (owner ruling 2026-08-22, the same
    // discipline as `deriveSetupFailedReason` below): if no record exists this
    // is `null` and the verdict is byte-identical to its prior output.
    acknowledgedLoss: readAcknowledgedLoss(instance.sourceBinding),
    attentionRecords: attention.records,
    collectionReport,
    connectionHealth,
    freshness,
    hasRecoveredDetailGaps: recoveredCount !== null && recoveredCount > 0,
    latestGapReasons: detailGaps.latestGapReasons,
    localDeviceBacked,
    localDeviceLastIngestAt: localDeviceProgress?.last_ingest_at ?? null,
    manifestStreams: owedStreams as readonly VerdictManifestStreamLike[],
    observedAt: nowIso,
    refreshPolicy,
    retainedRecords: retainedRecordsForVerdict,
    runtimeOk,
    schedule: localDeviceBacked ? null : schedule,
  });
  const sourceVisibility = deriveSourceVisibility(instance);
  const renderedVerdict = archiveRenderedVerdict(
    builtRenderedVerdict,
    sourceVisibility,
    sourceVisibility === "setup_failed" ? deriveSetupFailedReason(instance, authoritativeLastRun) : null
  );
  // Owner review, 2026-07-09: reuse `coverageClassifyingRun` — the SAME
  // classifying run health/coverage already resolved to — so an
  // owner-cancelled `lastRun` is excluded exactly like the health/coverage
  // projection, never labeled `latest_terminal_run`/frozen using its own
  // timestamp when the rendered verdict actually came from
  // `lastSuccessfulRun`. `freshness.captured_at` is genuinely nullable; with
  // no classifying run and no freshness proof, `source` is `"none"` and
  // `as_of` is `null` — never fabricated from projection read time (design
  // gate #4).
  const causalEvidence = ownerStateCausalEvidenceFrom(
    classifiedRunForOwnerState(authoritativeLastRun, authoritativeLastSuccessfulRun, authoritativeLatestSettledRun),
    freshness.captured_at ?? null
  );
  const ownerStateEvidence: OwnerStateEvidence = activeRun
    ? {
        as_of: activeRun.started_at,
        lifecycle: { status: instance.status },
        progress: { active: true },
        schedule_mode: scheduleModeFrom(scheduleApiShape(localDeviceBacked ? null : schedule)),
        source: "active_progress",
      }
    : {
        as_of: causalEvidence.as_of,
        lifecycle: { status: instance.status },
        progress: { active: false },
        schedule_mode: scheduleModeFrom(scheduleApiShape(localDeviceBacked ? null : schedule)),
        source: causalEvidence.source,
      };
  const ownerState = deriveOwnerState(renderedVerdict, connectionHealth, ownerStateEvidence);
  // Canonical-authority override (design.md "Authorities"): when the
  // observation barrier produced an evidence row, its stream_records/
  // total_records/retained_bytes — sourced from canonical `records WHERE
  // deleted = false` and clean retained-size rows only — supersede the
  // legacy live-projection derivation below. `evidence: null` (barrier
  // read failure) falls back to the live projection rather than fabricating
  // zeros; `ProjectionReliable` above already carries the failure signal via
  // `evidenceUnreliableSources`, so connection_health still reports unknown.
  //
  // `record_snapshot.state !== "current"` (repair failed, or the row is
  // durably marked stale/failed by discovery — see `evidenceUnreliableSources`)
  // means the maintained `stream_records_json` predates the failure: the
  // checkpoint may have already moved past what it reflects. Sol P2.3: a
  // stale row's stream entries must NOT keep reading `known`/`known_zero`
  // (an exact-count claim) once the component backing that count is no
  // longer current — spec.md's `stale` count state exists exactly for this
  // ("prior count may be retained after its checkpoint moved or repair
  // failed"), so the ORIGINAL count is kept as a non-authoritative hint
  // while `count_state` itself is corrected to `stale`. A stream that was
  // already `unobserved`/`stale`/`unknown` (never had a trustworthy count
  // to begin with) is left as-is — this only downgrades a component that
  // WAS trustworthy (`known`/`known_zero`) and no longer is.
  // A `known_zero` that survives the staleness downgrade still owes a SECOND,
  // independent test. `count_state` is computed once at write time and then
  // served verbatim from `stream_records_json`, and a row whose checkpoint and
  // total have not moved is never reclassified for repair — so a `known_zero`
  // written before positive proof was required stays on the wire indefinitely,
  // on a row that reads perfectly `current`. Ruling R2: checkpoint commitment
  // alone never proves coverage, and the converse prohibition is the one at
  // stake here — a stream with no evidence at all must present as
  // `unobserved`, never as a proven exact zero.
  //
  // TWO independent proof channels are honoured, and either suffices:
  //
  //   1. RECORD-SIDE: a record-source checkpoint entry, which exists only once
  //      ingest allocated a version for the stream. This is the write path's
  //      own proof, and it is a canonical fact about the records rather than a
  //      cursor bookmark — an observed-then-emptied stream is a real zero even
  //      on a connection that never measured collection coverage.
  //   2. RUN-SIDE: positive coverage evidence in the run's own facts, judged by
  //      the shared contract invariant.
  //
  // Requiring BOTH would withdraw genuinely proven zeros; requiring neither is
  // the defect. A stream that satisfies neither has nothing behind its claim.
  //
  // Only `known_zero` is re-tested. A `known` count is a positive measurement
  // that stands on its own (records were counted); coverage evidence bounds
  // whether a stream was fully seen, which is a claim only an exact-ZERO
  // assertion depends on. Re-testing `known` here would downgrade real counts
  // for want of a denominator they never needed.
  const manifestStreamsByName = new Map((manifest.streams ?? []).map((stream) => [stream.name, stream]));
  const { streams: storedStreamRecords, retainsZeroProof, totalState: storedTotalState } =
    projectStoredRecordCounts(evidence, manifest, instance);
  const recordCountsCurrent = evidence ? recordCountsAreCurrent(evidence) : false;
  const previousStreamRecords: readonly StreamRecordSummary[] = storedStreamRecords
    ? storedStreamRecords.map((entry) => ({
        count_state: downgradePersistedCountState({
          countState: entry.count_state,
          recordCount: entry.record_count,
          recordSnapshotCurrent: recordCountsCurrent,
          retainsZeroProof,
          stream: entry.stream,
        }),
        declaration_state: entry.declaration_state,
        last_updated: null,
        record_count: entry.record_count,
        retained_record_count: entry.retained_record_count,
        stream: entry.stream,
      }))
    : ownerLiveStreamRecords;
  const countsByStream = liveCounts === null ? null : new Map(liveCounts.map(({ stream, liveCount }) => [stream, liveCount]));
  // A seeded connection's counts are exact now; a stream holding records the
  // evidence row has not listed yet is added so the streams sum to the total.
  const streamRecords = countsByStream === null
    ? previousStreamRecords
    : [
        ...previousStreamRecords.map((entry) => {
          const count = countsByStream.get(entry.stream) ?? 0;
          return { ...entry, count_state: liveStreamCountState(count, entry.stream, retainsZeroProof), record_count: count };
        }),
        ...ownerStreamRecords(
          instance,
          manifest,
          (liveCounts ?? []).filter(({ stream }) => !previousStreamRecords.some((entry) => entry.stream === stream))
        ).map(({ stream, liveCount }): StreamRecordSummary => ({
          count_state: "known",
          declaration_state: manifestStreamsByName.has(stream) ? "declared" : "unexpected",
          last_updated: null,
          record_count: liveCount,
          retained_record_count: null,
          stream,
        })),
      ];
  const totalRecords = liveTotal ?? (evidence ? evidence.total_records : ownerLiveTotalRecords);
  const totalRecordsState = liveTotal === null
    ? storedTotalState
    : aggregateCountState(streamRecords, totalRecords);
  const retainedBytes = evidence ? evidence.retained_bytes : live.retainedBytes;
  let totalRetainedBytes: number | null;
  if (evidence) {
    totalRetainedBytes = evidence.total_retained_bytes;
  } else if (live.retainedBytes) {
    totalRetainedBytes = live.retainedBytes.total_bytes;
  } else {
    totalRetainedBytes = null;
  }
  return {
    acquisition_coverage: acquisitionCoverage,
    auto_enroll_skip_reason: recordedAutoEnrollSkipReason(instance),
    collection_report: collectionReport,
    connection_health: { ...connectionHealth, coverage_as_of: coverageAsOf },
    connection_id: connectorInstanceId,
    connection_added_at: instance.createdAt ?? null,
    connection_account_identity: staticSecretVerifiedIdentityFromBinding(instance.sourceBinding),
    connector_display_name: connectorDisplayName,
    connector_id: connectorId,
    connector_implementation: input.connectorImplementation,
    manual_start: input.manualStart,
    connector_instance_id: connectorInstanceId,
    // Read from `ConnectorCoverageHorizonStore` by the caller
    // (`projectConnectorSummaryForInstance`/`loadPageProductEvidence`) and
    // passed straight through — empty only when no horizon has ever been
    // confirmed for this connection. See `ConnectorSummary.coverage_horizons`'s
    // doc comment.
    coverage_as_of: coverageAsOf,
    coverage_horizons: input.coverageHorizons,
    // B8: a source's label must identify WHICH source it is — the device for a
    // device-backed source, the account for an account-backed one. Derived,
    // never stored.
    display_name: projectedConnectionDisplayName({
      connectorDisplayName,
      sourceBinding: instance.sourceBinding,
      sourceKind: instance.sourceKind,
      storedDisplayName: instance.displayName,
    }),
    freshness,
    ...(localDeviceBacked ? {
      last_device_sync_at: lastDeviceSync,
    } : {}),
    last_run: authoritativeLastRun,
    last_successful_run: authoritativeLastSuccessfulRun,
    ...(olderRecordKinds.length ? { older_record_kinds: olderRecordKinds } : {}),
    ...(recordsRenamed ? { records_renamed: recordsRenamed } : {}),
    scheduled_failure_streak: input.scheduledFailureStreak,
    ...(input.requestedDeletions ? { requested_deletions: input.requestedDeletions } : {}),
    ...(input.historyImport ? { history_import: input.historyImport } : {}),
    saving_resume_tries: input.savingResumeTries,
    saving_chain_spent: input.savingChainSpent,
    saving_stalled_after_ms: input.savingResumeTries === null ? null : savingStalledAfterMs(),
    // The streak dates the need only when it is the streak behind it: the newest settled run is the streak's own last
    // failure. A later manual run (a success that ended the need, or a separate failure) is not part of the streak.
    scheduled_failure_streak_since:
      input.scheduledFailureStreakSince !== null && authoritativeLatestSettledRun?.run_id === input.scheduledFailureStreakLatestRunId
        ? input.scheduledFailureStreakSince
        : null,
    local_device_progress: localDeviceProgress,
    // The parse-layer result is authoritative when it says `unavailable`:
    // it is known at parse time, independent of whether the observation
    // barrier's per-connection evidence row exists yet. Only when parsing
    // succeeded does the maintained evidence row's own
    // manifest_declaration (or its `unavailable`-on-no-evidence fallback)
    // apply.
    manifest_declaration:
      manifestDeclaration.state === "unavailable"
        ? { as_of: null, reason_code: manifestDeclaration.reasonCode, state: "unavailable" }
        : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
          evidence
          ? evidence.manifest_declaration
          : { as_of: null, reason_code: "summary_evidence_unavailable", state: "unavailable" },
    manifest_version: manifest.version || null,
    ...(leftOutStreams.size > 0 ? { left_out_streams: [...leftOutStreams].sort() } : {}),
    next_action: connectionHealth.next_action,
    owner_state: ownerState,
    record_snapshot: evidence
      ? evidence.record_snapshot
      : { as_of: null, reason_code: "summary_evidence_unavailable", state: "unobserved" },
    refresh_policy: refreshPolicy,
    rendered_verdict: renderedVerdict,
    retained_bytes: retainedBytes,
    retained_bytes_evidence: evidence
      ? evidence.retained_bytes_evidence
      : { as_of: null, reason_code: "summary_evidence_unavailable", state: "unobserved" },
    revoked_at: instance.revokedAt ?? null,
    schedule: localDeviceBacked ? null : schedule,
    source_binding_kind: connectionBindingKind(instance),
    sign_in_returns_to_this_connection: signInReturnsToConnection(instance.sourceBinding, manifest),
    credential_kind: connectionBindingKind(instance) === "static_secret" ? expectedStaticSecretCredentialKind(instance.connectorId, manifest) : null,
    source_kind: instance.sourceKind,
    source_visibility: sourceVisibility,
    source_work: sourceWorkForFailure({ run: authoritativeLastRun, schedule: localDeviceBacked ? null : schedule, streak: input.scheduledFailureStreak, nowIso, fallback: sourceWorkGroupFromOwnerState(ownerState.resolver) }),
    status: instance.status,
    stream_count: liveCounts?.length ?? (evidence ? evidence.stream_count : streamRecords.length),
    stream_records: streamRecords,
    streams: (manifest.streams || []).map((stream) => stream.name),
    terminal_facts: evidence
      ? evidence.terminal_facts
      : { as_of: null, event_seq: null, reason_code: "summary_evidence_unavailable", state: "unobserved" },
    terminal_setup_disposition: terminalSetupDisposition,
    total_records: totalRecords,
    total_records_state: totalRecordsState,
    total_retained_bytes: totalRetainedBytes,
  };
}

// Non-secret credential-store metadata shape read by `getMetadata` (see
// `stores/connector-instance-credential-store.ts` `projectMetadata`). Only the
// fields this projection needs; never carries `sealed_secret`.
interface CredentialStoreMetadata {
  readonly present?: boolean;
  readonly rejected?: boolean;
  readonly status?: string | null;
}

// Distinct result of the non-secret credential-store read, so a store READ
// FAILURE is never conflated with a genuine NO-ROW result. A failed read must
// not project "no usable credential" (which would falsely tell the owner to
// reconnect a credentialed connection); it yields evidence-unavailable instead,
// preserving the prior run-reason-derived behavior.
//   - { ok: true,  metadata: null }   → getMetadata succeeded, no stored row.
//   - { ok: true,  metadata: {...} }  → getMetadata succeeded, stored row.
//   - { ok: false }                   → getMetadata threw (store/DB error).
type CredentialMetadataRead =
  | { readonly ok: true; readonly metadata: CredentialStoreMetadata | null }
  | { readonly ok: false };

// Connection binding kinds whose PRIMARY auth is an owner-authenticated browser
// session, not a stored credential. A connection bound this way repairs by
// browser/session repair (re-establish the session), never by static-secret
// credential capture — even when the connector also supports a username_password
// static secret at the connector level (e.g. a ChatGPT connection that logs in
// via SSO through the browser). Keeping this as a connection-scoped binding fact,
// not a connector capability, is the "connection-binding-first repair selection"
// rule from define-connection-repair-routing.
const BROWSER_SESSION_BINDING_KINDS = new Set(["browser_collector", "browser_enrollment_shell"]);

function connectionBindingKind(instance: ConnectorInstanceRow): string | null {
  const binding = instance.sourceBinding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return null;
  }
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const kind = (binding as { readonly kind?: unknown }).kind;
  return typeof kind === "string" ? kind : null;
}

function recordedAutoEnrollSkipReason(instance: ConnectorInstanceRow): string | null {
  const binding = instance.sourceBinding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return null;
  }
  const reason = (binding as Record<string, unknown>).auto_enroll_skip_reason;
  return typeof reason === "string" && reason.trim().length > 0 ? reason : null;
}

/**
 * Provider-neutral Sources-list visibility predicate. Marks as `"archived"`
 * ONLY a pure recovered historical fragment:
 * `source_binding.kind === "historical_archive"` with
 * `recovery_reason === "connection_metadata_missing"` and no UAT-transfer
 * marker. A `historical_archive` binding that DOES carry a UAT-transfer marker
 * (e.g. a UAT-imported Google Maps/WhatsApp source) is a manual/transferred
 * source, not a bare fragment, and stays `"active"` — as does every other
 * binding kind, including active promoted connections. Never inspects
 * `connector_id`/`source_kind` — no connector-specific branching.
 *
 * `"archived"` classifies; it does not hide. The Sources list renders these
 * rows in a distinct, clearly-dead group rather than dropping them.
 */
/**
 * Replace an archived source's verdict with an honest terminal one.
 *
 * An ARCHIVED source is terminal: records preserved, collection finished,
 * nothing will resume. Its underlying instance is typically `paused`, so the
 * BUILT verdict describes a live-but-stopped connection and carries
 * "Reconnect this account and collection resumes" — a promise that leads
 * nowhere, since reconnecting mints a NEW connection and resumes nothing here
 * (the intent `dfbbb8843` established for these rows).
 *
 * Applied on the SERVER, not in the console, so every consumer of
 * `rendered_verdict` gets the same answer. That placement is not a
 * preference: a console-only fix left the `sources-report` CLI rendering
 * "Paused · Reconnect this account" for the same row, which is how this gap
 * was found. Any future reader inherits the honest verdict for free.
 *
 * `required_actions` is emptied rather than rewritten — there IS no action
 * that resumes an archived source, and inventing one would be the same class
 * of lie in a different sentence.
 *
 * A `"setup_failed"` source gets its own honest terminal verdict for the same
 * reason, applied at the same server layer: its underlying instance is a
 * revoked `browser_enrollment_shell`/etc., so the BUILT verdict describes a
 * dead enrollment popup's health, not a source the owner ever had running.
 * `required_actions` is emptied here too — the honest next step is a FRESH
 * attempt (a new connection), not an action on THIS one, so the console
 * synthesizes its own "Try again" CTA (`SETUP_FAILED_CTA_LABEL` in
 * `source-actionability.ts`) that routes to Add Source, the same way it
 * synthesizes `SETUP_IN_PROGRESS_CTA_LABEL` for a draft.
 *
 * `setupFailedReason` (owner ruling 2026-08-22, quiet-expiry defect) refines
 * the `"setup_failed"` copy without forking the vocabulary: a TTL sweep that
 * revoked the shell WHILE the owner was still waiting to finish sign-in must
 * say so plainly ("expired while waiting for you"), rather than reading as
 * an anonymous, generic non-completion indistinguishable from the owner
 * simply walking away. `null`/`"unknown"` falls back to the original generic
 * copy — the honest choice for a pre-existing revoked row that predates
 * `revocation_reason` being recorded at all.
 */
export function archiveRenderedVerdict<T extends RenderedVerdict>(
  verdict: T,
  visibility: "active" | "archived" | "setup_failed",
  setupFailedReason: SetupFailedReason | null = null
): T {
  if (visibility === "archived") {
    return {
      ...verdict,
      channel: "calm",
      forward_statement: "This source is archived. Its records are kept and stay searchable.",
      pill: { ...verdictPillIdentity("archived"), tone: "grey" },
      progress: { ...verdict.progress, headline: "Collection has finished for this source." },
      required_actions: [],
    };
  }
  if (visibility === "setup_failed") {
    // The self-inflicted-restart case can accompany EITHER cause below (our
    // restart can kill a run mid-TTL or mid-owner-abandon-race) — checked
    // first and folded into the sentence as an addendum so the owner never
    // reads "our restart" as "your failure" or "the provider's failure".
    const restartAddendum = setupFailedReason?.interruptedByRestart
      ? " (We restarted our system while you were signing in — this was not something you or the provider did wrong.)"
      : "";
    // The named reason the connector recorded, appended to the SAME
    // server-owned sentence rather than shipped as a separate field for a
    // client to compose. Absent (or generic, and therefore withheld) it is
    // the empty string and the copy below is byte-identical to its prior
    // output.
    const reportedAddendum = setupFailedReason?.connectorFailureReason
      ? ` The last attempt reported: ${setupFailedReason.connectorFailureReason}.`
      : "";
    if (setupFailedReason?.cause === "ttl_expired") {
      return {
        ...verdict,
        channel: "calm",
        forward_statement: `This setup attempt expired while waiting for you to finish signing in. No records were collected.${reportedAddendum}${restartAddendum} Start a fresh attempt when you're ready.`,
        pill: { ...verdictPillIdentity("setup_expired"), tone: "grey" },
        progress: { ...verdict.progress, headline: "This connection attempt expired before you finished signing in." },
        required_actions: [],
      };
    }
    return {
      ...verdict,
      channel: "calm",
      forward_statement: `Setup never finished for this source. No records were collected.${reportedAddendum}${restartAddendum}`,
      pill: { ...verdictPillIdentity("setup_incomplete"), tone: "grey" },
      progress: { ...verdict.progress, headline: "This connection attempt did not finish." },
      required_actions: [],
    };
  }
  return verdict;
}

// The recorded (never re-derived when present) cause of a `setup_failed`
// row's revocation. `"ttl_expired"`/`"owner_abandoned"` come straight from
// `source_binding.revocation_reason`, stamped at the moment of revocation by
// `retireExpiredBrowserEnrollmentShells` / the abandon-enrollment route
// (owner ruling 2026-08-22: "record WHY... do not retrofit a guess at read
// time if the writer can state the truth"). `"unknown"` is the ONLY derived
// value here, and only for a row revoked before this change shipped — no
// `revocation_reason` was ever stamped for it, so nothing is guessed.
export interface SetupFailedReason {
  readonly cause: "ttl_expired" | "owner_abandoned" | "unknown";
  // The NAMED reason the connector itself recorded for the failed sign-in
  // (`run_history.failure_reason`), e.g. `venmo_login_incomplete_after_submit`.
  //
  // `cause` above is a closed enum describing how the shell died on OUR side;
  // it cannot say why the sign-in failed. That fact was already recorded by
  // the run and simply never reached the owner, who read a bare "Setup never
  // completed" while the system knew more than it was saying.
  //
  // `null` when no run recorded one, when the row predates this, or when the
  // recorded value is a GENERIC placeholder — `connector_reported_failed` and
  // friends name nothing the owner can act on, so showing them would trade a
  // vague sentence for a jargon one. Withheld, the copy is byte-identical to
  // its prior output.
  readonly connectorFailureReason: string | null;
  // True when the owner's LATEST run against this shell was killed by our
  // own controller restart while they were mid-sign-in
  // (`controller_terminated_while_awaiting_owner_interaction` —
  // `lib/controller-boot.ts`), not by the provider or the owner. Independent
  // of `cause`: our restart can precede either a later TTL expiry or a later
  // owner abandonment, so this is checked separately, never folded into
  // `cause` itself.
  readonly interruptedByRestart: boolean;
}

/**
 * Reads the true revocation cause a `setup_failed` row's writer already
 * recorded (see `SetupFailedReason` above) rather than reverse-guessing it
 * from `revoked_at` timing. Returns `null` when `instance` is not itself a
 * `setup_failed` row (caller should not call `archiveRenderedVerdict` with a
 * reason in that case).
 */
export function deriveSetupFailedReason(
  instance: ConnectorInstanceRow,
  lastRun: ConnectorRunSummary | null
): SetupFailedReason | null {
  if (!isRetiredSetupShell(instance)) {
    return null;
  }
  const record = instance.sourceBinding as Record<string, unknown>;
  const recorded = record.revocation_reason;
  const cause = recorded === "ttl_expired" || recorded === "owner_abandoned" ? recorded : "unknown";
  return {
    cause,
    connectorFailureReason: namedConnectorFailureReason(lastRun),
    interruptedByRestart: lastRun?.terminal_reason === CUT_WHILE_ASKING_REASON,
  };
}

/**
 * The connector-recorded failure reason, but only when it NAMES something.
 * Generic placeholders (`GENERIC_TERMINAL_FAILURE_REASONS`) are withheld:
 * they are the run's way of saying "it failed", which the owner can already
 * see, so surfacing them would add jargon and no information.
 */
function namedConnectorFailureReason(lastRun: ConnectorRunSummary | null): string | null {
  const reason = lastRun?.failure_reason;
  if (typeof reason !== "string") {
    return null;
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0 || GENERIC_TERMINAL_FAILURE_REASONS.has(trimmed)) {
    return null;
  }
  return trimmed;
}

function deriveSourceVisibility(instance: ConnectorInstanceRow): "active" | "archived" | "setup_failed" {
  const binding = instance.sourceBinding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return "active";
  }
  const record = binding as Record<string, unknown>;
  // A revoked retired-setup-shell row reaches synthesis at all only via the
  // Sources-only never-succeeded escape (`NEVER_SUCCEEDED_SETUP_SHELL_ESCAPE_*`
  // in `connector-instance-store.ts`), which already excludes every such row
  // WITH a successful run. Every row seen here is therefore guaranteed
  // never-succeeded — no run-history re-check needed.
  if (
    instance.status === "revoked" &&
    typeof record.kind === "string" &&
    RETIRED_SETUP_SHELL_BINDING_KINDS.has(record.kind)
  ) {
    return "setup_failed";
  }
  // One predicate decides what a recovered fragment is, here and in the store's status writers.
  return isRecoveredFragmentBinding(record) ? "archived" : "active";
}

function connectionIsBrowserSessionBound(instance: ConnectorInstanceRow): boolean {
  const kind = connectionBindingKind(instance);
  return kind !== null && BROWSER_SESSION_BINDING_KINDS.has(kind);
}

// A declared browser binding is a repair capability only when the manifest
// requires it. Optional browser access is placement flexibility, not proof that
// the connection's authentication can be repaired through a browser session.
// The per-connection binding remains the stronger proof and wins independently
// of manifest availability. This deliberately does not reuse the catalog
// modality classifier: that classifier answers whether a key is mentioned,
// whereas this health input needs a stable required-capability fact.
function manifestRequiresBrowserSessionRepair(manifest: ConnectorManifest): boolean {
  const browser = manifest.runtime_requirements?.bindings?.browser;
  return (
    browser !== null &&
    typeof browser === "object" &&
    !Array.isArray(browser) &&
    (browser as { readonly required?: unknown }).required === true
  );
}

// Whether the connector's CURRENT manifest places a browser binding at all,
// required or optional. Distinct from `manifestRequiresBrowserSessionRepair`:
// that answers "must a browser session exist for auth repair", this answers
// "does this connector kind ever occupy a managed remote surface". A
// connector with neither key (e.g. Slack's static-secret sidecar) should
// never have its historical `browser_surface_leases`/`browser_surfaces` rows
// — left over from an earlier setup flow — treated as live remote-surface
// evidence.
function manifestHasBrowserBinding(manifest: ConnectorManifest): boolean {
  return manifest.runtime_requirements?.bindings?.browser !== undefined;
}

// Whether THIS deployment actually places `connectorId` on a neko-backed
// remote surface right now. A manifest can require a browser binding while
// the deployment satisfies it entirely through the in-image managed
// Chromium/Xvfb runtime (PDPP_RUNTIME_BROWSER=1 + DISPLAY, no
// docker-compose.neko.yml overlay) -- that mode never writes to
// `browser_surface_leases`/`browser_surfaces` at all, so a connector's old
// neko-era rows (from a deployment that previously ran the overlay) are
// permanent history, not live evidence, exactly like Slack's retired
// static-secret-migration rows in `manifestHasBrowserBinding`. Without this
// check, `getConnectorBrowserSurfaceProjection` still consults those stale
// rows for any connector whose manifest wants a browser -- e.g. chase/usaa on
// a deployment that dropped neko -- and lands on
// `BROWSER_SURFACE_UNKNOWN_PROJECTION` forever.
//
// `PDPP_NEKO_MANAGED_CONNECTORS` (CSV, canonical-key or raw connector id) is
// the authoritative source of "which connectors get a leased neko surface"
// -- reference-implementation/runtime/browser-surface-leases.ts parses the
// same variable for the allocator/lease-manager side. Host mode uses the same
// override when present; otherwise every connector whose manifest declares a
// browser binding gets a host surface, as in ManifestManagedConnectors.
// `PDPP_NEKO_CDP_HTTP_URL`
// (single shared static-mode surface) and `PDPP_BROWSER_SURFACE_REMOTE_CDP_URL`
// (operator-forced pin, docker-compose.yml's "point ALL browser connectors at
// one remote CDP endpoint" escape hatch) both mean every browser-bound
// connector is neko-backed, with no per-connector list to check. This MUST
// stay in sync by hand with `browserSurfaceConfigured` in
// runtime/scheduler-readiness.ts and `managedDisplayAvailable` in
// packages/polyfill-connectors/src/browser-launch.ts, for the same
// cross-package-import reason documented at scheduler-readiness.ts:143.
function connectorUsesNekoSurface(
  connectorId: string,
  manifest: ConnectorManifest,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.PDPP_BROWSER_SURFACE_REMOTE_CDP_URL?.trim() || env.PDPP_NEKO_CDP_HTTP_URL?.trim()) {
    return true;
  }
  if (env.PDPP_BROWSER_SURFACE_MODE?.trim() === "host") {
    const managedConnectorsCsv = env.PDPP_NEKO_MANAGED_CONNECTORS?.trim();
    if (!managedConnectorsCsv) {
      return classifyConnectorIntentModality(manifest) === "browser_bound";
    }
  }
  const managedConnectorsCsv = env.PDPP_NEKO_MANAGED_CONNECTORS?.trim();
  if (!managedConnectorsCsv) {
    return false;
  }
  const canonicalTarget = canonicalConnectorKey(connectorId) ?? connectorId;
  return managedConnectorsCsv
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .some((entry) => entry === connectorId || (canonicalConnectorKey(entry) ?? entry) === canonicalTarget);
}

// Loads the durable runtime-observed sign-in proof for a browser-session
// connection. A store read failure yields no proof (never a fabricated one).
async function loadBrowserSurfaceRepair(input: {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly instance: ConnectorInstanceRow;
  readonly manifest: ConnectorManifest;
}): Promise<BrowserSurfaceRepairContext | null> {
  if (!connectionHasBrowserSessionRepairCapability(input.instance, input.manifest)) {
    return null;
  }
  try {
    const { proof, repairedProofKeys } = await getDefaultProviderInvalidationProofStore().load(
      input.connectorInstanceId
    );
    return proof
      ? { connectionId: input.connectorInstanceId, evidence: proof, provider: input.connectorId, repairedProofKeys }
      : null;
  } catch {
    return null;
  }
}

function connectionHasBrowserSessionRepairCapability(
  instance: ConnectorInstanceRow,
  manifest: ConnectorManifest
): boolean {
  return connectionIsBrowserSessionBound(instance) || manifestRequiresBrowserSessionRepair(manifest);
}

// Whether this connection authenticates to a provider at all.
//
// A file-import connector declares `setup.modality = "manual_or_upload"` and no
// `setup.credential_capture`: the owner exports an artifact from the provider
// themselves and uploads it, so PDPP parses a local file and never contacts the
// provider. It holds no credential and opens no session — there is nothing to
// probe. Both halves are required. `manual_or_upload` alone is not enough: a
// connector may accept an upload AND capture a credential for a live path, and
// that one does authenticate.
//
// Read from the manifest, a declaration versioned with the connector, rather
// than inferred from an absent credential row — "no credential stored" is
// exactly the state a broken authenticating connection is also in.
function connectionAuthenticatesToProvider(manifest: ConnectorManifest): boolean {
  const fileImportOnly =
    manualUploadSetupFromManifest(manifest) !== null && staticSecretCredentialCaptureFromManifest(manifest) === null;
  return !fileImportOnly;
}

// True when THIS connection is bound as static-secret and therefore repairs by
// stored-credential capture/rotation. A connection is static-secret-bound when
// the connector is static-secret-capable AND the connection is NOT browser-
// session-bound. (A future explicit auth-mode conversion would set the binding
// accordingly; this reads the binding, never guesses from the connector alone.)
function connectionIsStaticSecretBound(instance: ConnectorInstanceRow, staticSecretCapable: boolean): boolean {
  return staticSecretCapable && !connectionIsBrowserSessionBound(instance);
}

// Map manifest static-secret capability plus the non-secret credential-store
// read onto the honest `ConnectionCredentialEvidence` shape the
// `CredentialsValid` projection consumes. Never reads/logs the secret — only
// `getMetadata`'s projected `present`/`status`/`rejected` fields.
//
//   - Not static-secret-capable: `null` (prior run-reason-derived behavior
//     preserved unchanged for these connectors).
//   - Store read FAILED (`read.ok === false`): `null` — evidence unavailable,
//     NOT "no credential". A transient store/DB error must never surface as an
//     owner "reconnect" prompt; the projection falls back to run-reason evidence.
//   - Read succeeded, no stored row (`metadata === null`): `present: false` —
//     genuinely no usable stored credential (never captured, or deleted).
//   - `optional`: the connector runs without this credential.
//   - Read succeeded, stored row present: `present` is true only when the
//     store's own `present` flag says so AND the status is not
//     `rejected`/`revoked`; `rejected` mirrors the store's `rejected` flag (also
//     true for a `revoked` status — an unresolved credential problem, not "no
//     credential ever captured").
function deriveCredentialEvidence(
  staticSecretBound: boolean,
  read: CredentialMetadataRead,
  optional: boolean
): ConnectionCredentialEvidence | null {
  // Connection-binding-first: only a connection actually bound as static-secret
  // gets credential-presence evidence. A browser-session/browser_collector
  // connection authenticates by owner-authenticated browser session, NOT a
  // stored credential — for it, an absent credential row is normal, not a
  // repair need, so it must NOT project `credential_required`. Its repair is
  // browser/session repair, surfaced through run/session evidence + binding-first
  // console routing, never static-secret capture — even if the connector also
  // has connector-level username_password support.
  if (!staticSecretBound) {
    return null;
  }
  if (!read.ok) {
    return null;
  }
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const metadata = read.metadata;
  if (!metadata) {
    return { capable: true, optional, present: false };
  }
  const rejected = metadata.rejected === true || metadata.status === "revoked";
  const present = metadata.present === true && !rejected;
  return { capable: true, optional, present, rejected };
}

/**
 * Ask the controller, once per projection pass, which connectors it has an
 * implementation to run. `null` when the controller lacks the seam (test
 * doubles, older wiring): the field is then absent evidence. A failed lookup
 * yields `"failed"`, which every row reports as `state: "unknown"` rather than
 * failing the page or claiming the connector is missing.
 */
async function readConnectorImplementationStates(
  controller: ControllerLike | null | undefined,
  connectorRows: readonly { readonly connector_id: string }[],
  manifestsByConnectorId: ReadonlyMap<string, ConnectorManifest>
): Promise<ReadonlyMap<string, ConnectorImplementationState> | "failed" | null> {
  if (!controller?.inspectConnectorImplementations) {
    return null;
  }
  try {
    return await controller.inspectConnectorImplementations(
      connectorRows.map((row) => {
        const manifest = manifestsByConnectorId.get(row.connector_id);
        return manifest ? { connectorId: row.connector_id, manifest } : { connectorId: row.connector_id };
      })
    );
  } catch {
    return "failed";
  }
}

function connectorImplementationForSummary(
  states: ReadonlyMap<string, ConnectorImplementationState> | "failed" | null,
  connectorId: string
): ConnectorImplementationSummary | null {
  if (states === null) {
    return null;
  }
  const state = states === "failed" ? undefined : states.get(connectorId);
  return { connector_id: state === "not_installed" ? currentConnectorInstallId(connectorId) : connectorId, state: state ?? "unknown" };
}

/**
 * The connections' `manual_start` answers: the controller's own, read for every eligible connection at once (see
 * `Controller.manualStartAdmissions`). A device that pushes its own data and a connection that is neither active nor a
 * draft are not asked: the controller does not start them. A draft is asked, because its first sync (and each retry of
 * it) is admitted through the setup capability by the same checks as an active connection's manual start. A controller without the seam, or a read that fails, gives no answer
 * (`null`): never "admitted" and never "refused".
 */
async function readManualStartAdmissions(
  controller: ControllerLike | null | undefined,
  instances: readonly ConnectorInstanceRow[],
  manifestsByConnectorId: ReadonlyMap<string, ConnectorManifest>,
  scope: PersonScope
): Promise<ReadonlyMap<string, ManualStartAdmission | null>> {
  if (!controller?.manualStartAdmissions) {
    return new Map();
  }
  const items = instances
    .filter((instance) => (instance.status === "active" || instance.status === "draft") && !isLocalDeviceConnection(instance))
    .map((instance) => {
      const manifest = manifestsByConnectorId.get(instance.connectorId);
      const item = { connectorId: instance.connectorId, connectorInstanceId: instance.connectorInstanceId };
      return manifest ? { ...item, manifest } : item;
    });
  try {
    return await controller.manualStartAdmissions(items, scope);
  } catch {
    return new Map();
  }
}

// Project one configured connection into its summary, or `null` when the
// connection is not a public reference connector / has no registered manifest.
// This is the single source of truth for a connection-summary item: both
// `listConnectorSummaries` (mapped over all instances) and
// `getConnectorSummaryForRoute` (one resolved instance) call it.
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
async function projectConnectorSummaryForInstance(
  instance: ConnectorInstanceRow,
  deps: ConnectorSummaryProjectionDeps,
  options: {
    readonly activeVisibleConnectionCount?: number;
    readonly liveCounts?: readonly StreamLiveCount[] | null;
    readonly onRuntimeProjected?: (runtime: EphemeralBrowserRuntimeProjection | null) => void;
    /** Owner-only gap reads for the signed-in person; background work passes none. */
    readonly ownerGaps?: OwnerGapReader;
    /** This connection's answer from `readManualStartAdmissions`; absent means no answer. */
    readonly manualStart?: ManualStartAdmission | null;
  } = {}
): Promise<ConnectorSummary | null> {
  const {
    activeRunsByInstanceId,
    controller,
    getLatestRunSummaryForConnectionId,
    manifestsByConnectorId,
    manifestDeclarationByConnectorId,
    pageProductEvidence,
    sharedBrowserSurfaceReader,
  } = deps;
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const connectorId = instance.connectorId;
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const connectorInstanceId = instance.connectorInstanceId;
  const manifest = manifestsByConnectorId.get(connectorId);
  if (!manifest) {
    return null;
  }
  const manifestDeclaration = manifestDeclarationByConnectorId.get(connectorId) ?? {
    reasonCode: null,
    state: "current" as const,
  };
  // No catalog-visibility gate here, by design. `capabilities.public_listing`
  // governs OFFER/DISCOVERY (the Add Source catalog) and auto-enrollment only —
  // it answers "may the owner add this connector?", never "may the owner see a
  // connection they already created?". Gating this projection on it hid real,
  // record-bearing connections from the owner's own inventory while the
  // `retained_count_summary` profile (ungated) kept showing them, so /sources
  // and /sources/add disagreed about the same data.
  const browserSurfaceProfileKey = readBrowserSurfaceProfileKey(connectorId, connectorInstanceId, manifest);
  const activeVisibleConnectionCount = options.activeVisibleConnectionCount ?? 0;
  // Persisted source kind is the authority boundary, not a hint applied after
  // fetching scheduler history. Local-device connections still hydrate their
  // own run history (so a genuinely own, current, `scheduler_managed = true`
  // run can be recognized downstream) but never their schedule — a
  // local-device collector is never scheduler-driven, so a schedule row for
  // it is always foreign/historical. `synthesizeConnectorSummary` and
  // `projectConnectorSummaryConnectionHealth` are the actual authority
  // boundary for run evidence: they quarantine any hydrated run that is not
  // proven `scheduler_managed`, exactly as before for every other run.
  const localDeviceBacked = isLocalDeviceConnection(instance);
  const hydrateRunSummaries = shouldHydrateRunSummariesForInstance(
    deps.includeRunSummaries,
    instance,
    activeVisibleConnectionCount
  );
  // "Last synced" is one fact for the list and the source's own page, whatever the source's status. A page reads run
  // history for all its connections in one batch, so asking for this one costs no query.
  const hydrateLastSuccess = deps.includeRunSummaries !== false;
  const live = await getConnectorRecordProjection(
    recordStorageConnectorIdForConnection(instance),
    connectorInstanceId,
    deps.retainedSizeSnapshot
  );
  // Connection-binding-first: credential-presence evidence is read only for a
  // connection actually BOUND as static-secret — the connector being static-
  // secret-capable is necessary but not sufficient. A browser-session
  // (`browser_collector`/`browser_enrollment_shell`) connection authenticates by
  // browser session, so its absent credential row is normal, not a repair need;
  // the store is not consulted and `credential` stays `null` (no false
  // `credential_required`). Its repair routes to browser/session repair via
  // run/session evidence + binding-first console routing.
  const staticSecretCapture = staticSecretCredentialCaptureFromManifest(manifest);
  const staticSecretCapable = staticSecretCapture !== null;
  const staticSecretBound = connectionIsStaticSecretBound(instance, staticSecretCapable);
  const nowIso = new Date().toISOString();
  let schedulePromise: Promise<unknown>;
  if (localDeviceBacked) {
    schedulePromise = Promise.resolve(null);
  } else if (deps.schedulesByInstanceId === null) {
    schedulePromise = getScheduleFrom(controller, connectorId, { connectorInstanceId });
  } else {
    schedulePromise = Promise.resolve(deps.schedulesByInstanceId.get(connectorInstanceId) ?? null);
  }
  let credentialMetadataPromise: Promise<CredentialMetadataRead>;
  if (staticSecretBound && pageProductEvidence) {
    credentialMetadataPromise = Promise.resolve(
      pageProductEvidence.credentialMetadataByInstanceId === null
        ? { ok: false }
        : {
            metadata: pageProductEvidence.credentialMetadataByInstanceId.get(connectorInstanceId) ?? null,
            ok: true,
          }
    );
  } else if (staticSecretBound) {
    credentialMetadataPromise = getConnectorCredentialStore()
      .getMetadata(connectorInstanceId)
      // Discriminate success (metadata may be null = no row) from a store
      // READ FAILURE. A failure must not be read as "no credential"; it
      // yields evidence-unavailable so the projection keeps its prior
      // run-reason behavior instead of a false owner reconnect prompt.
      .then((metadata): CredentialMetadataRead => ({ metadata, ok: true }))
      .catch((): CredentialMetadataRead => ({ ok: false }));
  } else {
    credentialMetadataPromise = Promise.resolve({ metadata: null, ok: true });
  }
  const [
    schedule,
    lastRun,
    lastSuccessfulRun,
    latestSettledRun,
    detailGaps,
    outbox,
    attention,
    remoteSurface,
    acquisitionCoverage,
    credentialMetadata,
    coverageHorizons,
    browserSurfaceRepair,
  ] = await Promise.all([
    schedulePromise,
    hydrateRunSummaries ? getLatestRunSummaryForConnectionId(connectorInstanceId) : Promise.resolve(null),
    hydrateLastSuccess ? getLatestRunSummaryForConnectionId(connectorInstanceId, "succeeded") : Promise.resolve(null),
    // P1-1: the health/failure classification authority — the newest
    // TERMINAL run, independent of whether `lastRun` above is a still-
    // active/pending retry.
    hydrateRunSummaries ? getLatestRunSummaryForConnectionId(connectorInstanceId, "settled") : Promise.resolve(null),
    pageProductEvidence
      ? Promise.resolve(
          pageProductEvidence.detailGapsByInstanceId?.get(connectorInstanceId) ?? {
            gaps: [],
            latestGapReasons: [],
            readLimit: DETAIL_GAP_PROJECTION_LIMIT,
            recovered: null,
            terminal: null,
            terminalByStream: null,
            openGapCounts: null,
            terminalGapEvidence: null,
            unreliable: true,
          }
        )
      : getConnectorDetailGapProjection(connectorId, connectorInstanceId).then(async (projection) =>
          options.ownerGaps && !projection.unreliable
            ? { ...projection, ...(await options.ownerGaps.connection(connectorId, connectorInstanceId)) }
            : projection
        ),
    pageProductEvidence
      ? Promise.resolve(
          pageProductEvidence.outboxByInstanceId?.get(connectorInstanceId) ?? {
            axis: "unknown" as const,
            cause: null,
            heartbeats: [],
            unreliable: true,
          }
        )
      : getConnectorOutboxAxis(connectorId, { connectorInstanceId }),
    pageProductEvidence
      ? Promise.resolve({
          records: pageProductEvidence.attentionByInstanceId?.get(connectorInstanceId) ?? [],
          unreliable: pageProductEvidence.attentionByInstanceId === null,
        })
      : getConnectorAttentionProjection(connectorId, { connectorInstanceId }),
    getConnectorBrowserSurfaceProjection(connectorId, {
      connectorUsesNekoSurface: connectorUsesNekoSurface(connectorId, manifest),
      manifestHasBrowserBinding: manifestHasBrowserBinding(manifest),
      profileKey: browserSurfaceProfileKey,
      store: sharedBrowserSurfaceReader,
    }),
    pageProductEvidence
      ? Promise.resolve(
          (() => {
            const batches = pageProductEvidence.acquisitionByInstanceId?.get(connectorInstanceId);
            if (!batches || batches.length === 0) {
              return null;
            }
            const recent = batches.map(projectAcquisitionBatchSummary);
            return { latest_batch: recent[0] ?? null, recent_batches: recent };
          })()
        )
      : getAcquisitionCoverageSummary(connectorInstanceId),
    credentialMetadataPromise,
    pageProductEvidence
      ? Promise.resolve(pageProductEvidence.coverageHorizonsByInstanceId?.get(connectorInstanceId) ?? [])
      : getDefaultConnectorCoverageHorizonStore()
          .getCurrentCoverageHorizons(connectorInstanceId)
          .catch(() => []),
    loadBrowserSurfaceRepair({ connectorId, connectorInstanceId, instance, manifest }),
  ]);
  const declaredLocalCollectionScope = localDeviceBacked
    ? await getDefaultConnectorStateStore()
        .getState(
          { connectorId, connectorInstanceId, grantId: null },
          { allowedStreams: [COLLECTION_SCOPE_STATE_KEY] }
        )
        .then((projection) => readStoredCollectionScope(projection.state).fingerprint)
        .catch(() => null)
    : null;
  // Connections that are not static-secret-bound (browser-session connections,
  // or non-static-secret connectors): the ternary above resolved
  // `{ ok: true, metadata: null }` and `deriveCredentialEvidence` returns `null`
  // because `staticSecretBound` is false — so `credential` stays `null` (evidence
  // omitted), unchanged, and no `credential_required` is fabricated for them.
  const credential = deriveCredentialEvidence(
    staticSecretBound,
    credentialMetadata,
    staticSecretCapture?.required === false
  );
  const activeRun = localDeviceBacked ? null : (activeRunsByInstanceId.get(connectorInstanceId) ?? null);
  const ephemeralBrowserRuntime = localDeviceBacked
    ? null
    : await projectConnectorHealthSummaryRuntime({
        activeRun,
        browserSessionBound: connectionIsBrowserSessionBound(instance),
        connectionId: connectorInstanceId,
        connectorId,
        controller,
        instance,
        inventory: deps.runtimeInventory,
        lastSuccessfulRun,
        now: nowIso,
        profileKey: browserSurfaceProfileKey,
        reader: sharedBrowserSurfaceReader,
        remoteSurface: remoteSurface.evidence,
      });
  options.onRuntimeProjected?.(ephemeralBrowserRuntime);
  const refreshPolicy = extractRefreshPolicy(manifest);
  // Adaptive rate controller snapshot: read from the latest run's
  // already-loaded `run_history.facts_json` — no spine read, R9.2/G1.
  // `run.progress_reported` merges `collection_rate` into a still-running
  // row's `facts_json` at write time, so this single read covers both a
  // terminal and an in-progress run. `null` when no controller has fired
  // for this connection.
  const collectionRate =
    !localDeviceBacked && lastRun?.run_id
      ? readLatestCollectionRateForRun(
          deps.latestRunFactsJsonByRunIdentity.get(runFactsCacheKey(lastRun.run_id, connectorInstanceId)) ?? null
        )
      : null;
  const connectorImplementation = localDeviceBacked
    ? null
    : connectorImplementationForSummary(deps.connectorImplementationStates, connectorId);
  const manualStart = options.manualStart ?? null;
  // The revision fence retires a terminal proof that a later observed event has
  // superseded. Page callers batch it; a singleton read fails open, as the batch does.
  let localRevisionFence: LocalCoverageRevisionFence | null = null;
  if (localDeviceBacked) {
    const fences = pageProductEvidence
      ? pageProductEvidence.localRevisionFenceByInstanceId
      : await readLocalCoverageRevisionFences([connectorInstanceId]).catch(() => null);
    localRevisionFence = fences?.get(connectorInstanceId) ?? null;
  }
  let importStatus: ConnectorSummary["history_import"];
  if (!localDeviceBacked) {
    const storedImport = deps.historyImports.get(connectorInstanceId);
    if (instance.status === "active" && controller?.isContinuingHistory?.(connectorInstanceId)) {
      importStatus = { state: "continuing", continuing_after_sync_now: true };
    } else if (storedImport) {
      importStatus = { state: storedImport.state };
    }
  }
  return synthesizeConnectorSummary({
    acquisitionCoverage,
    activeRun,
    attention,
    collectionRate,
    connectorId,
    connectorImplementation,
    manualStart,
    browserSurfaceRepair,
    connectorInstanceId,
    declaredLocalCollectionScope,
    localRevisionFence,
    coverageHorizons,
    credential,
    detailGaps,
    ephemeralBrowserRuntime,
    evidence: deps.evidenceByInstanceId.get(connectorInstanceId) ?? null,
    evidenceReadFailed: deps.evidenceReadFailed,
    instance,
    lastRun,
    lastSuccessfulRun,
    historyImport: importStatus,
    leftOutStreams: deps.leftOutStreams.get(connectorInstanceId) ?? new Set(),
    requestedDeletions: deps.requestedDeletions.get(connectorInstanceId) ?? null,
    savingChainSpent: deps.savingChainSpent.has(connectorInstanceId),
    savingResumeTries: deps.savingResumeTries.get(connectorInstanceId) ?? null,
    scheduledFailureStreak: deps.scheduledFailureStreaks?.get(connectorInstanceId)?.failures ?? (deps.scheduledFailureStreaks ? 0 : null),
    scheduledFailureStreakSince: deps.scheduledFailureStreaks?.get(connectorInstanceId)?.since ?? null,
    scheduledFailureStreakLatestRunId: deps.scheduledFailureStreaks?.get(connectorInstanceId)?.latestRunId ?? null,
    latestSettledRun,
    latestStreamFacts: deps.latestStreamFactsByInstanceId.get(connectorInstanceId) ?? null,
    live,
    liveCounts: options.liveCounts ?? null,
    manifest,
    manifestDeclaration,
    nowIso,
    outbox,
    refreshPolicy,
    remoteSurface,
    runtimeOk: deps.runtimeOk,
    schedule,
  });
}

/**
 * A read that names no person (the scheduler's owner-action check, a test) is
 * about the install owner, as it always was. One place makes that scope.
 * Interim: it goes away when the last scope wave folds the gap reader built
 * from a required scope into these readers.
 */
function scopeOrInstallOwner(scope: PersonScope | undefined): PersonScope {
  return scope ?? personScopeFromCheckedSubject(REFERENCE_OWNER_SUBJECT_ID, "owner_token");
}

/**
 * Result of the batched connector-summary evidence read used by
 * `loadConnectorSummaryProjectionDeps`. A total read failure (e.g. the
 * evidence table/connection is unreachable) is distinct from a genuine
 * empty read (e.g. a fresh install with zero connections yet): both
 * currently produce zero rows, but only the former means "we could not
 * observe anything," and it must not be silently indistinguishable from
 * "there is honestly nothing to observe yet." Design.md task 5.4.
 */
async function readSummaryEvidenceRowsOrFailure(
  scope: PersonScope,
  connectorInstanceIds: readonly string[] | null = null
): Promise<{
  readonly failed: boolean;
  readonly rows: readonly Row[];
}> {
  try {
    return {
      failed: false,
      rows: (await listConnectorSummaryEvidence(
        scope,
        connectorInstanceIds === null ? {} : { connectorInstanceIds }
      )) as readonly Row[],
    };
  } catch {
    return { failed: true, rows: [] };
  }
}

type SchedulerStore = ReturnType<typeof getDefaultSchedulerStore>;

function readLatestRunHistoryBatch(
  schedulerStore: SchedulerStore,
  connectorInstanceIds: readonly string[] | null,
  status: string | null
): Promise<readonly ProductRunHistoryRecord[] | null> {
  if (
    connectorInstanceIds === null ||
    typeof schedulerStore.listLatestRunHistoryForProductByConnectionIds !== "function"
  ) {
    return Promise.resolve(null);
  }
  return Promise.resolve(
    schedulerStore.listLatestRunHistoryForProductByConnectionIds(connectorInstanceIds, status)
  ).catch(() => null);
}

/**
 * The older history still coming in, per connection. Only a connection whose newest success left history to read, or
 * only fetched left-over details, can have one, so every other connection costs no read. A failed read says nothing.
 */
async function readHistoryImports(
  schedulerStore: SchedulerStore,
  scope: PersonScope,
  latestSuccesses: readonly ProductRunHistoryRecord[]
): Promise<ReadonlyMap<string, HistoryImport>> {
  const candidates = latestSuccesses.flatMap(({ connectorInstanceId, factsJson }) =>
    connectorInstanceId && (factsJson?.history_continuation || factsJson?.recovery_only === true) ? [connectorInstanceId] : []
  );
  const imports = new Map<string, HistoryImport>();
  if (candidates.length === 0 || typeof schedulerStore.listHistoryImportRuns !== "function") {
    return imports;
  }
  const runsById = new Map<string, HistoryImportRun[]>();
  for (const run of await Promise.resolve(schedulerStore.listHistoryImportRuns(scope, candidates)).catch(() => [])) {
    const runs = runsById.get(run.connectorInstanceId);
    if (runs) runs.push(run);
    else runsById.set(run.connectorInstanceId, [run]);
  }
  for (const [connectorInstanceId, runs] of runsById) {
    const found = historyImport(runs);
    if (found) imports.set(connectorInstanceId, found);
  }
  return imports;
}

function readLatestSettledRunHistoryBatch(
  schedulerStore: SchedulerStore,
  connectorInstanceIds: readonly string[] | null
): Promise<readonly ProductRunHistoryRecord[] | null> {
  if (
    connectorInstanceIds === null ||
    typeof schedulerStore.listLatestSettledRunHistoryForProductByConnectionIds !== "function"
  ) {
    return Promise.resolve(null);
  }
  return Promise.resolve(
    schedulerStore.listLatestSettledRunHistoryForProductByConnectionIds(connectorInstanceIds)
  ).catch(() => null);
}

function selectBatchedRunHistory(
  status: string | null,
  latestRunHistoryByInstanceId: ReadonlyMap<string, ProductRunHistoryRecord> | null,
  latestSuccessfulRunHistoryByInstanceId: ReadonlyMap<string, ProductRunHistoryRecord> | null,
  latestSettledRunHistoryByInstanceId: ReadonlyMap<string, ProductRunHistoryRecord> | null
): ReadonlyMap<string, ProductRunHistoryRecord> | null {
  if (status === "settled") {
    return latestSettledRunHistoryByInstanceId;
  }
  if (status === "succeeded") {
    return latestSuccessfulRunHistoryByInstanceId;
  }
  return latestRunHistoryByInstanceId;
}

// R9.2 composition, extracted out of loadConnectorSummaryProjectionDeps's
// returned closure to keep that function's cognitive complexity bounded.
// Page-batch hit is the common case; the per-connection fallback (used
// only when the caller did not pre-load a page batch — e.g. an unscoped
// call) also records its own facts_json into the shared map so a later
// `readLatestCollectionRateForRun` lookup for this run identity still avoids
// a spine read. The identity is `(run_id, connector_instance_id)` because
// run_id is not globally unique across connections.
export function runFactsCacheKey(runId: string, connectorInstanceId: string): string {
  return `${connectorInstanceId}\u0000${runId}`;
}

function resolveLatestRunSummaryForConnectionId({
  activeRunsByInstanceId,
  connectorInstanceId,
  latestRunFactsJsonByRunIdentity,
  latestRunHistoryByInstanceId,
  latestSettledRunHistoryByInstanceId,
  latestSuccessfulRunHistoryByInstanceId,
  schedulerStore,
  status,
}: {
  readonly activeRunsByInstanceId: ReadonlyMap<string, ActiveRunRecord>;
  readonly connectorInstanceId: string;
  readonly latestRunFactsJsonByRunIdentity: Map<string, Record<string, unknown> | null>;
  readonly latestRunHistoryByInstanceId: ReadonlyMap<string, ProductRunHistoryRecord> | null;
  /**
   * Batched newest-TERMINAL-row-per-connection map, keyed the same as
   * {@link latestRunHistoryByInstanceId} / {@link latestSuccessfulRunHistoryByInstanceId}.
   * `status: "settled"` reads this map (P1-1) — the health/failure
   * classification authority.
   */
  readonly latestSettledRunHistoryByInstanceId: ReadonlyMap<string, ProductRunHistoryRecord> | null;
  readonly latestSuccessfulRunHistoryByInstanceId: ReadonlyMap<string, ProductRunHistoryRecord> | null;
  readonly schedulerStore: SchedulerStore;
  readonly status: string | null;
}): Promise<ConnectorRunSummary | null> {
  const isSettledRead = status === "settled";
  const batched = selectBatchedRunHistory(
    status,
    latestRunHistoryByInstanceId,
    latestSuccessfulRunHistoryByInstanceId,
    latestSettledRunHistoryByInstanceId
  );
  const activeRun = activeRunsByInstanceId.get(connectorInstanceId) ?? null;
  if (batched !== null) {
    // The batch already covers exactly this render's connection scope —
    // a miss here is a genuine "no run history for this connection", not
    // a reason to fall back to a live per-connection read.
    return Promise.resolve(productRunHistoryToConnectorRunSummary(batched.get(connectorInstanceId) ?? null, activeRun));
  }
  if (isSettledRead) {
    return Promise.resolve(
      schedulerStore.getLatestSettledRunHistoryForProductByConnectionId?.(connectorInstanceId) ?? null
    )
      .then((history) => {
        if (history?.runId) {
          latestRunFactsJsonByRunIdentity.set(
            runFactsCacheKey(history.runId, connectorInstanceId),
            history.factsJson ?? null
          );
        }
        return productRunHistoryToConnectorRunSummary(history ?? null, activeRun);
      })
      .catch(() => null);
  }
  return Promise.resolve(schedulerStore.getLatestRunHistoryForProductByConnectionId?.(connectorInstanceId, status))
    .then((history) => {
      if (history?.runId) {
        latestRunFactsJsonByRunIdentity.set(
          runFactsCacheKey(history.runId, connectorInstanceId),
          history.factsJson ?? null
        );
      }
      return productRunHistoryToConnectorRunSummary(history ?? null, activeRun);
    })
    .catch(() => null);
}

function indexProductRunHistoryByInstanceId(
  rows: readonly ProductRunHistoryRecord[] | null
): ReadonlyMap<string, ProductRunHistoryRecord> | null {
  if (rows === null) {
    return null;
  }
  return new Map(
    rows
      .filter((row): row is ProductRunHistoryRecord & { connectorInstanceId: string } =>
        Boolean(row.connectorInstanceId)
      )
      .map((row) => [row.connectorInstanceId, row])
  );
}

async function loadConnectorSummaryProjectionDeps(
  controller: ControllerLike | null | undefined,
  scope: PersonScope,
  options: {
    readonly includeRetainedSizeSnapshot?: boolean;
    readonly includeRunSummaries?: ConnectorRunSummaryInclusion;
    /**
     * Narrows every batch read below to exactly this connection set. A
     * caller that already resolved the one (or few) `connectorInstanceId`s
     * it needs (e.g. `getConnectorSummaryForRoute`, `getConnectorDetail`)
     * must not pay for a complete census of every other connection the
     * owner has. Defaults to `null` (complete census) — the exact prior
     * behavior — so `computeConnectorSummaries` (the LIST path, which
     * genuinely needs every connection) is unaffected by omitting this
     * option.
     */
    readonly connectorInstanceIds?: readonly string[] | null;
    /** Connector ids belonging to the exact identity page.  Run correlation
     * hydration is one bounded page-scoped map, never a per-row fallback. */
    readonly connectorIds?: readonly string[];
    /** Reads one connection's newest run inside the asking person's own runs (see `getSavingStop`). */
    readonly readNewestRun: NewestRunReader;
  }
): Promise<ConnectorSummaryProjectionDeps> {
  const schedulerStore = getDefaultSchedulerStore();
  // Terminal-gate revision (2026-07-29): this used to call
  // `reconcileDirtyConnectorSummaryEvidence` here, before every read — a
  // durable `connector_summary_evidence` write (repair candidates + orphan
  // pruning) on an ordinary GET, bounded to 200ms for the list branches but
  // fully UNBOUNDED for `getConnectorSummaryForRoute`/`getConnectorDetail`
  // (neither ever passed a budget). Ordinary GET must never write, bounded
  // or not. The repair/reconcile barrier now runs ONLY from
  // `runConnectorMaintenanceSweep` (`server/connector-maintenance-sweep.ts`),
  // on its own periodic timer plus the existing one-shot startup sweep —
  // this function reads `connector_summary_evidence` exactly as it
  // currently stands via `readSummaryEvidenceRowsOrFailure` below, honestly
  // labeled `stale`/`dirty` by the maintenance sweep's own last pass rather
  // than force-repaired inline. `evidenceReadFailed` and each evidence row's
  // own `state`/`dirty` fields already carry that honesty through to the
  // projection unchanged — nothing here fabricates freshness.
  // R9.2 cutover (terminal-read-architecture-fable-0730.md §9): product run
  // facts come from ONE batched `run_history` read per status — no
  // `scheduler_managed` scope, no spine read/fallback — composed with the
  // page-scoped active-run/lease overlay already loaded below. Replaces the
  // R7 transitional two-tier (scheduler-history-then-spine) composition.
  // Terminal-gate revision (2026-07-29): `getScheduleFrom`'s live per-
  // connection fallback (`controller.getSchedule(connectorId, ...)`) fired
  // once per non-local-device connection whenever `schedulesByInstanceId`
  // was `null` — which was ALWAYS true before this fix, since nothing ever
  // populated it here (the removed `computeConnectorSummaries` populated it
  // via a separate, itself-unbounded `controller.listSchedules()` call, but
  // `listConnectorSummaryPage` never did, so the paginated route already had
  // this exact per-connection cost). `controller.listSchedulesForConnections`
  // batches the SAME `scheduleToApi` enrichment `getSchedule`/`listSchedules`
  // use (runtime projection, refresh policy, schedule history), scoped to
  // this render's exact connection set — a bare store row (which is all
  // `schedulerStore.listSchedulesByConnectionIds` alone returns) is missing
  // `trigger_kind`/`automation_mode`/etc. and would silently degrade the
  // projected schedule shape.
  const runHistoryScopeIds = options.connectorInstanceIds ?? null;
  const [
    connectorRows,
    retainedSizeSnapshot,
    activeRuns,
    summaryEvidenceRead,
    latestRunHistoryRows,
    latestSuccessfulRunHistoryRows,
    latestSettledRunHistoryRows,
    scheduledFailureRows,
    scheduleRows,
  ] = await Promise.all([
    listRegisteredConnectorRows(),
    options.includeRetainedSizeSnapshot ? loadRetainedSizeProjectionSnapshot() : Promise.resolve(undefined),
    Promise.resolve()
      .then(() => schedulerStore.listActiveRuns())
      .catch(() => []),
    // Latest-attempt stream facts + canonical evidence: one batched
    // read-model query for every connection in this render, read AFTER the
    // barrier above. A read failure degrades to no stored evidence (fail
    // closed downstream via `evidenceReadFailed`), never to a projection
    // error.
    readSummaryEvidenceRowsOrFailure(scope, options.connectorInstanceIds ?? null),
    readLatestRunHistoryBatch(schedulerStore, runHistoryScopeIds, null),
    readLatestRunHistoryBatch(schedulerStore, runHistoryScopeIds, "succeeded"),
    // P1-1: the health/failure classification authority batch — newest
    // TERMINAL row per connection, regardless of whether something newer is
    // currently active. Distinct from the unfiltered `latestRunHistoryRows`
    // batch above, which may hold a still-active/pending row.
    readLatestSettledRunHistoryBatch(schedulerStore, runHistoryScopeIds),
    runHistoryScopeIds && schedulerStore.listScheduledFailureStreaks
      ? Promise.resolve(schedulerStore.listScheduledFailureStreaks(runHistoryScopeIds)).catch(() => null)
      : Promise.resolve(null),
    runHistoryScopeIds && typeof controller?.listSchedulesForConnections === "function"
      ? Promise.resolve(controller.listSchedulesForConnections(runHistoryScopeIds)).catch(() => null)
      : Promise.resolve(null),
  ]);
  const latestRunHistoryByInstanceId = indexProductRunHistoryByInstanceId(latestRunHistoryRows);
  const latestSuccessfulRunHistoryByInstanceId = indexProductRunHistoryByInstanceId(latestSuccessfulRunHistoryRows);
  const latestSettledRunHistoryByInstanceId = indexProductRunHistoryByInstanceId(latestSettledRunHistoryRows);
  // Populated from the SAME batched rows above (zero new reads); a
  // singular-fallback lookup (unscoped list census) adds its own entry as
  // it resolves, below.
  const latestRunFactsJsonByRunIdentity = new Map<string, Record<string, unknown> | null>();
  for (const row of [
    ...(latestRunHistoryRows ?? []),
    ...(latestSuccessfulRunHistoryRows ?? []),
    ...(latestSettledRunHistoryRows ?? []),
  ]) {
    if (row.runId && row.connectorInstanceId) {
      latestRunFactsJsonByRunIdentity.set(runFactsCacheKey(row.runId, row.connectorInstanceId), row.factsJson ?? null);
    }
  }
  const evidenceReadFailed = summaryEvidenceRead.failed;
  // Terminal-gate revision (2026-07-29): this read used to merge an
  // in-memory failure overlay from the (now-removed) inline reconcile call
  // over the durable read. With reconcile removed from GET entirely, this
  // read is exactly `summaryEvidenceRead.rows` as durably stored — however
  // stale or `dirty` the maintenance sweep last left it, honestly.
  const latestStreamFactsByInstanceId = buildLatestStreamFactsIndex(summaryEvidenceRead.rows);
  const evidenceByInstanceId = buildEvidenceIndex(summaryEvidenceRead.rows);
  const activeRunsByInstanceId = new Map<string, ActiveRunRecord>();
  for (const activeRun of activeRuns) {
    if (activeRun.connector_instance_id) {
      activeRunsByInstanceId.set(activeRun.connector_instance_id, activeRun);
    }
  }
  // Safe parse: a malformed/unparseable manifest is real, honest evidence
  // about this connection (manifest_declaration: unavailable), never a
  // reason to silently drop it from the summary list — see
  // resolveSummaryManifest. manifestDeclarationByConnectorId carries the
  // parse-layer result separately so synthesis can report it even when the
  // per-connection evidence engine never got far enough to compute its own
  // manifest_fingerprint comparison for this connector.
  const manifestResolutionsByConnectorId = new Map(
    connectorRows.map((row) => [row.connector_id, resolveSummaryManifest(row.manifest)])
  );
  const manifestsByConnectorId = new Map(
    [...manifestResolutionsByConnectorId].map(([connectorId, resolution]) => [connectorId, resolution.manifest])
  );
  const manifestDeclarationByConnectorId = new Map(
    [...manifestResolutionsByConnectorId].map(([connectorId, resolution]) => [
      connectorId,
      { reasonCode: resolution.reasonCode, state: resolution.declarationState },
    ])
  );
  // The browser-surface leases/surfaces tables are global, unscoped reads that
  // `getConnectorBrowserSurfaceProjection` filters by `connector_id` in memory.
  // Read them once here and replay the snapshot per connector instead of issuing
  // three full-table reads inside every loop iteration (3N -> 3). This path runs on
  // every records-dashboard poll, so the saved reads compound under the active-run
  // poll cadence.
  const [sharedBrowserSurfaceReader, runtimeInventory, connectorImplementationStates] = await Promise.all([
    loadSharedBrowserSurfaceReader(),
    readBrowserSurfaceRuntimeInventory(controller),
    readConnectorImplementationStates(controller, connectorRows, manifestsByConnectorId),
  ]);
  // A saving stop's automatic-try ordinal, read once per connection whose newest run may end a saving chain (rare): the
  // same read the scheduler resumes from, so the page and the scheduler never count differently. Two kinds of run may:
  // the newest settled run stopped for a saving reason, or the newest run was closed at boot (DataConnect closed under it),
  // which `getSavingStop` reads as the end of the chain when it was an automatic try. The read stays inside the asking
  // person's own runs (`options.readNewestRun`): which connections to ask about comes from rows, never who may be read.
  const savingChainCandidates = new Map<string, string>();
  for (const [instanceId, row] of latestSettledRunHistoryByInstanceId ?? []) {
    if (SAVING_STOP_REASONS.includes(row.failureReason ?? "")) {
      savingChainCandidates.set(instanceId, row.connectorId);
    }
  }
  for (const [instanceId, row] of latestRunHistoryByInstanceId ?? []) {
    // A run closed at boot is "abandoned". A running row with no live run is not asked about: a summary read stays free
    // of spine reads while a run is going (active-run-summary-zero-spine.test.ts), and the boot sweep closes it next.
    if (row.status === "abandoned") {
      savingChainCandidates.set(instanceId, row.connectorId);
    }
  }
  const savingResumeTries = new Map<string, number>();
  const savingChainSpent = new Set<string>();
  await Promise.all(
    [...savingChainCandidates].map(async ([instanceId, connectorId]) => {
      const stop = await getSavingStop(connectorId, instanceId, options.readNewestRun).catch(() => null);
      if (stop) {
        savingResumeTries.set(instanceId, stop.tries);
        if (savingStopStep(stop.tries)?.final === true) {
          savingChainSpent.add(instanceId);
        }
      }
    })
  );
  const [historyImports, leftOutStreams, requestedDeletions] = await Promise.all([
    readHistoryImports(schedulerStore, scope, latestSuccessfulRunHistoryRows ?? []),
    readLeftOutStreamsBySource(scope),
    readRequestedDeletionNotices(scope, options.connectorInstanceIds ?? []).catch(
      (error: unknown): ReadonlyMap<string, RequestedDeletionNotice> => {
        console.warn("[sources] requested deletions could not be read; the page does not show them", error);
        return new Map();
      }
    ),
  ]);
  return {
    activeRunsByInstanceId,
    historyImports,
    leftOutStreams,
    requestedDeletions,
    savingChainSpent,
    savingResumeTries,
    scheduledFailureStreaks: scheduledFailureRows ? new Map(scheduledFailureRows.map(row => [row.connectionId, { failures: row.failures, since: row.since, latestRunId: row.latestRunId }])) : null,
    connectorImplementationStates,
    controller,
    evidenceByInstanceId,
    evidenceReadFailed,
    getLatestRunSummaryForConnectionId: (connectorInstanceId, status = null) =>
      resolveLatestRunSummaryForConnectionId({
        activeRunsByInstanceId,
        connectorInstanceId,
        latestRunFactsJsonByRunIdentity,
        latestRunHistoryByInstanceId,
        latestSettledRunHistoryByInstanceId,
        latestSuccessfulRunHistoryByInstanceId,
        schedulerStore,
        status,
      }),
    includeRunSummaries: options.includeRunSummaries ?? true,
    latestRunFactsJsonByRunIdentity,
    latestStreamFactsByInstanceId,
    manifestDeclarationByConnectorId,
    manifestsByConnectorId,
    ...(retainedSizeSnapshot ? { retainedSizeSnapshot } : {}),
    runtimeInventory,
    runtimeOk: !isNullish(controller),
    schedulesByInstanceId: scheduleRows,
    sharedBrowserSurfaceReader,
  };
}

/** Untyped read-model row shape crossing the module boundary. */
type Row = Record<string, unknown>;

/**
 * The maintained connector-summary evidence shape this module consumes
 * (subset of `listConnectorSummaryEvidence`'s full shaped row — see
 * `connector-summary-read-model.ts`'s `shapeEvidenceRow`). Canonical
 * `records`-authority counts/streams and orthogonal component states;
 * never re-derived from a live source here.
 */
export interface ConnectorSummaryEvidenceRow {
  readonly canonical_evidence_revision: string;
  readonly dirty: boolean;
  readonly last_error: string | null;
  readonly last_record_updated_at?: string | null;
  readonly manifest_declaration: {
    readonly state: "current" | "unavailable" | "failed";
    readonly as_of: string | null;
    readonly reason_code: string | null;
  };
  readonly manifest_generation?: number;
  /**
   * Raw stored record-source checkpoint (`version_counter` as of the repair).
   * Typed `unknown` for the same reason as `stream_latest_facts`: consumers go
   * through `parseObservedCheckpointStreams` rather than trusting the shape.
   */
  readonly record_checkpoint: unknown;
  readonly record_snapshot: {
    readonly state: "current" | "unobserved" | "stale" | "failed";
    readonly as_of: string | null;
    readonly reason_code: string | null;
  };
  readonly retained_bytes: RetainedBytesBreakdown | null;
  /**
   * The retained-bytes evidence component's typed envelope (design.md
   * "Orthogonal projection evidence"), distinct from `retained_bytes` above
   * (the nullable byte-VALUE payload). Does NOT feed `evidenceUnreliableSources`
   * (design.md "Health boundary": retained-byte failure never by itself
   * degrades connection health).
   */
  readonly retained_bytes_evidence: {
    readonly state: "current" | "unobserved" | "stale" | "failed";
    readonly as_of: string | null;
    readonly reason_code: string | null;
  };
  readonly state: string;
  /** Count of streams with at least one live canonical record — NOT the exhaustive declared+observed stream_records set size. */
  readonly stream_count: number;
  /**
   * Raw stored per-stream latest-attempt fact map, parsed defensively by
   * `parseLatestStreamFactsMap`. Typed `unknown` because the read model stores
   * it verbatim: every consumer must go through that validating parse rather
   * than trusting the stored shape.
   */
  readonly stream_latest_facts: unknown;
  readonly stream_records: readonly {
    readonly stream: string;
    readonly declaration_state: "declared" | "dormant" | "unexpected" | "unavailable";
    readonly count_state: "known" | "known_zero" | "unobserved" | "stale" | "unknown";
    readonly record_count: number | null;
    readonly retained_record_count: number | null;
  }[];
  readonly terminal_facts: {
    readonly state: "current" | "unobserved" | "stale" | "failed";
    readonly event_seq: number | null;
    readonly as_of: string | null;
    readonly reason_code: string | null;
  };
  readonly total_records: number;
  readonly total_retained_bytes: number | null;
}

/**
 * Index the read model's evidence rows by connector_instance_id. Terminal-
 * gate revision (2026-07-29): this is no longer read after an inline
 * observation barrier — ordinary GET never calls
 * `reconcileDirtyConnectorSummaryEvidence` (see
 * `loadConnectorSummaryProjectionDeps`'s comment above). Each row reflects
 * canonical state as of the periodic maintenance sweep's last pass, honestly
 * labeled `stale`/`dirty` when that pass has not yet caught up — never a
 * fabricated freshness claim. Spec: openspec/changes/reconcile-active-summary-evidence.
 */
function buildEvidenceIndex(rows: readonly Row[]): Map<string, ConnectorSummaryEvidenceRow> {
  const index = new Map<string, ConnectorSummaryEvidenceRow>();
  for (const row of rows) {
    const instanceId = typeof row?.connector_instance_id === "string" ? row.connector_instance_id : null;
    if (!instanceId) {
      continue;
    }
    index.set(instanceId, row as unknown as ConnectorSummaryEvidenceRow);
  }
  return index;
}

/**
 * Parse the read model's per-connection latest-attempt fact maps into typed
 * records. Defensive at every field: a malformed entry is dropped (reads
 * unknown downstream — fail closed), never a fabricated fact. Connection
 * scoping is inherent: each map is keyed by its own row's
 * connector_instance_id, so stored evidence can never cross connections.
 */
function buildLatestStreamFactsIndex(rows: readonly Row[]): Map<string, ReadonlyMap<string, LatestStreamFactRecord>> {
  const index = new Map<string, ReadonlyMap<string, LatestStreamFactRecord>>();
  for (const row of rows) {
    const instanceId = typeof row?.connector_instance_id === "string" ? row.connector_instance_id : null;
    if (!instanceId) {
      continue;
    }
    const map = parseLatestStreamFactsMap(row?.stream_latest_facts);
    if (map.size > 0) {
      index.set(instanceId, map);
    }
  }
  return index;
}

/** Parse one row's stored per-stream fact map; malformed entries are dropped. */
function parseLatestStreamFactsMap(raw: unknown): Map<string, LatestStreamFactRecord> {
  const map = new Map<string, LatestStreamFactRecord>();
  if (!(raw && typeof raw === "object" && !Array.isArray(raw))) {
    return map;
  }
  for (const [stream, entryRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!entryRaw || typeof entryRaw !== "object" || Array.isArray(entryRaw)) {
      continue;
    }
    const entry = entryRaw as Row;
    const fact = readRuntimeCollectionFact(entry.fact);
    if (!fact || fact.stream !== stream) {
      continue;
    }
    map.set(stream, {
      evidenceAsOf: typeof entry.evidence_as_of === "string" && entry.evidence_as_of ? entry.evidence_as_of : null,
      fact,
      runId: typeof entry.run_id === "string" && entry.run_id ? entry.run_id : null,
    });
  }
  return map;
}

/**
 * Terminal-gate revision (2026-07-29): the independent gate required
 * eliminating the unparameterized complete-fleet compat path rather than
 * trying to make an inherently complete response constant-query — a
 * genuinely complete "every connection" response cannot help but cost
 * O(fleet size) somewhere; the fix is to stop offering that as an ordinary
 * GET contract, not to hide the cost. `listConnectorSummaries` /
 * `computeConnectorSummaries` (which called the unbounded, recursively-
 * paging `listOwnerVisibleConnectorInstances` before any batch reader ever
 * ran) are REMOVED. `GET /_ref/connectors` with no `limit`/`cursor`/
 * `connection` now fails explicitly (`server/routes/ref-connectors.ts`) —
 * the console is being migrated to always paginate in a separate branch,
 * integrated atomically with this one before deploy.
 *
 * The two internal (non-route) callers that legitimately need "every
 * owner-visible connection" — `getFleetHealthVerdict` and the reference
 * scheduler's own summary consumer — now page-follow
 * `listConnectorSummaryPage` to completion via this helper. Each page is
 * still the SAME bounded, fixed-family batch read `listConnectorSummaryPage`
 * already proves flat per page; page-following costs O(ceil(N/pageSize))
 * page-batch round trips for N connections, which is the honest, visible
 * cost of "give me everything" — never hidden behind a route that looks
 * like an ordinary constant-cost GET.
 */
async function listAllConnectorSummariesByPaging(
  controller: ControllerLike | null | undefined,
  options: ListConnectorSummariesOptions
): Promise<ConnectorSummary[]> {
  const { scope } = options;
  const includeRunSummaries: ConnectorRunSummaryInclusion = options.includeRunSummaries ?? true;
  if (options.visibleConnections) {
    if (options.visibleConnections.some((row) => row.ownerSubjectId !== scope.personId)) {
      throw new Error("Visible connector inventory contains a connection for a different owner.");
    }
    const summaries: ConnectorSummary[] = [];
    for (let offset = 0; offset < options.visibleConnections.length; offset += CONNECTOR_SUMMARY_PAGE_LIMIT_MAX) {
      // biome-ignore lint/performance/noAwaitInLoops: each bounded projection page owns a separate evidence batch.
      const page = await projectConnectorSummaryIdentityPage(controller, {
        includeRunSummaries,
        scope,
        rows: options.visibleConnections.slice(offset, offset + CONNECTOR_SUMMARY_PAGE_LIMIT_MAX),
      });
      summaries.push(...page);
    }
    return summaries;
  }
  const summaries: ConnectorSummary[] = [];
  let after: ConnectorIdentityPageBoundary | null = null;
  const visitedCursors = new Set<string>();
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: each page's continuation depends on the previous page's cursor.
    const page = await listConnectorSummaryPage(controller, {
      after,
      includeRunSummaries,
      limit: CONNECTOR_SUMMARY_PAGE_LIMIT_MAX,
      scope,
    });
    summaries.push(...page.data);
    if (!(page.has_more && page.next_cursor)) {
      break;
    }
    if (visitedCursors.has(page.next_cursor)) {
      throw new Error("Connector summary pagination repeated a cursor.");
    }
    visitedCursors.add(page.next_cursor);
    after = decodeConnectorSummaryPageCursor(page.next_cursor, scope.personId);
  }
  return summaries;
}

/**
 * Cache-coalesced "every owner-visible connection" read for the two
 * internal (non-route) callers that need it. Purely in-flight coalescing —
 * see `connectorSummariesCache`'s own doc comment — now backed by
 * `listAllConnectorSummariesByPaging` instead of the removed unbounded
 * compute path.
 */
export function listConnectorSummaries(
  controller: ControllerLike | null | undefined,
  options: ListConnectorSummariesOptions
): Promise<ConnectorSummary[]> {
  if (shouldCacheConnectorSummaries(options)) {
    const key = connectorSummariesCacheKey(controller, options);
    const cached = connectorSummariesCache.get(key);
    if (decideConnectorSummariesCacheRead(cached) === "await_refresh" && cached?.promise) {
      return cached.promise;
    }
    return refreshConnectorSummariesCache(key, controller, options);
  }
  return listAllConnectorSummariesByPaging(controller, options);
}

function deviceKindNames(instance: ConnectorInstanceRow, manifest: ConnectorManifest): ReadonlySet<string> | null {
  return isLocalDeviceConnection(instance) && manifest.streams
    ? new Set(manifest.streams.map((kind) => kind.name))
    : null;
}

/** Device compatibility writes may retain records of kinds the active profile has retired. */
function ownerStreamRecords<T extends { readonly stream: string }>(
  instance: ConnectorInstanceRow,
  manifest: ConnectorManifest,
  records: readonly T[]
): readonly T[] {
  const declared = deviceKindNames(instance, manifest);
  return declared ? records.filter((entry) => declared.has(entry.stream)) : records;
}

/**
 * Project an already-authorized identity page under the `identity_inventory`
 * profile (Fable ruling §8, R8.1): pure connection identity + stream
 * membership, no health/evidence-synthesis/run/schedule/runtime dependency
 * family. Dependency matrix (R8.1): the identity page (already read by the
 * caller) + one evidence-row batch + one declared-manifest lookup — exactly
 * two reads here, three total with the caller's identity-page read, zero
 * spine/runtime/browser-surface/history, zero writes.
 *
 * Membership authority (R8.2): `streams` is the evidence row's stored
 * declared∪observed union (`stream_records`, excluding `unavailable` entries
 * which mean "not declared and never observed"), never re-derived from
 * record tables. Device kinds must also still be declared by the active
 * profile. No evidence row yet (new connection,
 * pre-sweep) serves declared-only from the manifest with
 * `membership_state: "pending"`; an evidence row present serves
 * `membership_state: "complete"` regardless of each entry's own
 * `declaration_state` (a `dormant`/`unexpected` stream is still an observed,
 * complete membership fact — never a reason to relabel the whole row pending).
 */
function summaryAccountLabels(
  bindings: readonly ConnectorInstanceRow[],
  serviceNames: ReadonlyMap<string, string>
): Map<string, string> {
  const byService = new Map<string, ConnectorInstanceRow[]>();
  for (const binding of bindings) {
    const accounts = byService.get(binding.connectorId) ?? [];
    accounts.push(binding);
    byService.set(binding.connectorId, accounts);
  }
  const labels = new Map<string, string>();
  for (const [connectorId, accounts] of byService) {
    for (const [id, label] of labelsForConnectionBindings(
      connectorId, serviceNames.get(connectorId) ?? connectorId, accounts, projectBindingForWire
    )) labels.set(id, label);
  }
  return labels;
}

/** Count the person's connected accounts using the same binding inventory as the account labels. */
function siblingServices(bindings: readonly ConnectorInstanceRow[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const siblings = new Set<string>();
  for (const binding of bindings) {
    if (deriveSourceVisibility(binding) !== "active") continue;
    if (seen.has(binding.connectorId)) siblings.add(binding.connectorId);
    seen.add(binding.connectorId);
  }
  return siblings;
}

/** The `archive` field: present only on an archived entry. */
function archiveField(archive: ArchivedEntryFacts | undefined): { archive?: ArchivedEntryFacts } {
  return archive ? { archive } : {};
}

/** Each archived entry's surviving facts among the person's `bindings`, told apart within its own service. */
async function summaryArchives(
  bindings: readonly ConnectorInstanceRow[],
  serviceNames: ReadonlyMap<string, string>,
  labels: ReadonlyMap<string, string>
): Promise<Map<string, ArchivedEntryFacts>> {
  const byService = new Map<string, ConnectorInstanceRow[]>();
  for (const binding of bindings) byService.set(binding.connectorId, [...(byService.get(binding.connectorId) ?? []), binding]);
  const archives = await Promise.all([...byService].map(([connectorId, accounts]) =>
    archivesForConnectionBindings(serviceNames.get(connectorId) ?? connectorId, accounts, labels)));
  return new Map(archives.flatMap((archive) => [...archive]));
}

async function projectConnectorIdentityInventoryPage(
  rows: readonly ConnectorInstanceRow[],
  scope: PersonScope,
  complete: boolean
): Promise<readonly ConnectorIdentityInventorySummary[]> {
  const pageIds = rows.map((row) => row.connectorInstanceId);
  const serviceIds = [...new Set(rows.map(row => row.connectorId))];
  const [connectorRows, summaryEvidenceRead, bindings] = await Promise.all([
    listRegisteredConnectorRows(),
    readSummaryEvidenceRowsOrFailure(scope, pageIds),
    complete ? rows : getConnectorInstanceStore().listOwnerVisibleAccountBindings(scope.personId, serviceIds),
  ]);
  const manifestsByConnectorId = new Map(
    connectorRows.map((row) => [row.connector_id, resolveSummaryManifest(row.manifest).manifest])
  );
  const evidenceByInstanceId = buildEvidenceIndex(summaryEvidenceRead.rows);
  const serviceNames = new Map(serviceIds.map(id => [id, dataSourceServiceName(manifestsByConnectorId.get(id), id)]));
  const accountLabels = summaryAccountLabels(bindings, serviceNames);
  const siblings = siblingServices(bindings);
  const archives = await summaryArchives(bindings, serviceNames, accountLabels);
  return rows.flatMap((instance): readonly ConnectorIdentityInventorySummary[] => {
    const manifest = manifestsByConnectorId.get(instance.connectorId);
    if (!manifest) {
      return [];
    }
    const connectorDisplayName = dataSourceServiceName(manifest, instance.connectorId);
    const evidence = evidenceByInstanceId.get(instance.connectorInstanceId) ?? null;
    const streams = evidence
      ? [
          ...new Set(
            ownerStreamRecords(instance, manifest, evidence.stream_records)
              .filter((entry) => entry.declaration_state !== "unavailable")
              .map((entry) => entry.stream)
          ),
        ]
      : (manifest.streams || []).map((stream) => stream.name);
    return [
      {
        connection_id: instance.connectorInstanceId,
        ...archiveField(archives.get(instance.connectorInstanceId)),
        connection_account_label: accountLabels.get(instance.connectorInstanceId) ?? "",
        connection_added_at: instance.createdAt ?? null,
        connection_has_sibling: siblings.has(instance.connectorId) && deriveSourceVisibility(instance) === "active",
        connector_display_name: connectorDisplayName,
        connector_id: instance.connectorId,
        connector_instance_id: instance.connectorInstanceId,
        display_name: projectedConnectionDisplayName({
          connectorDisplayName,
          sourceBinding: instance.sourceBinding,
          sourceKind: instance.sourceKind,
          storedDisplayName: instance.displayName,
        }),
        membership_state: evidence ? "complete" : "pending",
        source_visibility: deriveSourceVisibility(instance),
        streams,
      },
    ];
  });
}

/**
 * A stored record count is current only while its snapshot is current AND no write has marked the
 * row for a recount. `dirty` is set the moment records change under a stored count and cleared only
 * when the recount publishes, so a count behind a pending recount reads `stale`. Without this a
 * source whose recount kept failing showed hours-old figures as current: its snapshot state stayed
 * `current` because the recount never finished and so never wrote a failure either.
 */
function recordCountsAreCurrent(evidence: ConnectorSummaryEvidenceRow): boolean {
  return evidence.record_snapshot.state === "current" && evidence.dirty !== true;
}

function projectStoredRecordCounts(
  evidence: ConnectorSummaryEvidenceRow | null,
  manifest: ConnectorManifest,
  instance: ConnectorInstanceRow
): {
  readonly streams: ConnectorSummaryEvidenceRow["stream_records"] | null;
  readonly retainsZeroProof: (stream: string) => boolean;
  readonly totalState: CountStateValue;
} {
  if (!evidence) {
    return { streams: null, retainsZeroProof: () => false, totalState: "unobserved" };
  }
  const streams = ownerStreamRecords(instance, manifest, evidence.stream_records);
  const declaredStreams = new Map((manifest.streams ?? []).map((stream) => [stream.name, stream]));
  const observed = parseObservedCheckpointStreams(evidence.record_checkpoint);
  // Scheduler run facts cannot prove counts for a local-device connection.
  const facts = isLocalDeviceConnection(instance) ? null : parseLatestStreamFactsMap(evidence.stream_latest_facts);
  const retainsZeroProof = (stream: string) => observed.has(stream) ||
    persistedZeroRetainsCoverageProof(facts?.get(stream)?.fact ?? null, declaredStreams.get(stream));
  // Judge the saved count before applying staleness. A pending recount can
  // qualify an earlier measurement, but cannot establish one.
  const corrected = streams.map((entry) => ({
    count_state: downgradePersistedCountState({
      countState: entry.count_state,
      recordCount: entry.record_count,
      recordSnapshotCurrent: true,
      retainsZeroProof,
      stream: entry.stream,
    }),
  }));
  const state = aggregateCountState(corrected, evidence.total_records);
  const totalState = (state === "known" || state === "known_zero") && !recordCountsAreCurrent(evidence) ? "stale" : state;
  return { streams, retainsZeroProof, totalState };
}

/**
 * The set of streams the stored record-source checkpoint proves were
 * canonically observed. An entry exists only once ingest allocated a version
 * for that stream, so it is a record-side observation fact — the SAME proof
 * `buildRepairedRow` derives `known_zero` from at the write path.
 *
 * Defensive at every field: a malformed column yields an empty set (no
 * observation), never a fabricated one.
 */
function parseObservedCheckpointStreams(raw: unknown): ReadonlySet<string> {
  const observed = new Set<string>();
  if (!(raw && typeof raw === "object" && !Array.isArray(raw))) {
    return observed;
  }
  const { streams } = raw as Row;
  if (!Array.isArray(streams)) {
    return observed;
  }
  for (const entry of streams) {
    const stream = entry && typeof entry === "object" ? (entry as Row).stream : null;
    if (typeof stream === "string" && stream.length > 0) {
      observed.add(stream);
    }
  }
  return observed;
}

/**
 * Correct one PERSISTED per-stream `count_state` at the read boundary, where
 * a value derived once at write time and served verbatim ever since can
 * drift from what the run's own facts now prove, in EITHER direction.
 *
 *   1. The claim is `known_zero` but its evidence no longer carries
 *      positive coverage evidence: an exact-zero assertion with no proof —
 *      and, for a stream with no runtime fact at all, no observation
 *      whatsoever — is `unobserved`, the honest "no count claim".
 *   2. The record snapshot is no longer `current`: a proven exact count
 *      (`known`/`known_zero`) reads `stale` while the original number is kept.
 *   3. The claim is `unobserved` with a persisted zero record_count, but the
 *      run's own facts DO carry positive coverage evidence the write path
 *      never consulted (`buildRepairedRow` derives `observed` solely from
 *      the record-source checkpoint, which a stream that legitimately
 *      enumerated to zero never populates — see
 *      connector-summary-evidence-engine.ts's `deriveStreamCountState`).
 *      `retainsZeroProof` is the SAME predicate rule 1 uses to withdraw an
 *      unproven `known_zero`; used here to grant one a completed,
 *      zero-result requested enumeration already earned. A genuinely
 *      unrequested/never-run stream has no runtime fact at all, so
 *      `retainsZeroProof` returns false and it correctly stays `unobserved`.
 *
 * Rule 1 never touches `known`: a counted record is its own measurement.
 * Rule 3 never touches `known`/`stale`/`unknown`: it only ever upgrades the
 * specific "zero record_count, no count claim" combination `unobserved`
 * represents.
 */
function downgradePersistedCountState({
  countState,
  recordCount,
  recordSnapshotCurrent,
  retainsZeroProof,
  stream,
}: {
  readonly countState: CountStateValue;
  readonly recordCount: number | null;
  readonly recordSnapshotCurrent: boolean;
  readonly retainsZeroProof: (stream: string) => boolean;
  readonly stream: string;
}): CountStateValue {
  if (countState === "known_zero" && !retainsZeroProof(stream)) {
    return "unobserved";
  }
  if (!recordSnapshotCurrent && (countState === "known" || countState === "known_zero")) {
    return "stale";
  }
  if (countState === "unobserved" && recordCount === 0 && recordSnapshotCurrent && retainsZeroProof(stream)) {
    return "known_zero";
  }
  return countState;
}

/**
 * Aggregate `total_records_state` over a current snapshot's per-stream
 * evidence. A zero total is only an authoritative `known_zero` when every
 * stream contributing to it carries its own positive proof of zero; if any
 * counted stream was never canonically observed, the total is an absence of
 * evidence rather than a measured zero, so it reads `unobserved`. A nonzero
 * total is a real measurement and stays `known` regardless.
 *
 * Callers pass the READ-CORRECTED per-stream states
 * (`downgradePersistedCountState`), never the raw persisted row: an aggregate
 * built from unproven `known_zero` entries would re-assert at the connection
 * level exactly the claim the per-stream correction just withdrew.
 */
function aggregateCountState(
  streamRecords: readonly { readonly count_state?: string }[] | undefined,
  totalRecords: number
): "known" | "known_zero" | "unobserved" {
  if (totalRecords > 0) {
    return "known";
  }
  if (!streamRecords || streamRecords.length === 0) {
    return "unobserved";
  }
  return streamRecords.every((entry) => entry.count_state === "known_zero" || entry.count_state === "known")
    ? "known_zero"
    : "unobserved";
}

function liveStreamCountState(
  count: number,
  stream: string,
  retainsZeroProof: (stream: string) => boolean
): CountStateValue {
  if (count > 0) return "known";
  return retainsZeroProof(stream) ? "known_zero" : "unobserved";
}

// The caller has already authorized these instance IDs (a bounded page or one resolved connection).
async function readSummaryPageLiveCounts(pageIds: readonly string[]) {
  const scope = systemScope("live record counts for an authorized Sources summary page");
  return isPostgresStorageBackend()
    ? readPostgresRecordLiveCountsBatch(scope, getPostgresPool(), pageIds)
    : readSqliteRecordLiveCountsBatch(scope, getDb(), pageIds);
}

function seededRetainedCountState(
  { streams, retainsZeroProof }: ReturnType<typeof projectStoredRecordCounts>,
  totalRecords: number
): ConnectorRetainedCountSummary["total_records_state"] {
  if (totalRecords > 0) return "known";
  return aggregateCountState(streams?.map(({ stream }) => ({
    count_state: liveStreamCountState(0, stream, retainsZeroProof),
  })), totalRecords);
}

/**
 * The retained-count profile reads the manifest, saved evidence, live-count
 * override and latest acquisition batch in page-wide batches. It shares the
 * stored-count projection with the full profile.
 */
async function projectConnectorRetainedCountSummaryPage(
  rows: readonly ConnectorInstanceRow[],
  scope: PersonScope
): Promise<readonly ConnectorRetainedCountSummary[]> {
  const pageIds = rows.map((row) => row.connectorInstanceId);
  const [connectorRows, summaryEvidenceRead, liveCounts, latestBatchByInstanceIdRaw] = await Promise.all([
    listRegisteredConnectorRows(),
    readSummaryEvidenceRowsOrFailure(scope, pageIds),
    readSummaryPageLiveCounts(pageIds),
    Promise.resolve(getAcquisitionBatchStore().listByConnectionIds(pageIds, { limit: 1 })).catch(
      () => new Map<string, AcquisitionBatchRow[]>()
    ),
  ]);
  const latestBatchByInstanceId = latestBatchByInstanceIdRaw as ReadonlyMap<string, readonly AcquisitionBatchRow[]>;
  const manifestsByConnectorId = new Map(
    connectorRows.map((row) => [row.connector_id, resolveSummaryManifest(row.manifest).manifest])
  );
  const evidenceByInstanceId = buildEvidenceIndex(summaryEvidenceRead.rows);
  return rows.flatMap((instance): readonly ConnectorRetainedCountSummary[] => {
    const manifest = manifestsByConnectorId.get(instance.connectorId);
    if (!manifest) {
      return [];
    }
    const connectorDisplayName = dataSourceServiceName(manifest, instance.connectorId);
    const evidence = evidenceByInstanceId.get(instance.connectorInstanceId) ?? null;
    const measured = liveCounts.get(instance.connectorInstanceId) ?? null;
    const totalRecords = measured?.reduce((sum, entry) => sum + entry.liveCount, 0) ?? evidence?.total_records ?? 0;
    const storedCounts = projectStoredRecordCounts(evidence, manifest, instance);
    const totalRecordsState = measured === null
      ? storedCounts.totalState
      : seededRetainedCountState(storedCounts, totalRecords);
    const latestBatch = latestBatchByInstanceId.get(instance.connectorInstanceId)?.[0] ?? null;
    return [
      {
        acquisition_coverage: latestBatch ? { latest_batch: projectAcquisitionBatchSummary(latestBatch) } : null,
        connection_id: instance.connectorInstanceId,
        connector_display_name: connectorDisplayName,
        connector_id: instance.connectorId,
        connector_instance_id: instance.connectorInstanceId,
        display_name: projectedConnectionDisplayName({
          connectorDisplayName,
          sourceBinding: instance.sourceBinding,
          sourceKind: instance.sourceKind,
          storedDisplayName: instance.displayName,
        }),
        revoked_at: instance.revokedAt ?? null,
        source_visibility: deriveSourceVisibility(instance),
        status: instance.status,
        total_records: totalRecords,
        total_records_state: totalRecordsState,
      },
    ];
  });
}

/**
 * Project an already-authorized identity page. Both the public keyset route
 * and fleet health use this one batch/evidence path; fleet health supplies
 * the exact inventory it already read for its scope rather than querying the
 * same identity pages again.
 */
async function projectConnectorSummaryIdentityPage(
  controller: ControllerLike | null | undefined,
  {
    includeRunSummaries,
    onProjectedSummary,
    scope,
    ownerGaps,
    rows,
  }: {
    readonly includeRunSummaries: ConnectorRunSummaryInclusion;
    readonly onProjectedSummary?: (input: {
      readonly canonicalEvidenceRevision: string;
      readonly runtime: EphemeralBrowserRuntimeProjection | null;
      readonly summary: ConnectorSummary;
    }) => Promise<void>;
    readonly scope: PersonScope;
    readonly rows: readonly ConnectorInstanceRow[];
    /** Owner-only gap reads for the signed-in person; background work passes none. */
    readonly ownerGaps?: OwnerGapReader;
  }
): Promise<readonly ConnectorSummary[]> {
  if (rows.some((row) => row.ownerSubjectId !== scope.personId)) {
    throw new Error("Source summary page contains a connection outside its verified owner scope");
  }
  const pageIds = rows.map((row) => row.connectorInstanceId);
  const [pageEvidence, liveCounts, deps, activeConnectionCounts] = await Promise.all([
    loadPageProductEvidence(scope, pageIds, ownerGaps),
    readSummaryPageLiveCounts(pageIds),
    // The evidence is the owner's own: this page is already that owner's.
    loadConnectorSummaryProjectionDeps(controller, scope, {
      connectorIds: rows.map((row) => row.connectorId),
      connectorInstanceIds: pageIds,
      includeRunSummaries,
      readNewestRun: async (sourceId, instanceId) =>
      (await listSpineCorrelations("run", { connectorInstanceId: instanceId, limit: 1, sourceId, sourceKind: "connector", subjectId: scope.personId })).summaries[0],
    }),
    // The legacy connector-wide run fallback needs only active sibling
    // cardinality for connector ids represented on this page. Ask the store
    // for that aggregate directly; never walk the owner's full inventory.
    Promise.resolve(
      getConnectorInstanceStore().countActiveByOwnerConnectorIds(
        scope.personId,
        rows.map((row) => row.connectorId)
      )
    ),
  ]);
  const pageDeps: ConnectorSummaryProjectionDeps = {
    ...deps,
    pageProductEvidence: pageEvidence.product,
    retainedSizeSnapshot: pageEvidence.retainedSizeSnapshot,
  };
  // `public_listing` governs OFFER/DISCOVERY and auto-enrollment only; it has no
  // say over connections the owner has already created. This page is exactly
  // that owner inventory, so the sibling-cardinality count is the plain active
  // count — filtering it by catalog listability made an unlisted connector's
  // singleton count 0 and silently denied it the legacy connector-wide run
  // evidence `canUseConnectorWideRunSummaryFallback` grants every other
  // single-connection connector.
  //
  // The page is built from owner-visible identities the keyset query already
  // returned, so every row here is a row that will be returned: no post-LIMIT
  // visibility filter, and therefore no page that silently shrinks while
  // reporting a pre-filter `has_more`. The `.filter` below removes only rows
  // whose manifest is entirely absent — a projection that cannot be built at
  // all, not a visibility policy.
  const manualStarts = await readManualStartAdmissions(controller, rows, pageDeps.manifestsByConnectorId, scope);
  return (
    await runWithConcurrency(rows, LIST_CONNECTOR_SUMMARIES_CONCURRENCY, async (instance) => {
      let runtime: EphemeralBrowserRuntimeProjection | null = null;
      const summary = await projectConnectorSummaryForInstance(instance, pageDeps, {
        activeVisibleConnectionCount: activeConnectionCounts.get(instance.connectorId) ?? 0,
        liveCounts: liveCounts.get(instance.connectorInstanceId) ?? null,
        manualStart: manualStarts.get(instance.connectorInstanceId) ?? null,
        onRuntimeProjected: (projectedRuntime) => {
          runtime = projectedRuntime;
        },
      });
      if (summary && onProjectedSummary) {
        const evidence = pageDeps.evidenceByInstanceId.get(instance.connectorInstanceId);
        if (!evidence) {
          throw new Error(
            `Cannot publish connector list summary without canonical evidence: ${instance.connectorInstanceId}`
          );
        }
        await onProjectedSummary({
          canonicalEvidenceRevision: evidence.canonical_evidence_revision,
          runtime,
          summary,
        });
      }
      return summary;
    })
  ).filter((summary): summary is ConnectorSummary => summary !== null);
}

/**
 * Rebuild and publish the complete owner-list item for one bounded set of
 * canonical connection ids. The existing summary synthesizer is the only
 * health/verdict calculation; this helper only supplies its result to the
 * revision-fenced terminal projection writer.
 */
/**
 * Page summary synthesis starts from immutable owner-visible identities. It
 * deliberately does not use the all-list synthesizer: every durable product
 * fact is gathered once through exact-id batch APIs and the page is never put
 * into the rendered-summary cache.
 */
interface ListConnectorSummaryPageOptions {
  readonly after?: ConnectorIdentityPageBoundary | null;
  /**
   * Optional owner-scoped filter narrowing this SAME keyset page to one
   * connector's connections, OR a bounded SET of connectors (design doc
   * add-source-perf-design-agy-0730.md "Minimal contract": 1..100 canonical
   * distinct ids). Composes with `limit`/`cursor` unconditionally (fixed
   * query family — see `SQLITE_OWNER_VISIBLE_IDENTITY_PAGE_SQL`/`_SET_SQL`).
   * Distinct from the `?connection=` exact-connection selector: `connectorId`
   * still returns a keyset PAGE (0, 1, or many rows across one or more
   * calls), never a single resolved connection. A cursor issued under one
   * `connectorId` scope is not valid for a request omitting it, naming a
   * different connector, or naming a different set — see
   * `encodeConnectorSummaryPageCursor`'s `connectorId` binding.
   */
  readonly connectorId?: string | readonly string[] | null;
  readonly includeRunSummaries?: ConnectorRunSummaryInclusion;
  readonly limit: number;
  readonly scope: PersonScope;
  /** Owner-only gap reads for the signed-in person; background work passes none. */
  readonly ownerGaps?: OwnerGapReader;
  /**
   * Named semantic profile (Fable ruling §8). `undefined` = the full
   * (`detail`-shaped) response, unchanged. `identity_inventory` = R8.1's
   * pure identity + stream-membership profile. `retained_count_summary` =
   * R4/R5's identity + total_records/total_records_state/acquisition_coverage
   * profile for Add Source. Both option-gate which dependency families
   * load — the same pattern `includeRunSummaries` already establishes, never
   * a second projection implementation.
   */
  readonly profile?: ConnectorSummaryPageProfile;
}

interface ListConnectorSourcesSummaryPageOptions {
  readonly after?: ConnectorIdentityPageBoundary | null;
  readonly includeRunSummaries?: ConnectorRunSummaryInclusion;
  readonly limit: number;
  readonly scope: PersonScope;
  /** Owner-only gap reads for the signed-in person; background work passes none. */
  readonly ownerGaps?: OwnerGapReader;
}

interface ListConnectorSummaryPageResult<TSummary> {
  readonly data: readonly TSummary[];
  readonly has_more: boolean;
  /** Internal exact identity inventory for callers composing a complete-page
   * verdict.  It never crosses the route envelope. */
  readonly inventory: readonly ConnectorInstanceRow[];
  readonly next_cursor: string | null;
}

export function listConnectorSummaryPage(
  controller: ControllerLike | null | undefined,
  options: ListConnectorSummaryPageOptions & { readonly profile: "identity_inventory" }
): Promise<ListConnectorSummaryPageResult<ConnectorIdentityInventorySummary>>;
export function listConnectorSummaryPage(
  controller: ControllerLike | null | undefined,
  options: ListConnectorSummaryPageOptions & { readonly profile: "retained_count_summary" }
): Promise<ListConnectorSummaryPageResult<ConnectorRetainedCountSummary>>;
export function listConnectorSummaryPage(
  controller: ControllerLike | null | undefined,
  options: ListConnectorSummaryPageOptions & { readonly profile?: undefined }
): Promise<ListConnectorSummaryPageResult<ConnectorSummary>>;
export async function listConnectorSummaryPage(
  controller: ControllerLike | null | undefined,
  {
    after = null,
    connectorId = null,
    includeRunSummaries = "singleton-active",
    limit,
    scope,
    ownerGaps,
    profile,
  }: ListConnectorSummaryPageOptions
): Promise<
  | ListConnectorSummaryPageResult<ConnectorSummary>
  | ListConnectorSummaryPageResult<ConnectorIdentityInventorySummary>
  | ListConnectorSummaryPageResult<ConnectorRetainedCountSummary>
> {
  const identityPage = await listOwnerVisibleConnectorInstancePage(scope.personId, { after, connectorId, limit });
  let data:
    | readonly ConnectorSummary[]
    | readonly ConnectorIdentityInventorySummary[]
    | readonly ConnectorRetainedCountSummary[];
  if (profile === "identity_inventory") {
    data = await projectConnectorIdentityInventoryPage(identityPage.rows, scope, !after && !identityPage.hasMore);
  } else if (profile === "retained_count_summary") {
    data = await projectConnectorRetainedCountSummaryPage(identityPage.rows, scope);
  } else {
    data = await projectConnectorSummaryIdentityPage(controller, {
      includeRunSummaries,
      scope,
      rows: identityPage.rows,
      ...(ownerGaps ? { ownerGaps } : {}),
    });
  }
  const last = identityPage.rows.at(-1);
  // The runtime branch above already guarantees `data`'s element type matches
  // `profile`; the two-overload public signature exists so callers that omit
  // `profile` keep inferring the narrow `ConnectorSummary[]` result without a
  // cast at every existing call site.
  return {
    data,
    has_more: identityPage.hasMore,
    inventory: identityPage.rows,
    next_cursor:
      identityPage.hasMore && last?.createdAt
        ? encodeConnectorSummaryPageCursor(
            {
              connectorId: last.connectorId,
              connectorInstanceId: last.connectorInstanceId,
              createdAt: last.createdAt,
            },
            scope.personId,
            undefined,
            connectorId
          )
        : null,
  } as
    | ListConnectorSummaryPageResult<ConnectorSummary>
    | ListConnectorSummaryPageResult<ConnectorIdentityInventorySummary>
    | ListConnectorSummaryPageResult<ConnectorRetainedCountSummary>;
}

/**
 * Sources-page-only sibling of {@link listConnectorSummaryPage}: reads the
 * bounded identity page through {@link listSourcesVisibleConnectorInstancePage}
 * instead of {@link listOwnerVisibleConnectorInstancePage}, so a pure
 * recovered historical fragment is excluded BEFORE `LIMIT` and `has_more`/
 * `next_cursor` are computed only over rows this page will render. Always
 * the full `detail`-shaped `ConnectorSummary` profile (the Sources page's
 * only consumer) — no `connectorId`/`profile` axis, since the Sources list
 * never scopes by connector and always renders the full passport shape.
 */
export async function listConnectorSourcesSummaryPage(
  controller: ControllerLike | null | undefined,
  { after = null, includeRunSummaries = "singleton-active", limit, scope, ownerGaps }: ListConnectorSourcesSummaryPageOptions
): Promise<ListConnectorSummaryPageResult<ConnectorSummary>> {
  const identityPage = await listSourcesVisibleConnectorInstancePage(scope.personId, { after, limit });
  const data = await projectConnectorSummaryIdentityPage(controller, {
    includeRunSummaries,
    scope,
    rows: identityPage.rows,
    ...(ownerGaps ? { ownerGaps } : {}),
  });
  const serviceNames = new Map(data.map(row => [row.connector_id, row.connector_display_name]));
  const bindings = await getConnectorInstanceStore().listOwnerVisibleAccountBindings(scope.personId, [...serviceNames.keys()]);
  const labels = summaryAccountLabels(bindings, serviceNames);
  const siblings = siblingServices(bindings);
  const archives = await summaryArchives(bindings, serviceNames, labels);
  const last = identityPage.rows.at(-1);
  return {
    data: data.map(row => {
      const accountLabel = labels.get(row.connection_id);
      const archive = archives.get(row.connection_id);
      return {
        ...row,
        ...(accountLabel === undefined ? {} : { connection_account_label: accountLabel }),
        connection_has_sibling: siblings.has(row.connector_id) && row.source_visibility === "active",
        ...(archive ? { archive } : {}),
      };
    }),
    has_more: identityPage.hasMore,
    inventory: identityPage.rows,
    next_cursor:
      identityPage.hasMore && last?.createdAt
        ? encodeConnectorSummaryPageCursor(
            {
              connectorId: last.connectorId,
              connectorInstanceId: last.connectorInstanceId,
              createdAt: last.createdAt,
            },
            scope.personId,
            undefined,
            null,
            true
          )
        : null,
  };
}

/**
 * Result of resolving a connector_id to at most one owner connection
 * (design.md "Central consumer and cache boundary"): a connector-keyed
 * lookup with zero or multiple visible connections must never merge/sum
 * sibling evidence, so this resolution is a single shared decision every
 * connector-keyed consumer (route id resolution, catalog detail) makes the
 * same way.
 */
interface ConnectorIdResolution {
  /** The single unambiguous match, or `null` when zero or multiple exist. */
  readonly match: ConnectorInstanceRow | null;
  /** Count of connections whose `connectorId` equals the target id. */
  readonly matchCount: number;
}

// Resolve a connector_id to at most one owner connection, unambiguously.
// Exact stable connection identity (`connectorInstanceId === routeId`) is
// preferred; connector-id fallback is allowed only when exactly one
// connection shares that connector_id — otherwise a connector-key route
// would silently pick the first source and attach sibling evidence to it.
function resolveUnambiguousConnectionForConnectorId(
  rows: readonly ConnectorInstanceRow[],
  routeId: string
): ConnectorIdResolution {
  const exact = rows.find((instance) => instance.connectorInstanceId === routeId) ?? null;
  if (exact) {
    return { match: exact, matchCount: 1 };
  }
  const connectorMatches = rows.filter((instance) => instance.connectorId === routeId);
  return {
    match: connectorMatches.length === 1 ? (connectorMatches[0] ?? null) : null,
    matchCount: connectorMatches.length,
  };
}

/**
 * Resolve `routeId` to at most one owner-visible connection WITHOUT reading
 * the owner's complete connection inventory. `routeId` may be either an
 * exact `connector_instance_id` (the common case — a point lookup) or a
 * `connector_id` that happens to have exactly one visible connection (the
 * fallback `resolveUnambiguousConnectionForConnectorId` already supported,
 * preserved here). Both branches are bounded by the number of connections
 * actually sharing this one `connector_id`, never by fleet size.
 *
 * Terminal-gate revision (2026-07-29): this replaces the prior
 * `listOwnerVisibleConnectorInstances(REFERENCE_OWNER_SUBJECT_ID)` fleet-wide
 * read both `getConnectorSummaryForRoute` and `getConnectorDetail` used to do
 * merely to resolve one id — the same "read everything to find one thing"
 * anti-pattern the gate rejected for the unscoped list route.
 */
async function resolveOwnerVisibleConnectionForRoute(
  routeId: string,
  ownerSubjectId: string
): Promise<ConnectorIdResolution> {
  const store = getConnectorInstanceStore();
  const exact = await Promise.resolve(store.get(routeId));
  // The exact-id fast path bypasses the paged listing query entirely, so it
  // must apply the SAME retired-setup-shell visibility rule that query's SQL
  // enforces (terminal-gate revision, 2026-07-29 fallout fix): a `revoked`
  // browser-enrollment-shell/static-secret-draft/manual-upload-draft row is
  // hidden from every owner-visible read surface, not just the list.
  if (exact && exact.ownerSubjectId === ownerSubjectId && isOwnerVisibleConnectorInstance(exact)) {
    // A grouped fragment's own source-detail route resolves to its canonical
    // sibling's row (one logical account, one detail page) rather than
    // rendering the fragment's own identity/evidence — mirrors the Sources
    // list's exclusion (`listSourcesVisibleIdentityPage`) so a bookmarked or
    // typed `/sources/<fragment-id>` URL lands on the same connection Sources
    // shows, instead of a page Sources never links to.
    const groups = isPostgresStorageBackend()
      ? await loadOwnerConnectorInstanceGroupsPostgres(ownerSubjectId)
      : loadOwnerConnectorInstanceGroupsSqlite(ownerSubjectId);
    const canonicalId = resolveCanonicalConnectorInstanceId(exact.connectorInstanceId, groups);
    if (canonicalId !== exact.connectorInstanceId) {
      const canonical = await Promise.resolve(store.get(canonicalId));
      if (
        canonical &&
        canonical.ownerSubjectId === ownerSubjectId &&
        isOwnerVisibleConnectorInstance(canonical)
      ) {
        return { match: canonical as unknown as ConnectorInstanceRow, matchCount: 1 };
      }
    }
    return { match: exact as unknown as ConnectorInstanceRow, matchCount: 1 };
  }
  // Not an exact connector_instance_id (or owned by a different subject —
  // never leak a match across owners). Fall back to the connector_id page,
  // filtered to exactly this id: bounded by however many connections share
  // this one connector_id (typically 0 or 1), never by fleet size.
  const page = await listOwnerVisibleConnectorInstancePage(ownerSubjectId, {
    connectorId: routeId,
    limit: CONNECTOR_SUMMARY_PAGE_LIMIT_MAX,
  });
  return resolveUnambiguousConnectionForConnectorId(page.rows, routeId);
}

// Resolve one configured connection from a record-subpage route id and project
// only that connection. Exact stable connection identity is preferred. Connector
// id fallback is allowed only when it is unambiguous; otherwise a connector-key
// route would silently pick the first source and attach sibling evidence to it.
export function getConnectorSummaryForRoute(
  routeId: string,
  controller: ControllerLike | null | undefined,
  options: { readonly scope?: PersonScope; readonly profile: "identity_inventory" }
): Promise<ConnectorIdentityInventorySummary | null>;
export function getConnectorSummaryForRoute(
  routeId: string,
  controller: ControllerLike | null | undefined,
  options: { readonly scope?: PersonScope; readonly profile: "retained_count_summary" }
): Promise<ConnectorRetainedCountSummary | null>;
export function getConnectorSummaryForRoute(
  routeId: string,
  controller?: ControllerLike | null,
  options?: { readonly scope?: PersonScope; readonly profile?: ConnectorSummaryPageProfile; readonly ownerGaps?: OwnerGapReader }
): Promise<ConnectorSummary | null>;
export async function getConnectorSummaryForRoute(
  routeId: string,
  controller?: ControllerLike | null,
  options: { readonly scope?: PersonScope; readonly profile?: ConnectorSummaryPageProfile; readonly ownerGaps?: OwnerGapReader } = {}
): Promise<ConnectorSummary | ConnectorIdentityInventorySummary | ConnectorRetainedCountSummary | null> {
  // The person whose connection this is. A caller with a request passes the
  // read authority's data owner; a background caller without one keeps the
  // install owner it always read.
  const scope = scopeOrInstallOwner(options.scope);
  const { match } = await resolveOwnerVisibleConnectionForRoute(routeId, scope.personId);
  if (match === null) {
    return null;
  }
  if (options.profile === "identity_inventory") {
    const rows = await projectConnectorIdentityInventoryPage([match], scope, false);
    return rows[0] ?? null;
  }
  if (options.profile === "retained_count_summary") {
    const rows = await projectConnectorRetainedCountSummaryPage([match], scope);
    return rows[0] ?? null;
  }
  // Scoped to exactly the one resolved connection: by this point the
  // unambiguous match is already known, so the observation barrier must not
  // pay for a complete census of every other connection the owner has.
  const deps = await loadConnectorSummaryProjectionDeps(controller, scope, {
    connectorInstanceIds: [match.connectorInstanceId],
    includeRunSummaries: true,
    readNewestRun: async (sourceId, instanceId) =>
      (await listSpineCorrelations("run", { connectorInstanceId: instanceId, limit: 1, sourceId, sourceKind: "connector", subjectId: scope.personId })).summaries[0],
  });
  // Bounded aggregate, scoped to exactly this one connector_id — the SAME
  // store call `listConnectorSummaryPage` already uses for every connector_id
  // on its page, never a fleet-wide in-memory count.
  const activeConnectionCounts = await Promise.resolve(
    getConnectorInstanceStore().countActiveByOwnerConnectorIds(scope.personId, [match.connectorId])
  );
  // Plain active sibling cardinality, ungated: `match` is a connection the owner
  // already created and this route addressed it directly, so catalog listability
  // is not a factor in either including the row or counting its siblings.
  const liveCounts = await readSummaryPageLiveCounts([match.connectorInstanceId]);
  const manualStarts = await readManualStartAdmissions(controller, [match], deps.manifestsByConnectorId, scope);
  return projectConnectorSummaryForInstance(match, deps, {
    activeVisibleConnectionCount: activeConnectionCounts.get(match.connectorId) ?? 0,
    liveCounts: liveCounts.get(match.connectorInstanceId) ?? null,
    manualStart: manualStarts.get(match.connectorInstanceId) ?? null,
    ...(options.ownerGaps ? { ownerGaps: options.ownerGaps } : {}),
  });
}

/**
 * Honest empty `ConnectorDetail` for the `unresolved`/`ambiguous` resolution
 * states (design.md "Central consumer and cache boundary"): a connector-keyed
 * catalog detail with zero or multiple visible connections omits connection
 * health/counts rather than merging/summing sibling evidence. Every field
 * below driven by connection evidence (health/verdict/owner-state/records/
 * runs/schedule) is a genuine "no evidence for one connection" value — the
 * same empty shapes `buildConnectorFreshness`/`projectConnectorSummaryConnectionHealth`
 * already use elsewhere to represent unobserved evidence — never a
 * connector-wide read of that evidence. Also reused (with `resolution:
 * "resolved"`) for the rare case where exactly one connection resolves but
 * `projectConnectorSummaryForInstance` itself declines to synthesize a
 * summary for it (see the caller).
 *
 * `manifest_excerpt`/`streams` are the one exception: declared stream names
 * are connector-level catalog facts owned by the registered manifest, not
 * per-connection evidence — they exist and are knowable with zero
 * connections, same as `display_name`/`manifest_version` below. Omitting
 * them here would conflate "no connection to report per-connection counts
 * for" with "no connector registered", which is the 404 case this function
 * is never reached for. Each stream still carries genuinely unresolvable
 * per-connection facts (`record_count`/`last_updated`) as `null`, via the
 * same honest-unobserved shape `buildStreamSummary` uses for a resolved
 * connection's undeclared/never-observed stream.
 */
function buildUnresolvedConnectorDetail(
  connectorId: string,
  manifest: ConnectorManifest,
  resolution: ConnectorDetail["connection_resolution"]
): ConnectorDetail {
  // Zero or multiple visible connections: no single connection's evidence is
  // resolvable, so this OMITS connection health/counts entirely rather than
  // fabricating a connector-wide merge or a zeroed snapshot (design.md
  // "Central consumer and cache boundary" — zero is a real count claim, not
  // the same thing as "unresolvable"). No health/verdict/owner-state
  // synthesis is performed at all — there is no connection to synthesize
  // evidence FOR.
  return {
    acquisition_coverage: null,
    collection_report: [],
    connection_health: null,
    connection_id: connectorId,
    connection_resolution: resolution,
    connector_id: connectorId,
    coverage_as_of: null,
    display_name: manifest.display_name || connectorId,
    freshness: { status: "unknown" },
    last_run: null,
    last_successful_run: null,
    manifest_excerpt: buildManifestExcerpt(manifest),
    manifest_version: manifest.version || null,
    next_action: null,
    object: "ref_connector_detail",
    owner_state: null,
    recent_runs: [],
    rendered_verdict: null,
    schedule: null,
    streams: (manifest.streams || []).map((stream) => buildStreamSummary(stream, null)),
    total_records: null,
    total_records_state: "unobserved",
  };
}

export async function getConnectorDetail(
  connectorId: string,
  controller: ControllerLike | null | undefined,
  options: { readonly scope?: PersonScope; readonly ownerGaps?: OwnerGapReader } = {}
): Promise<ConnectorDetail> {
  // The person whose connection this is; a caller without a request keeps the
  // install owner it always read.
  const scope = scopeOrInstallOwner(options.scope);
  const manifest = (await getConnectorManifest(connectorId)) as ConnectorManifest | null;
  if (!manifest) {
    throw new RefControlError(`Unknown connector: ${connectorId}`, "not_found");
  }
  // Resolve to at most one owner connection the SAME way
  // `getConnectorSummaryForRoute` does (design.md "Central consumer and
  // cache boundary"): a connector-keyed lookup with zero or multiple visible
  // connections must never merge/sum sibling evidence. Reuse the shared
  // resolver rather than a divergent connector-wide read — bounded to a
  // point lookup plus (at most) one connector_id-filtered page, never the
  // full owner fleet.
  const { match, matchCount } = await resolveOwnerVisibleConnectionForRoute(connectorId, scope.personId);
  if (match === null) {
    return buildUnresolvedConnectorDetail(connectorId, manifest, matchCount === 0 ? "unresolved" : "ambiguous");
  }
  // Scoped to exactly the one resolved connection, same rationale as
  // `getConnectorSummaryForRoute` above: the unambiguous match is already
  // known by this point, so the barrier must not census every connection.
  const deps = await loadConnectorSummaryProjectionDeps(controller, scope, {
    connectorInstanceIds: [match.connectorInstanceId],
    includeRunSummaries: true,
    readNewestRun: async (sourceId, instanceId) =>
      (await listSpineCorrelations("run", { connectorInstanceId: instanceId, limit: 1, sourceId, sourceKind: "connector", subjectId: scope.personId })).summaries[0],
  });
  // Bounded aggregate scoped to exactly this one connector_id: plain
  // `status === "active"` sibling cardinality, which is exactly what this store
  // aggregate counts. Never a fleet-wide in-memory count.
  const activeVisibleConnectionCounts = await Promise.resolve(
    getConnectorInstanceStore().countActiveByOwnerConnectorIds(scope.personId, [match.connectorId])
  );
  const liveCounts = await readSummaryPageLiveCounts([match.connectorInstanceId]);
  const manualStarts = await readManualStartAdmissions(controller, [match], deps.manifestsByConnectorId, scope);
  const summary = await projectConnectorSummaryForInstance(match, deps, {
    activeVisibleConnectionCount: activeVisibleConnectionCounts.get(match.connectorId) ?? 0,
    liveCounts: liveCounts.get(match.connectorInstanceId) ?? null,
    manualStart: manualStarts.get(match.connectorInstanceId) ?? null,
    ...(options.ownerGaps ? { ownerGaps: options.ownerGaps } : {}),
  });
  if (isNullish(summary)) {
    // The connection resolved unambiguously, but the barrier-backed
    // projection still declined to synthesize a summary for it (e.g. the
    // connector manifest failed to resolve at all). This is a different
    // condition from zero/multiple connections — one real connection
    // exists — so `connection_resolution` stays `resolved`, fed the same
    // honest-empty evidence as the no-connection case.
    return buildUnresolvedConnectorDetail(connectorId, manifest, "resolved");
  }
  return {
    acquisition_coverage: summary.acquisition_coverage,
    collection_report: summary.collection_report,
    connection_health: summary.connection_health,
    connection_id: summary.connector_instance_id,
    connection_resolution: "resolved",
    connector_id: summary.connector_id,
    coverage_as_of: summary.coverage_as_of,
    display_name: summary.display_name,
    freshness: summary.freshness,
    last_run: summary.last_run,
    last_successful_run: summary.last_successful_run,
    ...(summary.left_out_streams ? { left_out_streams: summary.left_out_streams } : {}),
    scheduled_failure_streak: summary.scheduled_failure_streak ?? null,
    manifest_excerpt: buildManifestExcerpt(manifest),
    manifest_version: summary.manifest_version,
    next_action: summary.next_action,
    object: "ref_connector_detail",
    owner_state: summary.owner_state,
    recent_runs: summary.last_run ? [summary.last_run] : [],
    rendered_verdict: summary.rendered_verdict,
    schedule: summary.schedule,
    streams: (manifest.streams || []).map((stream) => {
      const streamRecord = summary.stream_records.find((entry) => entry.stream === stream.name) ?? null;
      return buildStreamSummary(
        stream,
        streamRecord
          ? {
              count_state: streamRecord.count_state,
              freshness: summary.freshness,
              last_updated: streamRecord.last_updated,
              record_count: streamRecord.record_count,
            }
          : null,
        summary.freshness
      );
    }),
    total_records: summary.total_records,
    total_records_state: summary.total_records_state ?? "unobserved",
  };
}

// ─── Connection-scoped diagnostics ───────────────────────────────────────────
//
// `getOwnerConnectionDiagnostics` is the single, connection-scoped diagnostics
// read shared by the browser owner-session surface and the owner-agent bearer
// REST surface (`GET /v1/owner/connections/:connectionId/diagnostics`). It is
// the connection-scoped primitive the owner-agent control design requires for
// `inspect_diagnostics` (design.md "Deferred: connection-scoped diagnostics
// needs a per-connection health primitive" / "Connection-scoped vs owner-wide
// boundary").
//
// It is connection-scoped: it derives entirely from the ONE `ConnectorSummary`
// whose `connector_instance_id` matches the addressed `connection_id`, looked up
// among the connections of the `scope` person the caller passes (the route has
// already checked that person owns it; without one, the install owner's, which
// is what a background caller reads). `listConnectorSummaries` already projects per-configured-
// connection rows that carry no sibling-connection or device-exporter-subsystem
// state, so selecting one row cannot leak another connection's diagnostics. This
// is the structural distinction from `GET /_ref/device-exporters/diagnostics`,
// which is device-rooted (every device, every source-instance for the owner) and
// therefore over-broad for a `connection_id`-addressed read.
//
// The response carries the last run status, last successful run, last successful
// ingest time, current schedule state, freshness, the typed connection health
// classification, and the same rendered verdict / required-action projection
// the console uses — all for exactly one binding.
// Returns `null` when no configured connection matches the id, so the caller can
// map a miss to a typed 404 instead of fabricating an empty diagnostic.

export interface OwnerConnectionDiagnosticsRun {
  readonly failure_reason: string | null;
  readonly finished_at: string | null;
  readonly run_id: string | null;
  readonly started_at: string | null;
  readonly status: string;
}

export interface OwnerConnectionDiagnosticsHealth {
  readonly axes: ConnectionHealthSnapshot["axes"];
  readonly badges: ConnectionHealthSnapshot["badges"];
  /** What `axes.coverage` is a fact about; the same value as the top-level `coverage_as_of`. */
  readonly coverage_as_of: LocalCoverageAsOf | null;
  readonly last_success_at: string | null;
  readonly next_attempt_at: string | null;
  readonly reason_code: string | null;
  readonly state: ConnectionHealthSnapshot["state"];
}

// Owner-only recovery diagnostics derived from durable detail-gap rows. This is
// a bounded diagnostic summary, not record data: locators, payloads, URLs, and
// credentials never leave the gap store. `read_limit` is surfaced so counts from
// a bounded read are not presented as exact when the read hits the cap;
// `unreadable` distinguishes "could not read the gap store" from "no backlog".
export interface OwnerConnectionDiagnosticsRecovery {
  readonly admission: RecoveryAdmissionDiagnostics;
  readonly read_limit: number | null;
  readonly stall: RecoveryStallObservation;
  readonly unreadable: boolean;
}

export interface OwnerConnectionDiagnostics {
  readonly connection_id: string;
  readonly connector_id: string;
  readonly connector_key: string;
  /**
   * What the coverage in `health.axes` and `rendered_verdict` is a fact
   * about. See {@link ConnectorSummary.coverage_as_of}.
   */
  readonly coverage_as_of: LocalCoverageAsOf | null;
  readonly display_name: string | null;
  readonly freshness: Freshness;
  readonly health: OwnerConnectionDiagnosticsHealth;
  readonly last_ingest_at: string | null;
  readonly last_run: OwnerConnectionDiagnosticsRun | null;
  readonly last_successful_run: OwnerConnectionDiagnosticsRun | null;
  readonly object: "owner_connection_diagnostics";
  readonly recovery: OwnerConnectionDiagnosticsRecovery;
  readonly rendered_verdict: RenderedVerdict;
  readonly schedule: { readonly enabled: boolean; readonly interval_seconds: number | null } | null;
}

// Map a bounded pending-gap summary onto the pure `RecoveryGapRow` the
// recovery-decision helpers read. The connector id is injected from the read
// scope (the summary projection omits it) so `resolveRecoveryAdmission` can
// always derive a work domain; every other field is durable non-secret
// class/timing/attempt metadata.
function pendingGapToRecoveryRow(gap: PendingDetailGapSummary, connectorId: string): RecoveryGapRow {
  return {
    attempt_count: typeof gap.attempt_count === "number" ? gap.attempt_count : null,
    connector_id: connectorId,
    connector_instance_id: typeof gap.connector_instance_id === "string" ? gap.connector_instance_id : null,
    last_attempt_at: typeof gap.last_attempt_at === "string" ? gap.last_attempt_at : null,
    next_attempt_after: typeof gap.next_attempt_after === "string" ? gap.next_attempt_after : null,
    reason: typeof gap.reason === "string" ? gap.reason : null,
    ...(typeof gap.retryable === "boolean" ? { retryable: gap.retryable } : {}),
    status: typeof gap.status === "string" ? gap.status : null,
    stream: typeof gap.stream === "string" ? gap.stream : null,
    updated_at: zoneStoredUtcTimestamp(typeof gap.updated_at === "string" ? gap.updated_at : null),
  };
}

// Bound applied to the cooldown-inclusive pending read below. A hit on this
// bound marks the read as a floor, consistent with the other bounded gap reads.
const RECOVERY_DIAGNOSTICS_READ_LIMIT = 100;

// Build the owner-only recovery-admission diagnostics for one connection.
//
// This reads pending gaps regardless of their `next_attempt_after` eligibility
// floor. An ordinary "eligible now" read would hide a whole backlog that is
// cooling down, so diagnostics could not answer "waiting until <time>".
// Observe-only: it computes evidence and never admits work or mutates a row.
async function buildOwnerConnectionDiagnosticsRecovery(
  connectorId: string,
  connectorInstanceId: string,
  nowMs: number
): Promise<OwnerConnectionDiagnosticsRecovery> {
  try {
    const store = getDefaultConnectorDetailGapStore() as ConnectorDetailGapStoreLike;
    const pending = await Promise.resolve(
      store.listPendingGaps({
        connectorId,
        connectorInstanceId,
        includeNonRetryable: true,
        limit: RECOVERY_DIAGNOSTICS_READ_LIMIT,
        now: "9999-12-31T23:59:59.999Z",
      })
    );
    const rows: RecoveryGapRow[] = pending.map((gap) => pendingGapToRecoveryRow(gap, connectorId));
    return {
      admission: summarizeRecoveryAdmissionDiagnostics(rows, { nowMs }),
      read_limit: RECOVERY_DIAGNOSTICS_READ_LIMIT,
      stall: deriveRecoveryStall(rows, { cadenceWindowMs: RECOVERY_STALL_CADENCE_MS, nowMs }),
      unreadable: false,
    };
  } catch {
    return emptyRecoveryDiagnostics(true);
  }
}

function emptyRecoveryDiagnostics(unreadable: boolean): OwnerConnectionDiagnosticsRecovery {
  return {
    admission: { admitted: 0, candidates: 0, deferred: 0 },
    read_limit: RECOVERY_DIAGNOSTICS_READ_LIMIT,
    stall: { eligibleCandidates: 0, lastAttemptAt: null, stalled: false },
    unreadable,
  };
}

// Projects a `ConnectorRunSummary` to the diagnostics-facing run shape. Only the
// non-secret status/timing/run-id fields are surfaced; gap arrays and event
// counts stay in the richer summary surface.
function projectDiagnosticsRun(run: ConnectorRunSummary | null): OwnerConnectionDiagnosticsRun | null {
  if (!run) {
    return null;
  }
  return {
    failure_reason: run.failure_reason ?? null,
    finished_at: run.finished_at ?? null,
    run_id: run.run_id ?? null,
    started_at: run.started_at,
    status: run.status,
  };
}

// Narrows the opaque schedule projection to the connection-scoped enabled +
// interval state. The full schedule object carries more (jitter, timestamps),
// but the diagnostics read only needs whether the schedule is paused and its
// cadence, which is what the typed health classification already consumes.
function projectDiagnosticsSchedule(schedule: unknown): { enabled: boolean; interval_seconds: number | null } | null {
  if (!schedule || typeof schedule !== "object") {
    return null;
  }
  const row = schedule as { enabled?: unknown; interval_seconds?: unknown };
  if (typeof row.enabled !== "boolean") {
    return null;
  }
  return {
    enabled: row.enabled,
    interval_seconds: typeof row.interval_seconds === "number" ? row.interval_seconds : null,
  };
}

export async function getOwnerConnectionDiagnostics(
  connectorInstanceId: string,
  controller: ControllerLike | null | undefined,
  options: { readonly scope?: PersonScope }
): Promise<OwnerConnectionDiagnostics | null> {
  const summary = await getConnectorSummaryForRoute(connectorInstanceId, controller, options);
  if (!summary) {
    return null;
  }
  const health = summary.connection_health;
  // Recovery-admission diagnostics for exactly this connection. Scoped to
  // `summary.connection_id` (the resolved connector_instance_id) so "why did
  // recovery not run" is answered for this binding, never a sibling backlog.
  const recovery = await buildOwnerConnectionDiagnosticsRecovery(
    summary.connector_id,
    summary.connection_id,
    Date.now()
  );
  return {
    connection_id: summary.connection_id,
    connector_id: summary.connector_id,
    connector_key: summary.connector_id,
    coverage_as_of: summary.coverage_as_of,
    display_name: summary.display_name,
    freshness: summary.freshness,
    health: {
      axes: health.axes,
      badges: health.badges,
      coverage_as_of: health.coverage_as_of,
      last_success_at: health.last_success_at,
      next_attempt_at: health.next_attempt_at,
      reason_code: health.reason_code,
      state: health.state,
    },
    // Last successful ingest time for push-mode (local-device) connections.
    // `null` for scheduler-managed connections with no device heartbeat, which
    // is the honest "no ingest evidence on this connection" state — never a
    // sibling connection's ingest time.
    last_ingest_at: summary.local_device_progress?.last_ingest_at ?? null,
    last_run: projectDiagnosticsRun(summary.last_run),
    last_successful_run: projectDiagnosticsRun(summary.last_successful_run),
    object: "owner_connection_diagnostics",
    recovery,
    rendered_verdict: summary.rendered_verdict,
    schedule: projectDiagnosticsSchedule(summary.schedule),
  };
}

async function buildConsentApproval(row: PendingConsentRow): Promise<PendingConsentApproval | null> {
  // approval_id is populated for every row created after the
  // device-code-exposure fix. Pre-existing rows from an older DB schema
  // have approval_id = NULL; we drop those from the projection rather
  // than fall back to device_code, because device_code on this surface
  // is the security defect we are fixing.
  if (!row.approval_id) {
    return null;
  }
  // A damaged request admitted to the waiting surface is listed without a client or a preview.
  // Fixed text: nothing from the row is logged.
  const stored = readPendingConsentRequest(row.params_json);
  if (!stored) {
    console.warn("[approvals] a pending request is damaged; listing it as damaged");
  }
  const request = (stored ?? {}) as ConsentRequestEnvelope;
  const source = sourcePreviewFromConsentRequest(request);
  const requestReturnHost = request.client?.client_id
    ? await pendingOAuthReturnHost(row.device_code, request.client.client_id).catch(() => null)
    : undefined;
  return {
    approval_id: row.approval_id,
    batch: request.request_kind === "pdpp_selection_request_batch" && Array.isArray(request.entries),
    client: null,
    client_id: request.client?.client_id || null,
    ...(request.client?.cannot_renew === true ? { cannotRenew: true as const } : {}),
    ...(request.client?.set_up_on_server === true ? { setUpOnServer: true as const } : {}),
    requestClient: requestClientFacts(request.client),
    requestReturnHost: requestReturnHost ?? null,
    created_at: row.created_at,
    damaged: stored === null,
    grant_preview: {
      access_mode: request.selection?.access_mode || null,
      purpose_code: request.selection?.purpose_code || null,
      purpose_description: request.selection?.purpose_description || null,
      source,
      streams: request.selection?.streams || [],
    },
    kind: "consent",
    object: "approval",
    request_uri: null,
    user_code: null,
  };
}

function sourcePreviewFromConsentRequest(request: ConsentRequestEnvelope): SourcePreview | null {
  const source = request.source_binding;
  if (source?.kind === "connector" && source.id) {
    return { id: source.id, kind: "connector" };
  }
  if (source?.kind === "provider_native" && source.id) {
    return { id: source.id, kind: "provider_native" };
  }
  return null;
}

function buildOwnerDeviceApproval(row: PendingOwnerDeviceRow): OwnerDeviceApproval | null {
  if (!row.approval_id) {
    return null;
  }
  return {
    approval_id: row.approval_id,
    client: null,
    client_id: row.client_id,
    created_at: row.created_at,
    grant_preview: null,
    kind: "owner_device",
    object: "approval",
    request_uri: null,
    user_code: null,
  };
}

interface RegisteredClientFacts {
  readonly client_id: string;
  readonly created_at: string | null;
  readonly metadata: { client_name?: string | null };
  readonly registration_mode: string;
}

/** The one place a registered client becomes the facts an approval row may carry. */
export function projectRefApprovalClient(registered: RegisteredClientFacts): RefApprovalClient {
  return {
    display_name: registered.metadata.client_name?.trim() || null,
    registered_at: registered.created_at,
    return_host: null,
    verified_domain: resolveClientTrust({
      client_id: registered.client_id,
      registration_mode: registered.registration_mode,
    }).verifiedDomain,
  };
}

/** What the server validated about the app when it stored this exact request. */
interface RequestClientFacts {
  readonly client_id: string;
  readonly name: string | null;
  readonly registration_mode: string;
}

/** The stored request's own client, or null when the request predates storing a registration mode. */
function requestClientFacts(client: ConsentRequestEnvelope["client"]): RequestClientFacts | null {
  if (!client?.client_id || typeof client.registration_mode !== "string" || client.registration_mode === "") return null;
  return { client_id: client.client_id, name: client.client_display?.name?.trim() || null, registration_mode: client.registration_mode };
}

/**
 * The one answer to "who is asking" for a request: the client the server stored with it, which is what the hosted
 * review reads. The registered-client row is only a fallback for a request that stored none. A client the server
 * resolved from its own metadata document has no registered row, and it must not read as unknown here.
 * `created_at` still comes from the registered row when there is one.
 */
export function requestBoundClientFacts(
  stored: RequestClientFacts | null,
  registered: RegisteredClientFacts | null
): RegisteredClientFacts | null {
  if (!stored) return registered;
  const sameClient = registered !== null && registered.client_id === stored.client_id;
  return {
    client_id: stored.client_id,
    created_at: sameClient ? registered.created_at : null,
    metadata: { client_name: stored.name ?? (sameClient ? registered.metadata.client_name ?? null : null) },
    registration_mode: stored.registration_mode,
  };
}

/** How long the approvals list waits for one app's identity before showing it nameless. */
const CLIENT_IDENTITY_LOOKUP_DEADLINE_MS = 2000;

/** Rejects, and leaves no timer behind, when `lookup` has not settled by `deadlineMs`. */
async function withLookupDeadline<T>(lookup: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("deadline")), deadlineMs);
  });
  try {
    return await Promise.race([lookup, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A client whose identity cannot be read in time is shown nameless; it must not hide or delay the
 * other pending approvals. `lookup` and `deadlineMs` are test seams.
 */
export async function listPendingApprovals(
  scope: PersonScope,
  allowUnbound: boolean | "single-person",
  lookup: (clientId: string) => Promise<RegisteredClientFacts | null> = getRegisteredClient,
  deadlineMs = CLIENT_IDENTITY_LOOKUP_DEADLINE_MS
): Promise<Approval[]> {
  const approvals = await readPendingApprovals(scope, allowUnbound);
  const clientIds = [...new Set(approvals.flatMap((approval) => (approval.client_id ? [approval.client_id] : [])))];
  const registeredByClient = new Map<string, RegisteredClientFacts | null>(
    await Promise.all(
      clientIds.map(async (clientId): Promise<[string, RegisteredClientFacts | null]> => {
        try {
          return [clientId, await withLookupDeadline(lookup(clientId), deadlineMs)];
        } catch {
          // Fixed text: nothing from the error or the client is written to the log.
          console.warn("[approvals] an app's identity could not be read; listing it without a name");
          return [clientId, null];
        }
      })
    )
  );
  return approvals.map((approval) => {
    const registered = registeredByClient.get(approval.client_id ?? "") ?? null;
    if (approval.kind !== "consent") return { ...approval, client: registered ? projectRefApprovalClient(registered) : null };
    const { cannotRenew, requestClient, requestReturnHost, setUpOnServer, ...row } = approval;
    const facts = requestBoundClientFacts(requestClient, registered);
    if (!facts) return { ...row, client: null };
    const client = projectRefApprovalClient(facts);
    return {
      ...row,
      client: {
        ...client,
        return_host: requestReturnHost,
        ...(cannotRenew ? { cannot_renew: cannotRenew } : {}),
        ...(client.verified_domain && setUpOnServer ? { set_up_on_server: setUpOnServer } : {}),
      },
    };
  });
}

async function readPendingApprovals(scope: PersonScope, allowUnbound: boolean | "single-person"): Promise<Array<PendingConsentApproval | OwnerDeviceApproval>> {
  const now = new Date().toISOString();
  const [consents, devices] = await Promise.all([
    listPersonalPendingConsents(scope, allowUnbound, now),
    listPersonalPendingOwnerDevices(scope, now),
  ]);
  const consentRows = await Promise.all(consents.map((row) => buildConsentApproval(row as PendingConsentRow)));
  const deviceRows = devices.map((row) => buildOwnerDeviceApproval(row as PendingOwnerDeviceRow));
  const approvals = [...consentRows, ...deviceRows].filter((approval) => approval !== null);
  approvals.sort((left, right) => right.created_at.localeCompare(left.created_at));
  return approvals;
}

/**
 * Reads one live approval through its opaque public handle. This projection is
 * deliberately allowlisted: no caller receives the persisted request blob or
 * the device-flow credentials it contains.
 */
export async function getPendingApprovalDetail(approvalId: string, scope: PersonScope, allowUnbound: boolean | "single-person"): Promise<RefApprovalDetail | null> {
  const consent = await getPersonalPendingConsent({ approvalId }, scope, { allowUnbound, surface: "waiting" });
  if (consent) {
    const pending = await getPendingConsent(consent.device_code, { personalScope: { allowUnbound, scope, surface: "link" } });
    return pending ? buildLiveConsentApprovalDetail(consent, pending) : null;
  }
  return buildOwnerDeviceApprovalDetail(await getPersonalOwnerDeviceAuthorization({ approvalId }, scope));
}

export async function getConsentRequestOutcome(approvalId: string, scope: PersonScope, allowUnbound: boolean | "single-person"): Promise<{
  state: "waiting" | "approved" | "refused" | "expired";
  name: string | null;
  address: string | null;
  clientId: string | null;
  refusedByOwner?: true;
} | null> {
  const row = await getPersonalPendingConsent({ approvalId }, scope, { allowUnbound, surface: "waiting" });
  if (!row) return null;
  const request = readPendingConsentRequest(row.params_json) as ConsentRequestEnvelope | null;
  const clientId = request?.client?.client_id;
  const registered = clientId ? await getRegisteredClient(clientId) : null;
  const facts = requestBoundClientFacts(requestClientFacts(request?.client), registered);
  const client = facts ? projectRefApprovalClient(facts) : null;
  let state: "waiting" | "approved" | "refused" | "expired";
  if (row.status === "approved") state = "approved";
  else if (row.status === "denied") state = "refused";
  else if (row.status === "expired" || (row.status === "pending" && new Date(String(row.expires_at)).getTime() <= Date.now())) state = "expired";
  else if (row.status === "pending") state = "waiting";
  else return null;
  return {
    state,
    name: client?.display_name ?? null,
    address: client?.verified_domain ?? null,
    clientId: clientId ?? null,
    ...(state === "refused" && row.denied_at ? { refusedByOwner: true } : {}),
  };
}

// ─── Records timeline ───────────────────────────────────────────────────────

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function sqliteTopLevelJsonPath(field: string, label: string): string {
  if (typeof field !== "string" || field.length === 0) {
    throw new Error(`[ref-control] JSON field ${label} must be a non-empty string: ${JSON.stringify(field)}`);
  }
  // Keep the field in a bound SQLite parameter. JSON.stringify makes the
  // segment literal, so dots and quotes remain part of one top-level key.
  return `$.${JSON.stringify(field)}`;
}

/**
 * Normalize caller-supplied `since`/`until` values for SQL comparison. Mirrors
 * what `ref-record-utils::parseDateLike` does for the JS post-filter: a
 * bare `YYYY-MM-DD` value expands to the start (since) or end (until) of the
 * day so ISO-datetime-valued rows on the boundary match as intended.
 */
function expandBoundary(value: string | null | undefined, boundary: "end" | "start"): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return value ?? null;
  }
  const trimmed = value.trim();
  if (!DATE_ONLY_RE.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}${boundary === "end" ? "T23:59:59.999Z" : "T00:00:00.000Z"}`;
}

interface PairRow {
  readonly connector_id: string;
  readonly stream: string;
}

/**
 * Enumerate the (connector_id, stream) pairs we need to query, narrowed by
 * caller-supplied filters. Cheap: records(connector_id, stream) is indexed,
 * and the count of pairs is on the order of (registered connectors × streams
 * per connector) — dozens, not thousands.
 */
const TIMELINE_PAIR_ENUMERATION_LIMIT = 1024;

async function enumerateCandidatePairs(
  connectorId: string | null,
  stream: string | null,
  subjectId: string | null
): Promise<{ connectorId: string; stream: string }[]> {
  const postgres = isPostgresStorageBackend();
  const where = [postgres ? "deleted = FALSE" : "deleted = 0"];
  const binds: (number | string)[] = [];
  if (subjectId !== null) {
    where.push("connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?)");
    binds.push(subjectId);
  }
  if (connectorId) {
    where.push("connector_id = ?");
    binds.push(connectorId);
  }
  if (stream) {
    where.push("stream = ?");
    binds.push(stream);
  }
  // REVIEWED-DYNAMIC: WHERE clause varies with caller-supplied connectorId/stream
  // filters, so the artifact registry cannot validate a fixed SQL string here.
  // The LIMIT ? guard caps the worst case at TIMELINE_PAIR_ENUMERATION_LIMIT
  // distinct (connector_id, stream) pairs; realistic load is dozens.
  const sql = `
    SELECT DISTINCT connector_id, stream
    FROM records
    WHERE ${where.join(" AND ")}
    LIMIT ?
  `;
  const rows = postgres
    ? (await postgresQuery<PairRow>(postgresTimelinePlaceholders(sql), [...binds, TIMELINE_PAIR_ENUMERATION_LIMIT])).rows
    : [...iterateDynamicSqlAcknowledged<PairRow>(sql, [...binds, TIMELINE_PAIR_ENUMERATION_LIMIT])];
  return rows.map((row) => ({ connectorId: row.connector_id, stream: row.stream }));
}

function postgresTimelinePlaceholders(sql: string): string {
  let index = 0;
  return sql.replaceAll("?", () => {
    index += 1;
    return `$${index}`;
  });
}

interface TimelineQueryRow {
  readonly connector_id: string;
  readonly emitted_at: string;
  readonly record_json: string | null;
  readonly record_key: string;
  readonly stream: string;
  readonly version: number | null;
}

function buildTimelineSql({
  manifestStream,
  timestampMode,
  since,
  until,
  subjectId,
  postgres,
  orderDir,
}: {
  manifestStream: ManifestStreamLike | null;
  orderDir: "ASC" | "DESC";
  since: string | null;
  timestampMode: "emitted" | "native";
  subjectId: string | null;
  postgres: boolean;
  until: string | null;
}): { sql: string; binds: (number | string)[]; semanticFieldPath: string | null; timestampExpr: string } {
  // Keep this dynamic SQL inline: optional time-window predicates, native
  // timestamp JSON fields, and caller-selected order direction change the
  // statement shape in ways that are easier to audit beside the validation.
  const semanticField =
    timestampMode === "native" ? manifestStream?.consent_time_field || manifestStream?.cursor_field || null : null;
  const semanticFieldPath = semanticField && !postgres
    ? sqliteTopLevelJsonPath(semanticField, "semantic_time_field")
    : semanticField;
  const extracted = postgres
    ? "record_json ->> (SELECT path FROM semantic_path)"
    : "json_extract(record_json, (SELECT path FROM semantic_path))";
  const timestampExpr = semanticFieldPath
    ? `COALESCE(NULLIF(${extracted}, ''), emitted_at)`
    : "emitted_at";

  const where: string[] = ["connector_id = ?", "stream = ?", postgres ? "deleted = FALSE" : "deleted = 0"];
  const binds: (number | string)[] = [];

  if (subjectId !== null) {
    where.push("connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?)");
    binds.push(subjectId);
  }

  if (since) {
    where.push(`${timestampExpr} >= ?`);
    const expanded = expandBoundary(since, "start");
    if (expanded !== null) {
      binds.push(expanded);
    }
  }
  if (until) {
    where.push(`${timestampExpr} <= ?`);
    const expanded = expandBoundary(until, "end");
    if (expanded !== null) {
      binds.push(expanded);
    }
  }

  const sql = `
      ${semanticFieldPath ? "WITH semantic_path(path) AS (VALUES (?))" : ""}
      SELECT connector_id, stream, record_key, ${postgres ? "record_json::text AS record_json" : "record_json"}, emitted_at, version
      FROM records
      WHERE ${where.join(" AND ")}
      ORDER BY ${timestampExpr} ${orderDir}, emitted_at ${orderDir}, record_key ${orderDir}
      LIMIT ?
    `;
  return { binds, semanticFieldPath, sql: postgres ? postgresTimelinePlaceholders(sql) : sql, timestampExpr };
}

function comparePrimaryDesc(order: "asc" | "desc", left: TimelineEntry, right: TimelineEntry): number {
  const primary = compareTimestampValues(left.display_timestamp, right.display_timestamp);
  if (primary !== 0) {
    return order === "asc" ? primary : -primary;
  }
  if (left.emitted_at !== right.emitted_at) {
    return order === "asc"
      ? compareTimestampValues(left.emitted_at, right.emitted_at)
      : compareTimestampValues(right.emitted_at, left.emitted_at);
  }
  return order === "asc"
    ? String(left.id).localeCompare(String(right.id))
    : String(right.id).localeCompare(String(left.id));
}

/**
 * `/_ref/records/timeline` body builder.
 *
 * Reads per-(connector, stream) slices with SQL-side `since`/`until`
 * filtering against either the manifest-declared `consent_time_field`/
 * `cursor_field` (native mode) or `emitted_at` (emitted mode). Merges
 * them, applies a final JS window check for date-only boundaries, and
 * clips to the caller's `limit`.
 *
 * Route contract preserved: returns `{object: 'list', data, meta}` with the
 * same entry shape (connector_id, stream, id, emitted_at, version, data,
 * semantic_timestamp, display_timestamp).
 */
function rowPassesWindow(
  timestampMode: "emitted" | "native",
  semanticTimestamp: SemanticTimestamp | null,
  emittedAt: string,
  since: string | null,
  until: string | null
): boolean {
  // Final-pass JS window check — covers the edge case where the SQL
  // compared ISO strings lexically but `since`/`until` used a date-only
  // value (`YYYY-MM-DD`); timestampWithinWindow normalizes those to
  // day boundaries.
  if (timestampMode === "native") {
    const candidate = semanticTimestamp?.value || emittedAt;
    return timestampWithinWindow(candidate, since, until);
  }
  return timestampWithinWindow(emittedAt, since, until);
}

function buildTimelineEntry(
  row: TimelineQueryRow,
  manifestStream: ManifestStreamLike | null,
  timestampMode: "emitted" | "native"
): TimelineEntry | null {
  const recordData: unknown = row.record_json ? JSON.parse(row.record_json) : null;
  const semanticTimestamp = pickSemanticTimestamp(manifestStream ?? null, recordData);
  const displayTimestamp = chooseDisplayTimestamp({
    emittedAt: row.emitted_at,
    mode: timestampMode,
    semanticTimestamp,
  });
  return {
    connector_id: row.connector_id,
    data: recordData,
    display_timestamp: displayTimestamp,
    emitted_at: row.emitted_at,
    id: row.record_key,
    object: "timeline_entry",
    semantic_timestamp: semanticTimestamp,
    stream: row.stream,
    version: row.version,
  };
}

async function collectPairEntries(
  pair: { connectorId: string; stream: string },
  opts: {
    orderDir: "ASC" | "DESC";
    perPairLimit: number;
    subjectId: string | null;
    since: string | null;
    timestampMode: "emitted" | "native";
    until: string | null;
  }
): Promise<TimelineEntry[]> {
  const postgres = isPostgresStorageBackend();
  const manifest = (await getConnectorManifest(pair.connectorId)) as ConnectorManifest | null;
  const manifestStream = manifest?.streams?.find((item) => item.name === pair.stream) ?? null;

  const { sql, binds, semanticFieldPath } = buildTimelineSql({
    manifestStream,
    orderDir: opts.orderDir,
    postgres,
    since: opts.since,
    subjectId: opts.subjectId,
    timestampMode: opts.timestampMode,
    until: opts.until,
  });

  const entries: TimelineEntry[] = [];
  // REVIEWED-DYNAMIC: WHERE/ORDER BY shape is selected by buildTimelineSql from
  // manifest-driven timestamp expressions and caller-supplied since/until/order
  // values, so the artifact registry cannot validate this SQL up front. The
  // statement embeds a trailing LIMIT ? bound by perPairLimit, which the caller
  // derives from the request's `limit` field.
  const queryBinds = [
    ...(semanticFieldPath ? [semanticFieldPath] : []),
    pair.connectorId,
    pair.stream,
    ...binds,
    opts.perPairLimit,
  ];
  const rows = postgres
    ? (await postgresQuery<TimelineQueryRow>(sql, queryBinds)).rows
    : iterateDynamicSqlAcknowledged<TimelineQueryRow>(sql, queryBinds);
  for (const row of rows) {
    const entry = buildTimelineEntry(row, manifestStream, opts.timestampMode);
    if (!entry) {
      continue;
    }
    if (!rowPassesWindow(opts.timestampMode, entry.semantic_timestamp, entry.emitted_at, opts.since, opts.until)) {
      continue;
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * Substrate read for the `ref.records.timeline` operation.
 *
 * Returns the merged-and-sorted timeline entries for the given window,
 * without applying the final limit slice or assembling the envelope —
 * the operation module
 * (`reference-implementation/operations/ref-records-timeline/index.ts`)
 * owns that shape. Returning a slightly-over-limit collection here is
 * intentional: the operation re-clips, and an explorer caller (e.g. a
 * future operation behavior test) can ask for the full pre-clip set.
 */
export async function collectRecordsTimelineEntries({
  connectorId = null,
  stream = null,
  since = null,
  until = null,
  limit = 50,
  order = "desc",
  timestampMode = "native",
}: TimelineOptions = {}, subjectId: string | null = null): Promise<TimelineEntry[]> {
  const pairs = await enumerateCandidatePairs(connectorId, stream, subjectId);
  const perPairLimit = Math.max(limit * 2, 10);
  const orderDir: "ASC" | "DESC" = order === "asc" ? "ASC" : "DESC";

  const perPair = await Promise.all(
    pairs.map((pair) => collectPairEntries(pair, { orderDir, perPairLimit, since, subjectId, timestampMode, until }))
  );
  const collected = perPair.flat();

  collected.sort((left, right) => comparePrimaryDesc(order, left, right));

  return collected;
}
