// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import type { ArchivedEntryFacts } from "@pdpp/display";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";

/**
 * Server-only helper for the reference-designated `_ref` read surfaces on
 * the PDPP authorization server. These are inspection endpoints, not part
 * of the public PDPP contract, and the dashboard is one of two consumers
 * (CLI is the other).
 *
 * Server-only: do not import from client components.
 */
import type { RecordPlacement } from "@pdpp/display";
import { isOwnerSessionRequiredBody } from "./auth-errors.ts";
import { describeErrorText } from "./describe-error.ts";
import { redirectToOwnerLogin } from "./login-redirect.ts";
import { getAsInternalUrl, referenceFetch, ReferenceServerUnreachableError, withOwnerSessionCookie } from "./owner-token.ts";
import { isCredentialRefusal, refErrorCode } from "./static-secret-refusal.ts";
import { type DisplayRecoveryHint, displayRecoveryHint } from "./sync-cause.ts";
import { verifyDashboardSession } from "./verify-session.ts";
export { readEarlyFeatures, saveEarlyFeature } from "./app-config-client.ts";
import { viewerOwnsRun } from "./viewer-owns-run.ts";
import type { SameWifiPauseReason } from "./same-wifi-paused.ts";
import type { AppAccess } from "pdpp-reference-implementation/app-access";
export type {
  AppAccess, AppAccessSource, AppAccessSourceIdentity,
} from "pdpp-reference-implementation/app-access";

export interface SourceObject {
  connection_id?: string | null;
  connector_id?: string | null;
  id: string;
  kind: "connector" | "provider_native";
}

export interface SpineEvent {
  actor_id: string | null;
  actor_type: string | null;
  client_id: string | null;
  data: Record<string, unknown>;
  event_id: string;
  event_type: string;
  grant_id: string | null;
  interaction_id: string | null;
  object_id: string | null;
  object_type: string | null;
  occurred_at: string;
  provider_id?: string | null;
  recorded_at: string;
  request_id: string | null;
  run_id: string | null;
  scenario_id: string | null;
  source?: SourceObject | null;
  status: string | null;
  stream_id: string | null;
  subject_id: string | null;
  subject_type: string | null;
  token_id: string | null;
  trace_id: string;
  version: string;
}

export type AssistanceEvent = Pick<SpineEvent, "event_type" | "interaction_id" | "data">;

export interface TimelineEnvelope {
  assistance_events?: AssistanceEvent[];
  event_count: number;
  events: SpineEvent[];
  next_cursor?: string;
  object: string;
  /**
   * Run-timeline only: the run's window-independent terminal status,
   * resolved server-side from the most-recent terminal spine event. The
   * authoritative active/terminal signal for the run detail surface —
   * unlike scanning `events` (a single page), this is the same value on
   * any page. `null` means the run has no terminal event (still active);
   * absent for trace/grant timelines.
   */
  terminal_status?: "completed" | "failed" | "cancelled" | "abandoned" | null;
  trace_id: string | null;
  truncated?: boolean;
}

export type RunHandleStatus =
  | "abandoned"
  | "active"
  | "cancelled"
  | "completed"
  | "deferred"
  | "expired"
  | "failed"
  | "leased"
  | "released"
  | "starting_surface"
  /** The server could not tell whether the run finished (an older run whose end event names no connection). */
  | "unknown"
  | "surface_failed"
  | "waiting_for_browser_surface";

export interface RunRecordOutcomes {
  /** Records the store rejected for good in the whole run; null when the server could not compute it. */
  permanently_rejected: number | null;
  /** Records the connector could not account for, by stream; streams with none are absent. */
  unaccounted_by_stream: Record<string, number>;
}

export interface RunStatusEnvelope {
  completed_at: string | null;
  connector_id: string | null;
  connector_instance_id: string | null;
  failure: {
    connector_error_message: string | null;
    connector_error_recovery_hint?: DisplayRecoveryHint;
    message: string | null;
    origin: string | null;
    reason: string | null;
  } | null;
  /**
   * Raw `known_gaps` off the run's window-independent terminal event (same
   * source the timeline route reads, but resolved via the `LIMIT 1`
   * terminal-event query instead of a paginated window). `undefined` when
   * the run has no terminal event yet. Callers normalize via
   * `run-gaps.ts#extractKnownGapsFromEventData`.
   */
  known_gaps?: unknown;
  known_gaps_summary?: unknown;
  links: { timeline: string };
  object: "run_status";
  /** Whole-run record totals, computed by the server over every event of the run. */
  record_outcomes: RunRecordOutcomes;
  run_id?: string | null;
  started_at: string | null;
  status: RunHandleStatus;
  terminal_reason: string | null;
  trace_id: string | null;
}

interface TimelinePageOptions {
  includeAssistance?: boolean;
  cursor?: string | null;
  limit?: number;
  /** The end of a long timeline instead of its start: where an open question and the outcome are. No cursor. */
  newest?: boolean;
}

/**
 * The reference server returns timeline envelopes as
 * `{ object, <id_key>: <id_value>, trace_id, event_count, data: [...] }`
 * where `data` carries the events. The dashboard and CLI both predate a
 * unified name, so we normalize here for the web UI without changing the
 * server contract.
 */
function normalizeTimeline(raw: unknown): TimelineEnvelope {
  const r = (raw || {}) as {
    assistance_events?: AssistanceEvent[];
    object?: string;
    trace_id?: string | null;
    event_count?: number;
    data?: SpineEvent[];
    events?: SpineEvent[];
    next_cursor?: unknown;
    terminal_status?: unknown;
    truncated?: unknown;
  };
  let events: SpineEvent[] = [];
  if (Array.isArray(r.events)) {
    ({ events } = r);
  } else if (Array.isArray(r.data)) {
    events = r.data;
  }
  const terminalStatus =
    r.terminal_status === "completed" ||
    r.terminal_status === "failed" ||
    r.terminal_status === "cancelled" ||
    r.terminal_status === "abandoned"
      ? r.terminal_status
      : null;
  return {
    ...(Array.isArray(r.assistance_events) && { assistance_events: r.assistance_events }),
    event_count: typeof r.event_count === "number" ? r.event_count : events.length,
    events,
    next_cursor: typeof r.next_cursor === "string" && r.next_cursor.length > 0 ? r.next_cursor : undefined,
    object: r.object ?? "timeline",
    terminal_status: terminalStatus,
    trace_id: r.trace_id ?? null,
    truncated: r.truncated === true,
  };
}

const CONTROLLER_RUN_STATUSES = new Set([
  "abandoned",
  "active",
  "cancelled",
  "completed",
  "deferred",
  "expired",
  "failed",
  "leased",
  "released",
  "starting_surface",
  "surface_failed",
  "unknown",
  "waiting_for_browser_surface",
]);

function normalizeControllerRunStatus(value: unknown): RunStatusEnvelope["status"] {
  return typeof value === "string" && CONTROLLER_RUN_STATUSES.has(value)
    ? (value as RunStatusEnvelope["status"])
    : "active";
}

function normalizeRunFailure(value: unknown): RunStatusEnvelope["failure"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const failure = value as Record<string, unknown>;
  const displayHint = displayRecoveryHint(failure.connector_error_recovery_hint);
  return {
    connector_error_message:
      typeof failure.connector_error_message === "string" ? failure.connector_error_message : null,
    ...(displayHint ? { connector_error_recovery_hint: displayHint } : {}),
    message: typeof failure.message === "string" ? failure.message : null,
    origin: typeof failure.origin === "string" ? failure.origin : null,
    reason: typeof failure.reason === "string" ? failure.reason : null,
  };
}

function normalizeRunLinks(value: unknown): RunStatusEnvelope["links"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { timeline: "" };
  }
  return { timeline: String((value as Record<string, unknown>).timeline ?? "") };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function normalizeRecordOutcomes(raw: unknown): RunRecordOutcomes {
  const r = (raw || {}) as { permanently_rejected?: unknown; unaccounted_by_stream?: unknown };
  const byStream =
    r.unaccounted_by_stream && typeof r.unaccounted_by_stream === "object"
      ? (r.unaccounted_by_stream as Record<string, unknown>)
      : {};
  const unaccounted: Record<string, number> = {};
  for (const [stream, count] of Object.entries(byStream)) {
    if (isCount(count)) {
      unaccounted[stream] = count;
    }
  }
  return {
    permanently_rejected: isCount(r.permanently_rejected) ? r.permanently_rejected : null,
    unaccounted_by_stream: unaccounted,
  };
}

function normalizeRunStatus(raw: unknown): RunStatusEnvelope {
  const r = (raw || {}) as {
    completed_at?: unknown;
    connector_id?: unknown;
    connector_instance_id?: unknown;
    failure?: unknown;
    known_gaps?: unknown;
    known_gaps_summary?: unknown;
    links?: unknown;
    object?: unknown;
    record_outcomes?: unknown;
    run_id?: unknown;
    started_at?: unknown;
    status?: unknown;
    terminal_reason?: unknown;
    trace_id?: unknown;
  };
  const status = normalizeControllerRunStatus(r.status);
  return {
    completed_at: typeof r.completed_at === "string" ? r.completed_at : null,
    connector_id: typeof r.connector_id === "string" ? r.connector_id : null,
    connector_instance_id: typeof r.connector_instance_id === "string" ? r.connector_instance_id : null,
    failure: normalizeRunFailure(r.failure),
    known_gaps: r.known_gaps,
    known_gaps_summary: r.known_gaps_summary,
    links: normalizeRunLinks(r.links),
    object: "run_status",
    record_outcomes: normalizeRecordOutcomes(r.record_outcomes),
    run_id: typeof r.run_id === "string" ? r.run_id : "",
    started_at: typeof r.started_at === "string" ? r.started_at : null,
    status,
    terminal_reason: typeof r.terminal_reason === "string" ? r.terminal_reason : null,
    trace_id: typeof r.trace_id === "string" ? r.trace_id : null,
  };
}

function withTimelinePage(path: string, options: TimelinePageOptions = {}): string {
  const params = new URLSearchParams();
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.newest) params.set("newest", "true");
  if (options.includeAssistance) params.set("include_assistance", "true");
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

export interface ListResponse<T> {
  data: T[];
  has_more: boolean;
  next_cursor?: string;
  object: "list";
}

export interface FailureInfo {
  event_type: string;
  reason: string | null;
}

export interface TraceSummary {
  actor_id: string | null;
  actor_type: string | null;
  client?: {
    client_id: string;
    client_name: string | null;
    registration_mode: string | null;
  };
  client_id: string | null;
  event_count: number;
  failure: FailureInfo | null;
  first_at: string;
  grant_id: string | null;
  kinds: string[];
  last_at: string;
  object: "trace_summary";
  provider_id?: string | null;
  request_id: string | null;
  run_id: string | null;
  source?: SourceObject | null;
  status: string;
  trace_id: string;
}

export interface GrantDeletionException {
  readonly reported_at?: string;
  readonly received_at?: string;
  readonly retained_until?: { readonly kind: "date" | "event"; readonly value: string } | { readonly kind: "unknown" } | null;
  readonly retention_basis?: string | null;
  readonly retention_scope?: string | null;
}

export interface GrantDeletionEvidence {
  readonly instruction_id?: string;
  readonly requested_at?: string;
  readonly effective_at?: string | null;
  readonly sent_at?: string | null;
  readonly receipt_reported_at?: string | null;
  readonly completion_reported_at?: string | null;
  readonly receipt_recorded_at?: string | null;
  readonly completion_recorded_at?: string | null;
  readonly deletion_due_by?: string | null;
  readonly exceptions?: readonly GrantDeletionException[];
  readonly latest_stage?: "requested" | "sent" | "receipt_reported" | "exception_reported" | "completion_reported";
}

export interface GrantSummary {
  lifecycle?: { read_state?: "active" | "expired" | "revoked" | "unknown"; ended_at?: string | null; ended_by?: "owner" | "client" | "server" | null; ended_reason?: "client_security_changed" | "person_access_ended" | "approval_not_completed" | null; disposition?: EndingDisposition | null; statements?: readonly string[]; erasure?: GrantDeletionEvidence | null } | null;
  client?: {
    client_id: string;
    client_name: string | null;
    registration_mode: string | null;
  };
  client_id: string | null;
  connector_id?: string | null;
  event_count: number;
  failure: FailureInfo | null;
  first_at: string;
  grant_id: string;
  /**
   * Parent grant-package id when this row's binding token is a hosted-
   * MCP package token. Optional; absent for non-package grants. Pivot
   * link target for the operator console.
   */
  grant_package_id?: string | null;
  kinds: string[];
  last_at: string;
  object: "grant_summary";
  provider_id?: string | null;
  source?: SourceObject | null;
  status: string;
}

export interface RunSummary {
  browser_surface_lease_id?: string;
  browser_surface_profile_key?: string;
  browser_surface_status?: string;
  browser_surface_wait_reason?: string;
  connection_id?: string | null;
  connector_id?: string | null;
  connector_instance_id?: string | null;
  event_count: number;
  failure_reason: string | null;
  first_at: string;
  grant_id: string | null;
  kinds: string[];
  last_at: string;
  needs_input: boolean;
  object: "run_summary";
  provider_id?: string | null;
  run_id: string;
  source?: SourceObject | null;
  status: string;
}

export interface RefConnectorRunSummary {
  collection_facts?: {streams: readonly {stream:string;collected:number;records_before_start_date?:number}[]} | null;
  connector_error?: unknown;
  terminal_reason?: string | null;
  event_count: number;
  failure_reason: string | null;
  finished_at: string | null;
  first_at: string;
  known_gaps?: unknown[];
  last_at: string;
  /** Records the server saved before the run ended; a floor for a run that stopped. */
  records_accepted?: number;
  records_not_updated?: number;
  /** Records older than the source's start date that the last sync left out; absent when none. */
  records_before_start_date?: number;
  records_emitted?: number | null;
  reported_records_emitted?: number | null;
  run_id: string;
  started_at: string;
  status: string;
  /** What started the run: manual, scheduled, retry or webhook. */
  trigger_kind?: string;
  /** Present while a running sync waits for DataConnect to finish saving; the sync carries on by itself. */
  waiting_for_save?: { since: string };
  yield_counts_present?: boolean;
}

export type RefTerminalSetupDisposition = "verified_empty" | "unverified_missing_counts" | "unverified_zero";

export interface RefreshPolicy {
  assisted_after_owner_auth?: boolean;
  background_safe?: boolean;
  bot_detection_sensitivity?: "high" | "low" | "medium";
  interaction_posture?: "credentials" | "manual_action_likely" | "none" | "otp_likely";
  maximum_staleness_seconds?: number;
  minimum_interval_seconds?: number;
  rate_limit_sensitivity?: "high" | "low" | "medium";
  rationale?: string;
  recommended_interval_seconds?: number;
  recommended_mode?: "automatic" | "manual" | "paused";
  session_lifetime_seconds?: number;
}

export type RefRunAutomationMode = "ask_before_run" | "assisted" | "manual_only" | "unattended";
export type RefNotificationPosture = "action_required" | "informational" | "none";

export interface RefSchedule {
  active_run_id: string | null;
  automation_mode: RefRunAutomationMode;
  automation_summary: string;
  connector_id: string;
  created_at: string;
  effective_mode: "automatic" | "manual" | "paused";
  enabled: boolean;
  /**
   * Why the source does not start by itself now; null when it does or while it syncs. `later`: it starts again by
   * itself at `next_due_at`. `person`: only a sync the person starts. Absent from a server older than this field.
   */
  hold?: { crashes: number; reason: string; start: "later" | "person" } | null;
  human_attention_needed: boolean;
  /**
   * Non-null when the row is enabled but the connector's current manifest
   * policy makes it ineligible for automatic background refresh. The schedule
   * persists as operator intent, but the scheduler will not run it and the
   * dashboard should surface this reason instead of implying it is running.
   */
  ineligibility_reason: string | null;
  interval_seconds: number;
  jitter_seconds: number;
  last_error_code: string | null;
  last_finished_at: string | null;
  last_started_at: string | null;
  last_successful_at: string | null;
  minimum_interval_warning: string | null;
  next_due_at: string | null;
  notification_posture: RefNotificationPosture;
  object: "schedule";
  policy_warning?: string | null;
  recommended_policy: RefreshPolicy | null;
  scheduler_backoff: {
    backoff_applied: boolean;
    consecutive_failures: number;
    next_run_at: string | null;
    reason_class: string | null;
    recommended_health_state: "blocked" | "cooling_off" | null;
    daily_slot?: { state: "waiting" | "exhausted"; interval_seconds: number; slots_started: number };
  } | null;
  trigger_kind: "scheduled";
  updated_at: string;
}

/**
 * Push-mode (local-device exporter) durable progress evidence. `null` /
 * absent for scheduler-managed connections; populated only when a trusted
 * device-side heartbeat row exists scoped to this `connector_instance_id`.
 *
 * The dashboard renders this in place of "no scheduler run yet" for
 * local-device connectors. Mirrors `LocalDeviceProgress` from
 * `reference-implementation/server/ref-control.ts`.
 */
export interface RefLocalDeviceProgress {
  reading_stopped?: { since: string; reason: "limited" | "skipped" | "incomplete" | "blocked"; device_name: string | null };
  device_name?: string | null;
  source_instance_id?: string | null;
  last_heartbeat_at: string | null;
  last_heartbeat_status: string | null;
  last_ingest_at: string | null;
  /**
   * Connection-level rollup of the per-source outbox diagnostics the
   * device reports on heartbeats, summed across this connection's trusted
   * sources. `null` (or absent) when no trusted source reported counts.
   * Mirrors `LocalDeviceProgress.outbox_counts` in `ref-control.ts`. Carries
   * only non-negative integers and an optional ISO timestamp.
   */
  outbox_counts?: DeviceSourceInstanceOutboxDiagnostics | null;
  records_pending: number | null;
  source_count: number;
}

export interface RefRetainedBytesBreakdown {
  blob_bytes: number;
  record_changes_json_bytes: number;
  record_json_bytes: number;
  total_bytes: number;
}

export type RefRecordVersionRisk = "high" | "normal" | "watch";

/**
 * Reference-DERIVED disposition explaining why a churn row's retained history
 * exists. Computed server-side from reference-controlled signals — a connector
 * cannot set or override it. Only `active_defect_or_unclassified` counts toward
 * an operator "needs review" signal. A label only: it never alters risk.
 */
export type RefRecordVersionDisposition =
  | "active_defect_or_unclassified"
  | "reviewed_historical_residue"
  | "point_in_time_retained_history"
  | "lossless_compaction_candidate"
  | "recurring_point_in_time_snapshot";

/**
 * Reference-DERIVED remediation: the operator's available next action for a
 * churn row's retained history. Orthogonal to `version_disposition` (which says
 * why the history exists). Computed server-side from the row's disposition plus
 * reference-controlled stream lists — a connector cannot set or override it. A
 * label only: it never alters risk or disposition. `none` means this surface
 * offers no further action (the history is already minimal, an actionable
 * compaction candidate whose command is shown, or expected recurring history
 * with no pending owner decision) — not that the history is absent.
 */
export type RefRecordVersionRemediation =
  | "none"
  | "content_fingerprint_pending"
  | "owner_migration_pending"
  | "owner_retention_policy";

export interface RefRecordVersionStatsRow {
  connector_id: string | null;
  connector_instance_id: string;
  current_record_count: number;
  display_name: string | null;
  last_current_at: string | null;
  last_history_at: string | null;
  projection_authority: "record_changes_ground_truth" | "retained_size_projection";
  projection_dirty: boolean;
  projection_missing: boolean;
  record_history_count: number;
  record_key_count: number | null;
  risk_level: RefRecordVersionRisk;
  risk_reasons: string[];
  stream: string;
  version_disposition: RefRecordVersionDisposition;
  version_remediation: RefRecordVersionRemediation;
  versions_per_record: number;
}

export interface RefRecordVersionStatsEnvelope {
  data: RefRecordVersionStatsRow[];
  meta: {
    /** Normative assertion that disposition never alters the risk thresholds. */
    disposition_affects_thresholds: false;
    /** Normative assertion that remediation never alters the risk thresholds. */
    remediation_affects_thresholds: false;
    filters: {
      connector_instance_id: string | null;
      risk: RefRecordVersionRisk | null;
      stream: string | null;
    };
    has_more: boolean;
    limit: number;
    risk_thresholds: {
      high_history_count: number;
      high_history_versions_per_record: number;
      high_versions_per_record: number;
      watch_versions_per_record: number;
    };
    returned: number;
    source: "retained_size_projection_with_record_changes_ground_truth";
    total_matching: number;
  };
  object: "ref_record_version_stats";
  projection: {
    computed_at: string | null;
    dirty: boolean;
    metadata: Record<string, unknown> | null;
  };
}

/**
 * One derived per-stream entry on the owner/control-plane Collection Report
 * (`define-connector-progress-evidence-contract`, Tranche C). Mirrors the
 * reference's `CollectionReportEntry`, derived on read from the latest run's
 * runtime `collection_facts` block plus the connection's freshness / refresh /
 * attention evidence. Owner/control-plane surface only — never on `/v1`.
 *
 * The honesty contract the console MUST preserve: `considered` is `"unknown"`
 * when the connector declared no denominator, and a stream with an unknown
 * considered denominator reads `coverage_condition: "unknown"`, never
 * `"complete"`. `collected` is the raw run-local count, never a verdict. When
 * the reference supplies `covered`, it is the accounted-for numerator
 * (emitted plus suppressed-unchanged), not another collected count.
 */
export interface RefCollectionReportEntry {
  /** Committed-checkpoint status from the runtime fact block, or `"unknown"`. */
  checkpoint: string;
  /** Raw per-stream collected count from the runtime fact block (never a verdict). */
  collected: number;
  /** How many of `collected` were older than the source's start date and not saved. Absent when none. */
  records_before_start_date?: number;
  /** Known considered denominator, or `"unknown"` when the connector declared none. */
  considered: number | "unknown";
  /** Derived coverage condition, from the same vocabulary as the coverage axis. */
  coverage_condition: RefCoverageAxis;
  /**
   * True when `coverage_condition` is `unknown` only because the connector
   * reported collecting this stream and the runtime did not enumerate the
   * store. A labelled report, not missing evidence. Absent on older references.
   */
  coverage_reported_collected?: boolean;
  /** Manifest-declared coverage proof strategy, absent on older references. */
  coverage_strategy?:
    | "checkpoint_window"
    | "full_inventory"
    | "parent_detail_accounting"
    | "snapshot_import_receipt"
    | "singleton_presence"
    | null;
  /** Known accounted-for numerator, or `"unknown"` when the connector declared none. */
  covered?: number | "unknown";
  /** Derived forward disposition (what the next run is expected to do on this stream). */
  forward_disposition: RefForwardDisposition;
  /** Manifest-declared freshness proof strategy, absent on older references. */
  freshness_strategy?:
    | "device_heartbeat"
    | "manual_as_of"
    | "not_trackable"
    | "scheduled_window"
    | "source_reported_as_of"
    | null;
  /** Current durable retry state for older items, when measured. */
  detail_gap_retry?: "pending" | "exhausted";
  /** Open items DataConnect set aside on this stream. Absent when none. Follows the open rows, not the latest run. */
  set_aside_items?: number;
  /** Open items that cannot be copied: set aside after repeated tries, or lost at the source. Absent when none. */
  permanent_items?: number;
  /** Those items by recorded reason (`reason: null` holds the rows with none worded). Sums to `permanent_items`. */
  permanent_reasons?: readonly { count: number; reason: string | null }[];
  /** True when `permanent_items` came from a bounded read: it is a floor, not a count. */
  permanent_items_is_floor?: boolean;
  /**
   * Open retryable items, one per gap row read, oldest first: when each first failed and the try evidence its
   * row holds (`tried` null = the row says nothing). The read is bounded, so this can understate.
   */
  waiting_items?: readonly { first_failed_at: string; last_attempt_at: string | null; tried: boolean | null }[];
  waiting_items_complete?: true;
  /** Count of pending recoverable detail gaps for this stream. */
  pending_detail_gaps: number;
  /** True when the pending-gap count is a floor from a bounded read. */
  pending_detail_gaps_is_floor?: boolean;
  /** The runtime `SKIP_RESULT` fact for this stream, or `null`. */
  skipped: { reason: string; recovery_action?: string } | null;
  stream: string;
}

export interface RefAcquisitionBatchSummary {
  accepted_count: number | null;
  acquisition_method: string | null;
  batch_id: string;
  date_range: { end: string | null; start: string | null };
  detected_format: string | null;
  duplicate_count: number | null;
  failed_count: number | null;
  media_coverage: unknown;
  parsed_count: number | null;
  skipped_count: number | null;
  status: string;
  uploaded_file_name: string | null;
  warnings: readonly string[];
}

export interface RefAcquisitionCoverageSummary {
  latest_batch: RefAcquisitionBatchSummary | null;
  recent_batches: readonly RefAcquisitionBatchSummary[];
}

/**
 * Orthogonal count-evidence state (`reconcile-active-summary-evidence`
 * design.md "Health boundary") shared by `RefConnectorSummary.total_records_state`
 * and `RefConnectorStreamRecord.count_state`. Every console renderer of a
 * `total_records`/per-stream `record_count` value should route through
 * `formatTotalRecordsLabel`/`isTotalRecordsAuthoritative` in
 * `total-records-label.ts` (Sol fourth-verdict P1.3: "centralize state-aware
 * count formatting... every owner-console total_records consumer") rather
 * than re-deriving this literal union or its branching locally.
 */
export type RefCountState = "known" | "known_zero" | "unobserved" | "stale" | "unknown";

/** Mirrors the server-owned `ConnectorSummary.source_work` projection. */
export type RefSourceWorkGroup = "needs_owner" | "not_measured" | "review" | "system_issue" | "working" | "none";

export interface RefCoverageHorizon {
  readonly basis: "inferred_from_stable_boundary" | "provider_confirmed" | "provider_stated";
  readonly confirmedAt: string;
  readonly confirmedBy: string;
  readonly connectorInstanceId: string;
  readonly earliestAvailable: string | null;
  readonly horizonId: string;
  readonly note: string | null;
  readonly reason:
    | "consent_window"
    | "provider_deleted_history"
    | "provider_never_had_data"
    | "provider_retention_policy";
  readonly stream: string;
  readonly supersededAt: string | null;
  readonly supersededByHorizonId: string | null;
}

export interface RefConnectorImplementation {
  connector_id: string;
  state: "built_in" | "installed" | "local_source" | "restoring" | "not_installed" | "not_published" | "catalog_unavailable" | "unknown";
}

/**
 * The server's one answer to "would a manual start be admitted now?" (`ConnectorSummary.manual_start` in
 * `server/ref-control.ts`, from the controller's own `runNow` preconditions). `reason` is the code `runNow` would refuse
 * with (`provider_pressure_cooldown`, `run_already_active`, `connector_not_installed`, ...); `until` is when the refusal
 * ends, when known. It is the only fact that shows or hides "Sync now"; a stop's recovery hint is only a suggestion.
 */
export type RefManualStartAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: string; readonly until: string | null };

/** See {@link RefConnectorSummary.coverage_as_of}. */
export interface RefCoverageAsOf {
  readonly artifact_digest: string;
  readonly collection_revision: number;
  readonly committed_at: string | null;
  readonly evidence: "terminal_run";
  readonly run_id: string;
  /** The sequence the server issued to the run at its start; it decides which proof can be current. */
  readonly run_sequence: number;
}

export interface RefConnectorSummary {
  /** Set by `listConnectorSummaries` for the session that read this row: whether that reader is the owner of the runs it describes. Decides "You stopped this sync." versus the neutral words. */
  viewer_is_run_owner?: boolean;
  /**
   * Owner/control-plane acquisition provenance for manual imports, device
   * syncs, backup imports, and future multi-path coverage. Never appears on
   * grant-scoped `/v1` reads.
   */
  acquisition_coverage?: RefAcquisitionCoverageSummary | null;
  /** Reason recorded by boot auto-enrollment when this source has no schedule. */
  auto_enroll_skip_reason?: string | null;
  /**
   * Per-stream Collection Report derived on read by the reference
   * (`define-connector-progress-evidence-contract`). Optional on the mirror:
   * a reference predating the field omits it and the console renders nothing
   * per stream rather than inventing progress. Forwarded opaquely through
   * `GET /_ref/connectors`; never exposed on grant-scoped `/v1`.
   */
  collection_report?: readonly RefCollectionReportEntry[];
  connection_health: RefConnectionHealthSnapshot;
  connection_id: string;
  connection_added_at?: string | null;
  connection_has_sibling?: boolean;
  connection_account_identity?: string | null;
  connection_account_label?: string;
  connector_display_name?: string;
  connector_id: string;
  /**
   * Whether the reference has an implementation to run this connection's
   * connector (`ConnectorSummary.connector_implementation` in
   * `server/ref-control.ts`). `state: "not_installed"` means a run will be
   * refused with `connector_not_installed`; `connector_id` is the bare key the
   * owner install route accepts. Optional on the mirror: a reference predating
   * the field omits it and the console claims nothing about install state.
   */
  connector_implementation?: RefConnectorImplementation | null;
  connector_instance_id?: string;
  /**
   * Whether an ordinary manual start would be admitted now ({@link RefManualStartAdmission}). `null` or absent: no
   * answer (a device-backed or inactive connection, an older reference, a failed check). That is unknown: the console
   * hides nothing on it, and the server still decides when the person presses Sync now.
   */
  manual_start?: RefManualStartAdmission | null;
  /**
   * Durable, attributed disclosures of provider-retention boundaries. Optional
   * on the mirror: a reference predating this field omits it and the console
   * renders no horizons rather than inventing a state. Pass-through from
   * `server/ref-control.ts#projectConnectorSummaryConnectionHealth`.
   */
  /**
   * What the local coverage on this row is a fact about (`LocalCoverageAsOf`
   * in reference `server/ref-control.ts`): the run, its release digest, and the
   * collection revision and time it was committed at. `null` or absent when no
   * current local proof backs the coverage shown.
   */
  coverage_as_of?: RefCoverageAsOf | null;
  coverage_horizons?: readonly RefCoverageHorizon[];
  display_name: string;
  freshness: Record<string, unknown>;
  last_device_sync_at?: string | null;
  older_record_kinds?: readonly { readonly stream: string; readonly record_count: number }[];
  /**
   * An update changed how the source names its records, and this source has records from before it.
   * `deleted_record_count` of those were deleted by the person and may come back.
   */
  records_renamed?: { readonly deleted_record_count: number };
  /** Deletions the source asked for that are not carried out: `held` waits for the person's answer, `waiting` for the end of a complete sync. */
  /** The kinds of data this source does not keep, by the person's choice. Absent when it keeps all. */
  left_out_streams?: readonly string[];
  requested_deletions?: {
    readonly decided_at: string | null;
    readonly decision_id?: string | null;
    readonly held: readonly { readonly count: number; readonly peak?: number | null; readonly stored: number; readonly stream: string }[];
    readonly waiting: number;
  };
  last_run: RefConnectorRunSummary | null;
  last_successful_run: RefConnectorRunSummary | null;
  scheduled_failure_streak?: number | null;
  /** `started_at` of the first failed scheduled run after the last scheduled success, sent only when the newest settled run is that streak's own last failure. `null`: the streak is not behind the current state (a later manual run). Absent: a reference that does not report it. */
  scheduled_failure_streak_since?: string | null;
  /**
   * An older history is still coming in, in parts. `continuing`: more is waiting, and DataConnect starts the next part
   * itself while the schedule is on. `stopped`: recent syncs said so but got no further. Absent: none is under way.
   */
  history_import?: { readonly state: "continuing" | "stopped"; readonly continuing_after_sync_now?: true };
  /** Which automatic try the newest run was (0: a person or the schedule started it), while it stopped because DataConnect could not save. `null` or absent: the newest run did not stop that way. */
  saving_resume_tries?: number | null;
  /** The newest run ended a chain of saving stops (the last automatic try failed or was cut short): nothing resumes it again. */
  saving_chain_spent?: boolean;
  /** How long a save may stall before a sync stops, in effect now (ms); sent with `saving_resume_tries`. */
  saving_stalled_after_ms?: number | null;
  /**
   * Per-instance durable progress for local-device connectors. Absent on
   * scheduler-managed rows and on local-device rows with no trusted
   * heartbeat yet.
   */
  local_device_progress?: RefLocalDeviceProgress | null;
  /**
   * Manifest-declaration evidence component (`reconcile-active-summary-evidence`
   * design.md "Orthogonal projection evidence"). Optional on the mirror: a
   * reference predating this field omits it and the console renders nothing
   * for it rather than inventing a state.
   */
  manifest_declaration?: RefEvidenceComponentState | null;
  manifest_version: string | null;
  /** Top-level mirror of `connection_health.next_action`. */
  next_action: RefNextAction | null;
  /**
   * The one closed owner-facing state for this source (Wave 10a, 2026-07-09
   * state-model convergence). Derived server-side by `deriveOwnerState`
   * (`reference-implementation/runtime/owner-state.ts`); optional on the
   * mirror because a reference predating this field omits it, in which case
   * the console leaves server-owned work classification unavailable rather
   * than deriving it from raw health or a second client-side taxonomy.
   */
  owner_state?: RefOwnerState | null;
  /**
   * Record-snapshot evidence component (`reconcile-active-summary-evidence`
   * design.md "Orthogonal projection evidence"). Optional on the mirror for
   * the same reason as `manifest_declaration`.
   */
  record_snapshot?: RefEvidenceComponentState | null;
  refresh_policy?: RefreshPolicy | null;
  /**
   * Server-owned owner-surface verdict. Current reference builds send this
   * alongside `connection_health`; older builds omit it and the console fails
   * closed rather than inventing a verdict from the legacy snapshot.
   */
  rendered_verdict?: RefRenderedVerdict | null;
  retained_bytes?: RefRetainedBytesBreakdown | null;
  /**
   * Retained-bytes evidence component (`reconcile-active-summary-evidence`
   * design.md "Orthogonal projection evidence"), the fourth typed component
   * alongside `record_snapshot`/`terminal_facts`/`manifest_declaration`.
   * Deliberately NOT fed into `ProjectionReliable` server-side — a
   * retained-bytes failure makes byte/history/blob fields unavailable but
   * does not itself degrade connection health. Optional on the mirror for
   * the same reason as the other three components: a reference predating
   * this field omits it and the console renders nothing for it rather than
   * inventing a state.
   */
  retained_bytes_evidence?: RefEvidenceComponentState | null;
  /** Durable connector-instance lifecycle state. Revoked rows remain owner-visible. */
  revoked_at?: string | null;
  schedule: RefSchedule | null;
  source_binding_kind?: string | null;
  /** Whether signing in again returns to this same connection. Absent from an older reference: see `signInReturns`. */
  sign_in_returns_to_this_connection?: boolean;
  /** What the connection saved to sign in with ("api_key", "username_password"). Null or absent: nothing saved, or an older server. */
  credential_kind?: string | null;
  /**
   * The connection's source kind and non-secret source-binding kind. Owner
   * surfaces route repair BINDING-FIRST: a browser-session binding
   * (`browser_collector`/`browser_enrollment_shell`) repairs by browser/session
   * repair, not static-secret credential capture, even when the connector also
   * supports a static secret. Optional on the mirror: a reference predating the
   * field omits it and the console falls back to connector-level modality.
   */
  source_kind?: string;
  /**
   * Provider-neutral Sources-list visibility (mirrors server `ConnectorSummary
   * .source_visibility`). `"archived"` marks a PURE recovered historical
   * fragment — preserved records, no collection, never resuming — and never a
   * UAT-transferred/manual-import row or an active promoted connection, both
   * of which read `"active"`.
   *
   * `"hidden_from_sources"` is the retired spelling of `"archived"`, accepted
   * so a console deployed ahead of its reference keeps classifying those rows
   * as archived instead of silently rendering them as live sources.
   *
   * `"setup_failed"` marks a revoked retired-setup-shell binding
   * (`browser_enrollment_shell`/etc.) that never had a successful run —
   * repeated failed setup, zero records, the owner's only evidence a
   * connector was ever attempted. A shell whose run DID succeed is not
   * classified this way at all; it is excluded from the Sources page
   * entirely, because a promoted `"active"` row already represents it.
   *
   * Optional: a reference predating this field omits it, in which case the
   * row is treated as `"active"` (fails open to visible, the pre-existing
   * behavior) rather than hiding rows an older reference never classified.
   */
  /** Only on an archived entry: what survives of the removed data source. */
  archive?: ArchivedEntryFacts | null;
  source_visibility?: "active" | "archived" | "hidden_from_sources" | "setup_failed" | null;
  /**
   * Server-owned work classification derived from `owner_state.resolver`.
   * Optional only for references predating this field; the console fails closed
   * when it is absent instead of classifying raw health locally.
   */
  source_work?: RefSourceWorkGroup;
  status?: string | null;
  stream_count?: number;
  stream_records?: readonly RefConnectorStreamRecord[];
  streams: string[];
  /**
   * Terminal-facts evidence component (`reconcile-active-summary-evidence`
   * design.md "Orthogonal projection evidence"). Optional on the mirror for
   * the same reason as `manifest_declaration`.
   */
  terminal_facts?: RefTerminalFactsState | null;
  /** Shared connection-scoped terminal setup disposition for a draft. */
  terminal_setup_disposition?: RefTerminalSetupDisposition | null;
  total_records: number;
  /**
   * Orthogonal state for `total_records` (`reconcile-active-summary-evidence`
   * design.md "Health boundary"): `"stale"` when the evidence backing
   * `total_records` exists but its record_snapshot is not current — the
   * number is a non-authoritative carried-over hint, not a proven exact
   * count. Optional on the mirror: a reference predating this field omits
   * it and the console falls back to rendering the number as-is (the exact
   * prior behavior) rather than inventing a state.
   */
  total_records_state?: RefCountState;
  total_retained_bytes?: number | null;
}

/**
 * `GET /_ref/connectors?profile=identity_inventory` row (Fable ruling
 * terminal-read-architecture-fable-0730.md §8, R8.1): the pinned field set
 * for the `identity_inventory` named profile — pure connection identity +
 * stream membership, no health/evidence/run/schedule/runtime field. Mirrors
 * `reference-implementation/server/ref-control.ts`'s
 * `ConnectorIdentityInventorySummary`. Structurally a subset of
 * `RefConnectorSummary`'s identity fields, so `toConnectionFacet`
 * (`explore-data-assembler.ts`) accepts either interchangeably.
 */
export interface RefConnectorIdentitySummary {
  /** See {@link RefConnectorSummary.viewer_is_run_owner}. */
  viewer_is_run_owner?: boolean;
  connection_id: string;
  connection_account_label?: string | undefined;
  connection_added_at?: string | null;
  connection_has_sibling?: boolean;
  connector_display_name: string;
  connector_id: string;
  connector_instance_id: string;
  display_name: string;
  /** `"pending"` when no `connector_summary_evidence` row exists yet (declared-only). */
  membership_state: "complete" | "pending";
  /** "archived": records saved from a data source that was removed; never a connected account. */
  /** Only on an archived entry: what survives of the removed data source. */
  archive?: ArchivedEntryFacts | null;
  source_visibility?: "active" | "archived" | "setup_failed";
  streams: string[];
}

/**
 * Shared shape for the `record_snapshot` / `manifest_declaration` evidence
 * components. Mirrors the server's inline object types in `ref-control.ts`.
 */
export interface RefEvidenceComponentState {
  as_of: string | null;
  reason_code: string | null;
  state: "current" | "unobserved" | "stale" | "unavailable" | "failed";
}

export interface RefTerminalFactsState extends RefEvidenceComponentState {
  event_seq: number | null;
}

export interface RefConnectorStreamRecord {
  count_state?: RefCountState;
  /**
   * Orthogonal declaration/count state pair (`reconcile-active-summary-evidence`
   * design.md "Explicit stream evidence"). Optional on the mirror: a reference
   * predating these fields omits them and the console falls back to the
   * `record_count === null` binary check rather than inventing a state.
   */
  declaration_state?: "declared" | "dormant" | "unexpected" | "unavailable";
  last_updated: string | null;
  /** `null` when the count is genuinely unknown/unavailable — never a fabricated `0`. */
  record_count: number | null;
  retained_record_count?: number | null;
  stream: string;
}

export interface RefConnectorRuntimeStatus {
  label: string;
  message: string | null;
  object: "ref_runtime_status";
  ok: boolean;
  reason: "controller_unavailable" | null;
}

export interface RefConnectorSummariesResponse extends ListResponse<RefConnectorSummary> {
  fleet_health?: RefFleetHealthVerdict;
  runtime?: RefConnectorRuntimeStatus;
}

/** `identity_inventory` profile response envelope — never carries `fleet_health` (Explore never requests it). */
export interface RefConnectorIdentitySummariesResponse extends ListResponse<RefConnectorIdentitySummary> {
  runtime?: RefConnectorRuntimeStatus;
}

/** Owner-only server composition; never a grant-scoped health contract. */
export type RefFleetHealthState = "healthy" | "healthy_with_advisories" | "indeterminate" | "unhealthy";

export interface RefFleetConnectionReference {
  connection_id: string;
  connector_id: string;
  connector_instance_id: string;
  display_name: string;
}

export interface RefFleetHealthVerdict {
  /**
   * Server-computed actionability gate for the global banner — narrower than
   * `state !== "healthy"`. See `FleetHealthVerdict.banner_warranted` in
   * `reference-implementation/server/fleet-health.ts` for the full rule.
   */
  banner_warranted: boolean;
  dimensions: {
    active_work: readonly RefFleetConnectionReference[];
    attention: { needs_owner: readonly RefFleetConnectionReference[] };
    coverage_audit: "fail" | "inconclusive" | "pass";
    freshness_advisories: readonly RefFleetConnectionReference[];
    intentional_policy: {
      manual: readonly RefFleetConnectionReference[];
      paused: readonly RefFleetConnectionReference[];
    };
    recovery: {
      retryable: readonly RefFleetConnectionReference[];
      terminal: readonly RefFleetConnectionReference[];
    };
    runtime: "healthy" | "unhealthy" | "unknown";
    stalled_work: readonly RefFleetConnectionReference[];
    system: { degraded_or_broken: readonly RefFleetConnectionReference[] };
    unknown_evidence: readonly RefFleetConnectionReference[];
  };
  fully_healthy: boolean;
  scope: {
    assessed: readonly RefFleetConnectionReference[];
    configured: number;
    intentional_exclusions: readonly RefFleetConnectionReference[];
    setup_pending: readonly RefFleetConnectionReference[];
    unassessed: readonly RefFleetConnectionReference[];
  };
  state: RefFleetHealthState;
}

/**
 * Mirrors `OwnerStateResolver` (`reference-implementation/runtime/owner-state.ts`).
 * Closed, server-side derivation aid — NEVER rendered to the owner verbatim.
 * Console copy states the concrete cause/action instead of this enum label.
 */
export type RefOwnerStateResolver =
  | "blocked_maintainer"
  | "collecting"
  | "healthy"
  | "needs_owner"
  | "not_measured"
  | "owner_paused"
  | "refresh_due"
  | "retired"
  | "setup_in_progress"
  | "system_degraded";

export type RefOwnerOfState = "maintainer" | "owner" | "system";
export type RefOwnerStatePosture = "frozen-since-last-run" | "observed";

/** Mirrors `OwnerState` (`reference-implementation/runtime/owner-state.ts`). */
export interface RefOwnerState {
  /**
   * ISO-8601 instant of the EVIDENCE that produced this state — never
   * read/projection time. `null` when the server has no evidence at all
   * (never-run source, no freshness proof yet) — never fabricated from
   * request time.
   */
  evidence_as_of: string | null;
  owner_of_state: RefOwnerOfState;
  posture: RefOwnerStatePosture;
  resolver: RefOwnerStateResolver;
}

export type RefVerdictTone = "amber" | "green" | "grey" | "red";
export type RefRenderedChannel = "advisory" | "attention" | "calm";

export interface RefVerdictPill {
  /** Stable identifier of the verdict; the label is only its wording. Older responses omit it. */
  code?: string;
  label:
    | "Archived"
    | "Can’t collect"
    | "Checking"
    | "Collected, not independently checked"
    | "Expired while waiting for you"
    | "Healthy"
    | "Import complete"
    | "Missing data"
    | "Missing optional data"
    | "Some records stuck"
    | "Needs refresh"
    | "Not measured"
    | "Setup never completed"
    | "Syncing";
  tone: RefVerdictTone;
}

export interface RefVerdictAnnotation {
  kind: "activity" | "attention" | "coverage" | "freshness" | "outbox" | "schedule";
  text: string;
}

export type RefRequiredActionKind =
  | "add_info"
  | "backfill"
  | "code_fix"
  | "contact_support"
  | "reattach_schedule"
  | "reauth"
  | "refresh_now"
  | "retry_gap"
  | "wait";

export type RefActionAudience = "maintainer" | "none" | "owner";
export type RefActionUrgency = "now" | "overdue" | "soon" | "verifying";

export type RefActionRemediationCause =
  | "dead_letter_backlog"
  | "run_ended_without_records"
  | "saved_place_refused"
  | "stale_heartbeat"
  | "stale_pending"
  | "state_read_failed"
  | "stalled_unknown"
  | "transient_upload_failure";

export type RefActionRemediationCommandKind =
  | "local_collector_doctor"
  | "local_collector_recover_apply"
  | "local_collector_recover_preview"
  | "local_collector_retry_dead_letters_apply"
  | "local_collector_retry_dead_letters_preview"
  | "local_collector_run";

export interface RefActionRemediationCommand {
  command_template: string;
  kind: RefActionRemediationCommandKind;
  label: string;
}

export interface RefActionRemediationTarget {
  identity_source: "source_instance_bindings";
  kind: "local_device";
}

export interface RefActionRemediation {
  cause: RefActionRemediationCause;
  commands: readonly RefActionRemediationCommand[];
  kind: "local_collector_recovery";
  label: string;
  summary: string;
  target: RefActionRemediationTarget;
}

export interface RefRequiredActionTarget {
  kind: "sync";
  run_id: string;
}

export type RefOwnerActionSurfaceKind =
  | "browser_session"
  | "local_device"
  | "maintainer"
  | "none"
  | "provider_interaction"
  | "runtime_retry"
  | "schedule"
  | "stored_credential";

export interface RefOwnerActionSurface {
  kind: RefOwnerActionSurfaceKind;
}

export interface RefSatisfactionContract {
  kind:
    | "attention_resolved"
    | "backfill_window_covered"
    | "confirming_run_succeeded"
    | "credential_present_and_unrejected"
    | "gap_recovered"
    | "none"
    | "schedule_attached_and_enabled";
}

export interface RefRequiredAction {
  affects: readonly string[];
  audience: RefActionAudience;
  cta: string;
  kind: RefRequiredActionKind;
  remediation?: RefActionRemediation;
  satisfied_when: RefSatisfactionContract;
  surface?: RefOwnerActionSurface;
  target?: RefRequiredActionTarget;
  terminal: boolean;
  urgency: RefActionUrgency;
}

export interface RefRenderedProgress {
  gaps_drained_last_run: number | null;
  headline: string;
  last_refreshed_at: string | null;
  mode: "deferred" | "local_device" | "manual" | "scheduled";
  records_committed_last_run: number | null;
  retained_records: number | null;
}

export interface RefVerdictStreamRow {
  action_ref: number | null;
  collected: number | null;
  considered: number | null;
  coverage: RefCoverageAxis;
  disposition: RefForwardDisposition;
  /** The reason code recorded on the stream's latest pending gap, only for a reason DataConnect retries itself. */
  gap_reason?: string;
  statement: string;
  stream_id: string;
}

export interface RefSuppressedSignal {
  detail_field: string;
  kind: "cooldown" | "drain" | "runtime_fault" | "syncing";
  reason: string;
}

export type RefAcknowledgedLossCause =
  | "provider_access_withdrawn"
  | "provider_data_contradictory"
  | "provider_deleted_upstream";

export type RefAcknowledgedLossScope = "partial" | "total";

/** Durable owner acknowledgement projected by the reference into owner-only verdict detail. */
export interface RefAcknowledgedLossRecord {
  acknowledgedAt: string;
  acknowledgedBy: string;
  cause: RefAcknowledgedLossCause;
  note?: string | null;
  scope: RefAcknowledgedLossScope;
  streams?: readonly string[];
}

export interface RefRenderedVerdictDetail {
  acknowledged_loss?: RefAcknowledgedLossRecord | null;
  suppressed?: readonly RefSuppressedSignal[];
}

export interface RefRenderedVerdict {
  annotations: readonly RefVerdictAnnotation[];
  channel: RefRenderedChannel;
  /** Owner-only inspection layer; rendered only on detail/diagnostic surfaces. */
  detail: RefRenderedVerdictDetail;
  forward_statement: string;
  pill: RefVerdictPill;
  progress: RefRenderedProgress;
  required_actions: readonly RefRequiredAction[];
  streams: readonly RefVerdictStreamRow[];
  /** Owner-only calibration diagnostic; never grant-scoped. */
  trace: unknown;
}

/**
 * Owner-facing, non-secret call to action surfaced alongside the health
 * snapshot. Mirrors the reference-implementation contract at
 * reference-implementation/runtime/connection-health.ts. The dashboard
 * renders this verbatim; it must not invent fields or infer secret
 * `action_target` values.
 *
 * `source` carries provenance:
 *   - `structured`: a durable structured-attention record drove the CTA.
 *   - `schedule_fallback`: only the schedule's `human_attention_needed`
 *     flag was available, so the CTA is coarse and the UI must say so.
 *   - `none`: reserved for non-needs-attention states.
 */
export interface RefNextAction {
  action_target: string | null;
  attention_id: string | null;
  expires_at: string | null;
  /**
   * Durable notification delivery state for the attention prompt
   * driving this CTA. `null` for schedule-fallback CTAs (the durable
   * record is unknown) and for older snapshots that pre-date this
   * field. The dashboard renders "we notified you / delivery failed /
   * quiet hours" without rereading transport logs. Per the
   * schedule/manual-attention spec, `failed` MUST remain visible
   * — notification failure is not permission to relaunch the run.
   */
  notification_state?: "acknowledged" | "failed" | "pending" | "sent" | "suppressed" | null;
  owner_action: "act_elsewhere" | "operate_attachment" | "provide_value" | null;
  reason_code: string | null;
  response_contract: "response_required" | "none" | null;
  source: "none" | "schedule_fallback" | "structured";
}

export type RefAttentionAxis = "acknowledged" | "in_progress" | "none" | "open";

export type RefCoverageAxis =
  | "complete"
  | "deferred"
  | "gaps"
  | "inventory_only"
  | "partial"
  | "retryable_gap"
  | "terminal_gap"
  | "unavailable"
  | "unknown"
  | "unsupported";

export type RefFreshnessAxis = "fresh" | "stale" | "unknown";

/**
 * Connection-level forward disposition mirror — the reference's answer to
 * "what is the next run expected to do?" (`ForwardDisposition` in the reference
 * runtime's `connection-health.ts`, defined by
 * `define-connector-progress-evidence-contract`). It is a fusion of the coverage,
 * gap-retryability, attention, freshness, and refresh-policy evidence, not a
 * sixth axis: it answers what the next run does, distinct from current state,
 * coverage, freshness, and outbox.
 */
export type RefForwardDisposition =
  | "awaiting_owner"
  | "checking"
  | "complete"
  | "owner_refresh_due"
  | "resumable"
  | "terminal"
  | "unmeasured";

export type RefOutboxAxis = "active" | "idle" | "stalled" | "unknown";

/**
 * Source-pressure detail-gap backlog rollup mirror — the reference's additive,
 * nullable `connection_health.detail_gap_backlog` (`DetailGapBacklog` in the
 * runtime's `connection-health.ts`, defined by
 * `surface-source-pressure-detail-gap-backlog`). It is owner-only diagnostic
 * scale for retryable *source-pressure* detail gaps; it never changes the
 * headline `state`, the coverage/freshness/attention axes, the
 * `forward_disposition`, or `next_action`.
 *
 * Honesty contract the console MUST respect (it does not re-derive any of this):
 *   - The whole object is `null` only when the durable gap evidence could not be
 *     read. A readable-but-empty backlog is a real `0` pending — a surface must
 *     be able to tell "drained" from "unmeasured" and never invent a count.
 *   - `pending` counts only pending source-pressure gaps.
 *   - `pending_is_floor` is `true` when the durable read was bounded and hit the
 *     bound, so `pending` is a floor ("at least N"), never an exact total.
 *   - `pending_other` counts pending non-source-pressure detail gaps from the
 *     same bounded read. It prevents source-pressure catch-up copy from saying
 *     "caught up" while budget/cap-deferred gaps remain.
 *   - `recovered` is `null` when no count-by-status aggregate was available (the
 *     first projection tranche always leaves it `null`); never fabricated.
 *   - `next_attempt_at` is the backlog's retry floor (Retry-After / cooldown). It
 *     can be set for a manual connector even when the connection-level
 *     `next_attempt_at` (the scheduler's next automatic dispatch) is `null`, so a
 *     surface must show it as a resume floor, not a promise of completion.
 */
export interface RefDetailGapBacklog {
  max_attempt_count: number;
  next_attempt_at: string | null;
  pending: number;
  pending_is_floor: boolean;
  pending_other?: number;
  pending_other_is_floor?: boolean;
  recovered: number | null;
  /**
   * Count of gaps that are permanently unfillable (404/410/permanent error,
   * exhausted recovery budget). Set only when the reference server supports
   * §10-A terminal-gap tracking; absent/null on older projections — treat
   * absence as zero for backward compatibility.
   *
   * When `terminal > 0`, the honest copy is NOT "caught up" but "recovered
   * everything still available; N items no longer retrievable at the source"
   * (spec §6.3 corrected by red-team §10-A). Folding terminal into `pending`
   * to reach zero would be a silent lie.
   */
  terminal?: number | null;
}

/**
 * The adaptive collection rate controller's last-known state, surfaced so an
 * operator can see the adaptation (the way Stripe shows rate-limit headroom).
 * Additive and nullable on the snapshot: a reference predating the field omits
 * it, and the console renders an explicit unknown rather than inventing a rate.
 * Derived by the reference from the connector's `collection_rate` run-trace
 * progress events.
 */
export interface RefCollectionRateSnapshot {
  /** The rate ceiling: fastest interval (ms) the probe never crosses. */
  ceiling_interval_ms: number;
  /** Effective ceiling rate (requests/min). */
  ceiling_rate_per_min: number;
  /** Current learned inter-request interval (ms). */
  current_interval_ms: number;
  /** Current effective rate (requests/min). */
  effective_rate_per_min: number;
  /** Most recent back-off, or null when none; legacy projections may be partial. */
  last_backoff?: {
    at?: string | null;
    at_interval_ms?: number | null;
    reason?: string | null;
  } | null;
}

export type RefRemoteSurfaceAxis = "failed" | "idle" | "leased" | "none" | "unknown" | "waiting";

export interface RefConnectionConditionRemediation {
  action: string;
  label: string;
  retryable: boolean;
  surface?: RefOwnerActionSurface;
  target: string | null;
}

export interface RefConnectionHealthCondition {
  current?: boolean;
  expires_at: string | null;
  id: string;
  message: string;
  observed_at: string | null;
  origin: string;
  reason: string;
  remediation: RefConnectionConditionRemediation | null;
  sensitivity: "owner" | "public" | "secret_redacted";
  severity: "blocked" | "error" | "info" | "warning";
  /**
   * `not_applicable` means the condition cannot apply to this connection at all
   * (no local-device binding, no managed runtime surface, no schedule policy) —
   * a settled answer, not a pending one. The reference filters these out of
   * `supporting_condition_ids`, so they arrive in `conditions` but are not shown.
   */
  status: "false" | "not_applicable" | "true" | "unknown";
  type: string;
}

export interface RefConnectionHealthSnapshot {
  axes: {
    attention: RefAttentionAxis;
    coverage: RefCoverageAxis;
    freshness: RefFreshnessAxis;
    outbox: RefOutboxAxis;
    remote_surface?: RefRemoteSurfaceAxis;
  };
  badges: {
    stale: boolean;
    syncing: boolean;
  };
  /**
   * Additive, nullable adaptive collection rate controller state
   * ({@link RefCollectionRateSnapshot}). `null`/omitted when the reference did not
   * surface controller state (e.g. a reference predating the field); the console
   * then renders an explicit unknown, never a false zero or green.
   */
  collection_rate?: RefCollectionRateSnapshot | null;
  conditions?: readonly RefConnectionHealthCondition[];
  /**
   * What `axes.coverage` is a fact about: the same value as the summary's
   * top-level `coverage_as_of`. Optional on the mirror because a reference
   * predating the field omits it.
   */
  coverage_as_of?: RefCoverageAsOf | null;
  /**
   * Additive, nullable source-pressure detail-gap backlog rollup
   * ({@link RefDetailGapBacklog}). `null` when no backlog evidence was supplied
   * or the durable gap store was unreadable; a readable-but-drained backlog is a
   * real `0` pending count.
   *
   * Optional on the mirror because it is an additive field on the reference's
   * `connection_health` snapshot (passed through `GET /_ref/connectors`); a
   * reference predating the field omits it and the console renders no backlog cue
   * rather than inventing a count.
   */
  detail_gap_backlog?: RefDetailGapBacklog | null;
  dominant_condition_id?: string | null;
  /**
   * Connection-level forward disposition: the reference's single answer to
   * "what is the next run expected to do?", rolled up from the coverage,
   * gap-retryability, open-attention, freshness, and refresh-policy evidence the
   * snapshot already carries (`define-connector-progress-evidence-contract`).
   *
   * Optional on the mirror because it is an additive field surfaced on the
   * reference's `connection_health` snapshot (passed through `GET /_ref/connectors`
   * as the canonical projection); a reference predating the field omits it and the
   * console renders nothing rather than inventing a disposition.
   */
  forward_disposition?: RefForwardDisposition;
  last_success_at: string | null;
  /**
   * Whether the expected sync happened, sized against this source's own
   * interval. The server sets it on every snapshot (`runtime/connection-health.ts`,
   * `ConnectionHealthSnapshot.lateness`); absent on older servers.
   */
  lateness?: { state: "late" | "on_time" | "overdue" | "unknown" } | null;
  /** Non-secret owner CTA, or null when no attention is required. */
  next_action: RefNextAction | null;
  next_attempt_at: string | null;
  reason_code: string | null;
  state: "blocked" | "cooling_off" | "degraded" | "healthy" | "idle" | "needs_attention" | "unknown";
  supporting_condition_ids?: readonly string[];
  unknown_reasons: readonly string[];
}

/** Why the server cannot send notifications (reference-implementation/server/web-push-notifications.ts). */
export type WebPushServerUnavailableCause =
  | "incomplete_override"
  | "no_encryption_key"
  | "not_configured"
  | "stored_keys_unreadable";

export interface WebPushConfig {
  current_web_origin?: string;
  enabled: boolean;
  object: "web_push_config";
  public_key: string | null;
  unavailable_cause?: WebPushServerUnavailableCause | null;
  unavailable_reason: string | null;
}

export interface WebPushSubscriptionSummary {
  created_at: string;
  device_label: string | null;
  endpoint: string;
  endpoint_redacted: string | null;
  id: string;
  last_failure_at: string | null;
  last_failure_reason: string | null;
  last_success_at: string | null;
  last_used_at: string | null;
  owner_subject_id: string;
  platform: string | null;
  revoked_at: string | null;
  updated_at: string;
  user_agent: string | null;
  web_origin?: string | null;
}

class RefNotFoundError extends Error {
  readonly name = "RefNotFoundError";
  readonly status = 404;
}

class RefRequestError extends Error {
  readonly bodyText: string;
  readonly status: number;

  constructor(message: string, status: number, bodyText: string) {
    super(message);
    this.name = "RefRequestError";
    this.status = status;
    this.bodyText = bodyText;
  }
}

// Exported so AS-routed `/_ref/*` clients in sibling modules (e.g. the explore
// bucket aggregate in rs-client.ts) reach the AUTHORIZATION server, not the RS.
// The `/_ref/explore/*` routes are mounted on the AS under the owner session.
export async function refFetch(
  path: string,
  params?: Record<string, string | number | undefined | readonly string[]>,
  init: RequestInit = {}
) {
  // DAL gate: verify owner session before any AS read. The proxy already
  // redirects unauthenticated browser navigations; this catches programmatic
  // / proxy-bypass paths (CVE-2025-29927 class) before any data leaves the AS.
  await verifyDashboardSession();

  const url = new URL(`${getAsInternalUrl()}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") {
        continue;
      }
      // A readonly-array value appends ONE repeated query param per element
      // (`?connector_id=A&connector_id=B`) — the reference's bounded SET
      // scope contract (design doc add-source-perf-design-agy-0730.md
      // "Minimal contract"), never a CSV-encoded single value.
      if (Array.isArray(v)) {
        for (const item of v) {
          url.searchParams.append(k, String(item));
        }
        continue;
      }
      url.searchParams.set(k, String(v));
    }
  }
  let res: Response;
  try {
    res = await referenceFetch(
      url.toString(),
      await withOwnerSessionCookie({
        cache: "no-store",
        ...init,
        headers: init.headers,
      })
    );
  } catch (err) {
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach authorization server at ${getAsInternalUrl()}`, err);
  }
  if (res.status === 404) {
    throw new RefNotFoundError(`not found: ${path}`);
  }
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 401 && isOwnerSessionRequiredBody(body)) {
      await redirectToOwnerLogin();
    }
    // Surface the reference server's envelope message (`error.message`) rather
    // than the raw JSON body: this Error.message is shown verbatim to operators
    // in action banners (e.g. the event-subscription disable affordance), where
    // a stringified `{"error":{...}}` blob reads as a crash, not a reason.
    throw new RefRequestError(describeErrorText(body, `_ref ${path} failed (${res.status})`), res.status, body);
  }
  return res.json();
}

export interface ProviderAuthInitiateResponse {
  authorization_url: string;
  connector_id: string;
  expires_at: string;
  next_step: {
    authorization_url: string;
    expires_at: string;
    kind: "open_provider_auth";
    reason: string;
    redirect_uri: string;
  };
  object: "provider_auth_initiate";
  setup_modality: "provider_authorization";
}

export async function initiateProviderAuthorization(connectorId: string): Promise<ProviderAuthInitiateResponse> {
  return (await refFetch(`/_ref/connectors/${encodeURIComponent(connectorId)}/provider-auth-initiate`, undefined, {
    body: "{}",
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as ProviderAuthInitiateResponse;
}

export interface ProviderAuthClaimResponse {
  /** Set with `message` when the provider's return was refused because remote access is on. */
  blocked?: string;
  /** False when this session has no sign-in waiting; otherwise the sign-in finished and its connections exist. */
  claimed?: boolean;
  connections?: { connection_id: string }[];
  connector_id: string;
  message?: string;
  /** Set with `message` when the provider's return is kept, but the browser has not opened the desktop app with it. */
  waiting?: string;
}

/**
 * Finishes a provider sign-in whose return reached the server through a browser with no session (the system
 * browser a desktop app opens): the server kept the provider's code, and only the session that started the
 * sign-in can claim it. Safe to repeat: with nothing waiting it answers `claimed: false`.
 */
export async function claimProviderAuthorization(
  connectorId: string,
  secret?: string
): Promise<ProviderAuthClaimResponse> {
  return (await refFetch(`/_ref/connectors/${encodeURIComponent(connectorId)}/provider-auth-claim`, undefined, {
    body: JSON.stringify(secret ? { secret } : {}),
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as ProviderAuthClaimResponse;
}

// Deployment-time provider-app configuration (e.g. a shared OAuth app's
// client id/secret). Grouped by `identity_group` — a manifest-declared
// grouping token for connectors that share one provider-app registration
// (e.g. Calendar + Contacts under the same Google OAuth app) — never by
// connector id, since the credential itself is not per-connector.
//
// Every field is manifest-declared for owner display: `label` (per field) and
// `provider_identity_label` (per group) are the only copy the Console ever
// shows — `identity_group` itself is an opaque grouping token (e.g.
// "shared-google-oauth-app") and must never be rendered. `logical_key` is
// similarly an opaque row identifier for posting a value back, not something
// rendered. The env-var alias a manifest may declare for infra-as-code
// deploys is a server-internal resolution detail and never appears in this
// response shape at all — grep-verifiable, see provider-app-config
// invariants tests.
export interface ProviderAppConfigField {
  configured: boolean;
  label: string;
  logical_key: string;
  secret: boolean;
  /** A value was saved, but the present encryption key cannot open it. It has to be entered again. */
  unreadable: boolean;
}

export interface ProviderAppConfigGroup {
  /** The installed data sources that use these details, by name. */
  connectors: string[];
  /** The server has no encryption key: saved values cannot be read and new ones cannot be saved. */
  encryption_key_missing: boolean;
  /** The group's fields, under the name GET /_ref/provider-app-config sends them. */
  logical_keys: ProviderAppConfigField[];
  identity_group: string;
  /** Human-facing label for the group, e.g. "Google account access". Render this, never `identity_group`. */
  provider_identity_label: string;
  /** The host that gets the values, or null when there is no one address and nothing can be saved. */
  sign_in_host: string | null;
  /** Sent back with a save, so that values never go to an address the owner did not see. */
  sign_in_version: string | null;
}

export interface ProviderAppConfigListResponse {
  groups: ProviderAppConfigGroup[];
  object: "provider_app_config_list";
}

export async function getProviderAppConfig(): Promise<ProviderAppConfigListResponse> {
  return (await refFetch("/_ref/provider-app-config")) as ProviderAppConfigListResponse;
}

// Batch write for one identity group. `values` carries only the logical keys
// the owner actually typed a new value for — a blank field in the form means
// "leave the existing stored value alone," so the Console never sends a blank
// string that would overwrite (or be rejected as an attempt to clear) an
// already-configured secret. First-setup and later-rotation are the same
// call shape; the only difference is how many keys `values` happens to carry.
export async function setProviderAppConfig(args: {
  identityGroup: string;
  signInVersion: string;
  values: Record<string, string>;
}): Promise<void> {
  await refFetch("/_ref/provider-app-config", undefined, {
    body: JSON.stringify({
      identity_group: args.identityGroup,
      sign_in_version: args.signInVersion,
      values: args.values,
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
}

export { RefNotFoundError, RefRequestError };

// Thrown when the owner-session static-secret capture route REFUSES a
// credential and stores nothing. Two refusal classes reach this type:
//
//   * the synchronous validation moment (HTTP 400,
//     `static_secret_credential_rejected`) — the provider itself rejected the
//     secret; and
//   * the replacement-authority guards (HTTP 409, the `static_secret_*` codes
//     in the reference's `ref-error-status.ts`) — the secret may be valid, but
//     replacing the credential on THIS connection cannot be proven safe.
//
// Both share the only property the Console needs: nothing was written, no run
// started, and the owner must see why and act. `message` is the reference
// server's own owner-causal copy, surfaced verbatim — it already names the
// provider and the next step, so the Console never paraphrases it. `code` is
// carried for callers that branch on the specific refusal.
//
// Deliberately connector-agnostic: the class is selected by HTTP status and the
// error envelope, never by connector id. Gmail, Jellyfin, Steam, and GroupMe
// all travel this one path.
export class StaticSecretValidationError extends Error {
  readonly code: string;
  constructor(message: string, code: string, cause?: unknown) {
    super(message, { cause });
    this.name = "StaticSecretValidationError";
    this.code = code;
  }
}

// The refusal classification lives in static-secret-refusal.ts so it is
// directly executable under node:test — this module imports `server-only`.

export async function getTraceTimeline(
  traceId: string,
  options?: TimelinePageOptions
): Promise<TimelineEnvelope | null> {
  try {
    return normalizeTimeline(await refFetch(withTimelinePage(`/_ref/traces/${encodeURIComponent(traceId)}`, options)));
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      return null;
    }
    throw err;
  }
}

export async function getGrantTimeline(
  grantId: string,
  options?: TimelinePageOptions & { signal?: AbortSignal }
): Promise<TimelineEnvelope | null> {
  try {
    return normalizeTimeline(
      await refFetch(withTimelinePage(`/_ref/grants/${encodeURIComponent(grantId)}/timeline`, options), undefined, { signal: options?.signal })
    );
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      return null;
    }
    throw err;
  }
}

export async function getRunTimeline(runId: string, options?: TimelinePageOptions): Promise<TimelineEnvelope | null> {
  try {
    return normalizeTimeline(
      await refFetch(withTimelinePage(`/_ref/runs/${encodeURIComponent(runId)}/timeline`, options))
    );
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      return null;
    }
    throw err;
  }
}

export async function getRunStatus(runId: string): Promise<RunStatusEnvelope | null> {
  try {
    return normalizeRunStatus(await refFetch(`/_ref/runs/${encodeURIComponent(runId)}`));
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      return null;
    }
    throw err;
  }
}

export interface ListQuery {
  client_id?: string;
  connector_id?: string;
  cursor?: string;
  grant_id?: string;
  limit?: number;
  provider_id?: string;
  q?: string;
  since?: string;
  source_id?: string;
  source_kind?: SourceObject["kind"];
  status?: string;
  until?: string;
}

export async function listTraces(opts: ListQuery = {}): Promise<ListResponse<TraceSummary>> {
  return (await refFetch(
    "/_ref/traces",
    opts as Record<string, string | number | undefined>
  )) as ListResponse<TraceSummary>;
}

export async function listGrants(opts: ListQuery = {}): Promise<ListResponse<GrantSummary>> {
  return (await refFetch(
    "/_ref/grants",
    opts as Record<string, string | number | undefined>
  )) as ListResponse<GrantSummary>;
}

export async function getAccessHistoryDurability(): Promise<{ backend: "sqlite" | "postgres"; detected_restore_paths: string[]; statement: string[] }> {
  return await refFetch("/_ref/access-history-durability") as { backend: "sqlite" | "postgres"; detected_restore_paths: string[]; statement: string[] };
}

export type AppAccessWithEndings = AppAccess & {
  lifecycle_by_grant?: Record<string, GrantSummary["lifecycle"]>;
};
export async function listAppAccess(
  signal?: AbortSignal,
  options?: { include: "endings"; client_id: readonly string[] }
): Promise<ListResponse<AppAccessWithEndings>> {
  return (await refFetch("/_ref/app-access", options, { signal })) as ListResponse<AppAccessWithEndings>;
}

/** Whether the app may keep the data it has or must delete it. The server refuses an ending without one. */
export type EndingDisposition = "keep" | "delete";

export interface AccessEndingGrant {
  grant_id: string;
  source_id: string | null;
  issued_at: string;
  access_mode: string;
  read_state: "active" | "expired" | "revoked" | "unknown";
  ended_at: string | null;
  effect: "end" | "record";
  disposition_required: boolean;
  disposition?: EndingDisposition | null;
  stage: "offered" | "recorded" | "sent" | "receipt_reported";
  warning?: string;
  statements?: readonly string[];
  options: {
    keep: { statements: readonly string[]; retention_limit?: { max_duration: string; on_expiry: string | null } | null };
    delete: { statements: readonly string[] };
  };
}

export type EndAccessInput = { dispositions: Record<string, EndingDisposition> } & (
  | { action: "disconnect_client"; client_id: string }
  | { action: "revoke"; grant_ids: readonly string[] }
);
export type EndAccessResult = { complete: boolean; grants: readonly {
  grant_id: string; state: "recorded"; ended: boolean; disposition: EndingDisposition;
  instruction?: { instruction_id: string; accepted_at: string; effective_at: string | null };
}[] };

export async function reviewAccessEnding(clientId: string): Promise<{ grants: readonly AccessEndingGrant[] }> {
  return await refFetch("/_ref/access-endings/review", { action: "disconnect_client", client_id: clientId }) as { grants: readonly AccessEndingGrant[] };
}

export async function endAccess(input: EndAccessInput): Promise<EndAccessResult> {
  return await refFetch("/_ref/access-endings", undefined, {
    body: JSON.stringify(input),
    headers: { "content-type": "application/json" },
    method: "POST",
  }) as EndAccessResult;
}

export async function listRuns(opts: ListQuery = {}): Promise<ListResponse<RunSummary>> {
  return (await refFetch(
    "/_ref/runs",
    opts as Record<string, string | number | undefined>
  )) as ListResponse<RunSummary>;
}

export async function scheduledOwnerWaitConnections(connectionIds: readonly string[]): Promise<readonly string[]> {
  if (!connectionIds.length) return [];
  const result = await refFetch("/_ref/sync-history/scheduled-waits", { connections: connectionIds.join(",") }) as { connection_ids?: unknown };
  return Array.isArray(result.connection_ids) ? result.connection_ids.filter((value): value is string => typeof value === "string") : [];
}

export async function getWebPushConfig(): Promise<WebPushConfig> {
  return (await refFetch("/_ref/web-push/config")) as WebPushConfig;
}

export async function listWebPushSubscriptions(): Promise<ListResponse<WebPushSubscriptionSummary>> {
  return (await refFetch("/_ref/web-push/subscriptions")) as ListResponse<WebPushSubscriptionSummary>;
}

/**
 * Response envelope for GET /_ref/explore/records (Phase 3 merged timeline).
 * Mirrors `ExploreTimelineOutput` from the rs-explore-timeline operation.
 */
export interface ExploreTimelinePage {
  /** Search by words: the cursor of the screen this page belongs to, also when nothing follows it. */
  page_cursor?: string;
  /** Search by words: the date the search got to when it stopped before the screen was full; null when it is done. */
  searched_back_to?: string | null;
  /** Search by words: part of the data is missing from the word index. */
  words_incomplete?: boolean;
  data: ExploreTimelineRecord[];
  has_more: boolean;
  new_since_snapshot: number;
  next_cursor: string | null;
  object: "list";
  snapshot_at: string;
}

/**
 * Carries BOTH identity fields:
 *   - `connector_id`: connector TYPE (e.g. "amazon") — use for display labels and
 *     manifest/registry lookup.
 *   - `connector_instance_id`: connection INSTANCE (e.g. "cin_...") — use for
 *     per-connection API reads and connection-detail URLs.
 *
 * Never render raw `connector_instance_id` as a display name; resolve the
 * human label via `connector_id` against the connector registry.
 */
export interface ExploreTimelineRecord {
  /** Search by words: the text around the match. */
  snippet?: { text: string };
  /** Connector TYPE id (e.g. "amazon"). Use for display labels and manifest lookup. */
  connector_id: string;
  /** Connection INSTANCE id (e.g. "cin_..."). Use for per-connection API reads. */
  connector_instance_id: string;
  data: unknown;
  emitted_at: string;
  object: "timeline_record";
  placement?: RecordPlacement | null;
  record_key: string;
  stream: string;
}

/**
 * Fetch one page of the Phase 3 merged cross-source timeline.
 *
 * Route: GET /_ref/explore/records
 * Auth: owner session cookie (same as all /_ref routes).
 *
 * The composite cursor encodes all per-partition positions + the snapshot
 * anchor for point-in-time stability. Pass the returned `next_cursor` as
 * `cursor` to page forward; pass `null`/`undefined` for the first page.
 */
export async function listExploreTimeline(
  opts: {
    timeZone?: string;
    /** Only records that contain these words. With `cursor`: the next screen, or `rewindToFirstPage`: that screen again. */
    words?: string;
    /** With `words` and `cursor`: go on searching for the rest of that screen. */
    fillScreen?: boolean;
    connectionIds?: readonly string[];
    cursor?: string | null;
    limit?: number;
    /**
     * REWIND: re-render page 1 pinned to `cursor`'s ORIGINAL snapshot
     * (snapshotSeq) instead of capturing a fresh one. The Explore "Load more"
     * accumulator sets this for the page-1 fetch (cursor = the page-1 → page-2
     * cursor) so an after-snapshot backfill can never displace an original
     * page-1 row. Only meaningful when `cursor` is set.
     */
    rewindToFirstPage?: boolean;
    streams?: readonly string[];
    /** EXCLUDE scope ("is not" facet / `-con:`/`-stream:`), applied server-side. */
    excludeConnectionIds?: readonly string[];
    excludeStreams?: readonly string[];
    /**
     * Page the Upcoming (future) projection to exhaustion. When set, the request
     * pages ONLY the future set (the cursor carries the pinned snapshot + scope +
     * per-partition positions), so `cursor`/`rewind`/scope are not sent.
     */
    upcomingCursor?: string | null;
    /** Page-1 head size for the bounded Upcoming set, independent of `limit`. */
    upcomingLimit?: number;
    /**
     * The first cursor of the Upcoming trail the page-1 Upcoming head is shown with. The server refuses the page
     * (`invalid_cursor`) when that trail was read in another order, so the head and the trail never mix two orders.
     */
    upcomingTrailHead?: string | null;
    /**
     * Sort DIRECTION for the merged feed. "desc" (default) = newest-first browse;
     * "asc" = the `order=oldest` re-page (earliest record first). Sent as
     * `direction=asc` only when non-default so the newest-first URL stays clean.
     */
    direction?: "asc" | "desc";
  } = {}
): Promise<ExploreTimelinePage> {
  if (opts.upcomingCursor) {
    return (await refFetch("/_ref/explore/records", {
      limit: opts.limit,
      q: opts.words || undefined,
      time_zone: opts.timeZone,
      upcoming_cursor: opts.upcomingCursor,
      upcoming_limit: opts.upcomingLimit,
    }, { headers: { "x-dc-browse-text": "1" } })) as ExploreTimelinePage;
  }
  const connection = opts.connectionIds?.filter((v) => typeof v === "string" && v.length > 0).join(",");
  const stream = opts.streams?.filter((v) => typeof v === "string" && v.length > 0).join(",");
  const xconnection = opts.excludeConnectionIds?.filter((v) => typeof v === "string" && v.length > 0).join(",");
  const xstream = opts.excludeStreams?.filter((v) => typeof v === "string" && v.length > 0).join(",");
  return (await refFetch("/_ref/explore/records", {
    connection: connection || undefined,
    cursor: opts.cursor ?? undefined,
    // Only the oldest-first re-page sends a direction; newest-first is the default.
    direction: opts.direction === "asc" ? "asc" : undefined,
    fill: opts.fillScreen ? 1 : undefined,
    limit: opts.limit,
    q: opts.words || undefined,
    time_zone: opts.timeZone,
    rewind: opts.rewindToFirstPage ? 1 : undefined,
    stream: stream || undefined,
    upcoming_limit: opts.upcomingLimit,
    upcoming_trail_head: opts.upcomingTrailHead ?? undefined,
    xconnection: xconnection || undefined,
    xstream: xstream || undefined,
  }, { headers: { "x-dc-browse-text": "1" } })) as ExploreTimelinePage;
}

/** Max page size the reference accepts (`CONNECTOR_SUMMARY_PAGE_LIMIT_MAX`). */
export const CONNECTOR_SUMMARY_PAGE_LIMIT_MAX = 100;
const CONNECTOR_SUMMARY_DEFAULT_PAGE_LIMIT = 100;

/**
 * Named semantic profile on `GET /_ref/connectors` (Fable ruling §8, R8.1).
 * Omitted = full (`detail`-shaped) response, unchanged. `retained_count_summary`
 * (design doc add-source-perf-design-agy-0730.md, R4/R5) is the Add Source
 * batched-profile: identity + `total_records`/`total_records_state`/
 * `acquisition_coverage.latest_batch` only.
 */
export type ConnectorSummaryProfile = "identity_inventory" | "retained_count_summary";

/**
 * `GET /_ref/connectors?profile=retained_count_summary` row (design doc
 * add-source-perf-design-agy-0730.md; Fable ruling terminal-read-
 * architecture-fable-0730.md R4/R5): the pinned field set for Add Source —
 * pure identity + the three fields the existing-sources card renders.
 * Mirrors `reference-implementation/server/ref-control.ts`'s
 * `ConnectorRetainedCountSummary`.
 */
export interface RefConnectorRetainedCountSummary {
  acquisition_coverage: RefAcquisitionCoverageSummary | null;
  connection_id: string;
  connector_display_name: string;
  connector_id: string;
  connector_instance_id: string;
  display_name: string;
  revoked_at: string | null;
  /** "archived": records saved from a data source that was removed; never a connected account. */
  source_visibility?: "active" | "archived" | "setup_failed";
  status: string;
  total_records: number;
  total_records_state: RefCountState;
}

/** `retained_count_summary` profile response envelope — never carries `fleet_health`. */
export interface RefConnectorRetainedCountSummariesResponse extends ListResponse<RefConnectorRetainedCountSummary> {
  runtime?: RefConnectorRuntimeStatus;
}

export function listConnectorSummaries(options: {
  connectionRouteId?: string;
  connectorId?: string | readonly string[];
  cursor?: string;
  includeFleetHealth?: boolean;
  limit?: number;
  profile: "identity_inventory";
}): Promise<RefConnectorIdentitySummariesResponse>;
export function listConnectorSummaries(options: {
  connectionRouteId?: string;
  connectorId?: string | readonly string[];
  cursor?: string;
  includeFleetHealth?: boolean;
  limit?: number;
  profile: "retained_count_summary";
}): Promise<RefConnectorRetainedCountSummariesResponse>;
export function listConnectorSummaries(options?: {
  connectionRouteId?: string;
  connectorId?: string | readonly string[];
  cursor?: string;
  includeFleetHealth?: boolean;
  limit?: number;
  profile?: undefined;
  sourcesVisibility?: boolean;
  signal?: AbortSignal;
}): Promise<RefConnectorSummariesResponse>;
export async function listConnectorSummaries(
  options: {
    connectionRouteId?: string;
    /**
     * Optional connector scope, sent as repeated flat `connector_id` values.
     * Omit to page through all owner-visible connections.
     */
    connectorId?: string | readonly string[];
    cursor?: string;
    includeFleetHealth?: boolean;
    limit?: number;
    profile?: ConnectorSummaryProfile;
    /**
     * Owner Sources page's exclusive opt-in (`sources_visibility=1`):
     * excludes a pure recovered historical fragment from this identity page
     * BEFORE the reference's `LIMIT`, so `has_more`/the next cursor stay
     * authoritative over the rows the Sources list actually renders. Every
     * other caller (Explore, Add Source, manual upload) omits this. Mutually
     * exclusive with `connectorId`/`profile` server-side.
     */
    sourcesVisibility?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<
  RefConnectorSummariesResponse | RefConnectorIdentitySummariesResponse | RefConnectorRetainedCountSummariesResponse
> {
  // When a record subpage knows the connection it wants, pass the route id so
  // the reference projects only that one connection (a 0-or-1 list) instead of
  // running the per-connection fan-out for every configured connection.
  if (options.connectionRouteId) {
    return withViewerOwnership((await refFetch("/_ref/connectors", {
      connection: options.connectionRouteId,
      profile: options.profile,
      sources_visibility: options.sourcesVisibility ? 1 : undefined,
    }, { signal: options.signal })) as RefConnectorSummariesResponse);
  }
  // Unscoped callers always page — the reference's unbounded compat branch
  // (no `limit`/`cursor`) runs a full per-connection fan-out plus a
  // full-fleet-scoped evidence reconcile on every request; there is no
  // first-party reason to ever take that branch anymore.
  return withViewerOwnership((await refFetch("/_ref/connectors", {
    connector_id: options.connectorId,
    cursor: options.cursor,
    include_fleet_health: options.includeFleetHealth ? 1 : undefined,
    limit: options.limit ?? CONNECTOR_SUMMARY_DEFAULT_PAGE_LIMIT,
    profile: options.profile,
    sources_visibility: options.sourcesVisibility ? 1 : undefined,
  })) as RefConnectorSummariesResponse);
}

/**
 * `refFetch` returns data only for a request the console admitted as the instance owner. A row that already says whether
 * the reader owns its run (`viewer_is_run_owner`, true or false) keeps what the server said: an explicit false is never
 * overwritten. A row that says nothing (field absent) gets the single-person fallback: the owner session owns the run, which is right only
 * while one person starts and stops runs on the instance. The server scopes these rows to the reader's own connections, so an
 * absent mark means the reader's own. A value that is present but not a boolean is unknown and counts as not the viewer's run. The history views read this mark from the connection summary, not from each run; per-run attribution is the People work. The words layer reads the mark, and a row without it reads the neutral words.
 */
function withViewerOwnership<T extends { data?: readonly object[] }>(page: T): T {
  if (!Array.isArray(page.data)) {
    return page;
  }
  const viewer = { isInstanceOwner: true };
  return {
    ...page,
    data: page.data.map((row) => {
      const said = (row as { viewer_is_run_owner?: unknown }).viewer_is_run_owner;
      // Absent: the single-person fallback. Present but not a boolean: the server said something this client cannot read,
      // which is unknown, and unknown is not the viewer's run.
      return { ...row, viewer_is_run_owner: typeof said === "boolean" ? said : said === undefined || said === null ? viewerOwnsRun(viewer) : false };
    }),
  };
}

/**
 * One `ref_connection` row from `GET /_ref/connections` — the reference's
 * OWNER-SCOPED, connector_id-filterable connection identity list
 * (`mountRefConnectionsList`, reference-implementation/server/routes/ref-connectors.ts:527`).
 * Distinct from and leaner than `RefConnectorSummary`: no `total_records`,
 * `acquisition_coverage`, or `streams` — this route projects identity +
 * status + schedule only. The route is NOT paginated (it lists the whole
 * connector_id-filtered set for the owner in one response), because it is
 * scoped by connector identity, not by fleet size.
 */
export interface RefConnection {
  connector_id: string;
  connector_instance_id: string;
  created_at: string;
  display_name: string;
  object: "ref_connection";
  revoked_at: string | null;
  schedule: unknown;
  source_binding: unknown;
  source_kind: string;
  status: string;
  updated_at: string;
}

/**
 * List every connection the owner has configured for one connector,
 * EXACT — not a fleet page filtered client-side. This is the seam that
 * closes gate finding 1 (Add Source / manual upload / grant connection pins
 * previously derived "does this connector already have a source" from one
 * arbitrary bounded fleet page, which is wrong independently of fleet size:
 * arriving on a LATER page that happens to be the global final page makes
 * `has_more === false`, so the view calls that partial slice "complete" even
 * though earlier pages were never read).
 *
 * `/_ref/connections?connector_id=` is unpaginated by design — it already
 * returns the full owner-scoped set for that one connector, so there is no
 * "later final page" ambiguity here: a caller either gets every connection
 * for that connector, or the request fails outright (never a partial view
 * silently presented as whole).
 */
export async function listConnectionsByConnector(connectorId: string): Promise<readonly RefConnection[]> {
  const response = (await refFetch("/_ref/connections", { connector_id: connectorId })) as {
    data: RefConnection[];
    object: "list";
  };
  return response.data;
}

export async function getFleetHealthVerdict(): Promise<RefFleetHealthVerdict> {
  return (await refFetch("/_ref/fleet-health")) as RefFleetHealthVerdict;
}

export async function listRecordVersionStats(
  opts: { connectorInstanceId?: string; limit?: number; risk?: RefRecordVersionRisk; stream?: string } = {}
): Promise<RefRecordVersionStatsEnvelope> {
  return (await refFetch("/_ref/records/version-stats", {
    connector_instance_id: opts.connectorInstanceId,
    limit: opts.limit,
    risk: opts.risk,
    stream: opts.stream,
  })) as RefRecordVersionStatsEnvelope;
}

export async function listSchedules(): Promise<ListResponse<RefSchedule>> {
  return (await refFetch("/_ref/schedules")) as ListResponse<RefSchedule>;
}

export async function getConnectorSchedule(
  connectorId: string,
  options: { connectorInstanceId?: string | null } = {}
): Promise<RefSchedule | null> {
  try {
    // The server answers a schedule read on the connector route only; the connection route has no GET.
    const path = `/_ref/connectors/${encodeURIComponent(connectorId)}/schedule`;
    return (await refFetch(
      path,
      options.connectorInstanceId ? { connector_instance_id: options.connectorInstanceId } : undefined
    )) as RefSchedule;
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      return null;
    }
    throw err;
  }
}

export interface DatasetConnectorSummary {
  connector_id: string;
  object: "dataset_connector_summary";
  record_count: number;
}

export interface DatasetSummary {
  blob_bytes: number;
  /** When the returned summary values were produced by the reference projection, when available. */
  computed_at?: string | null;
  connector_count: number;
  /** Substrate ingestion bounds (when the runtime wrote the row). Not the real age of the data. */
  earliest_ingested_at: string | null;
  /** Real-world earliest timestamp pulled from record data via each stream's manifest-declared `consent_time_field`. */
  earliest_record_time: string | null;
  latest_ingested_at: string | null;
  /** Real-world latest timestamp pulled the same way. */
  latest_record_time: string | null;
  object: "dataset_summary";
  projection?: DatasetSummaryProjectionMetadata;
  record_changes_json_bytes: number;
  record_count: number;
  record_json_bytes: number;
  stream_count: number;
  top_connectors: DatasetConnectorSummary[];
  total_retained_bytes: number;
}

export interface DatasetSummaryProjectionMetadata {
  computed_at?: string | null;
  last_error?: string | null;
  rebuild_status?: "idle" | "running" | "failed";
  source_high_watermark?: string | null;
  stale_since?: string | null;
  state?: "fresh" | "refreshing" | "stale" | "rebuilding" | "failed";
}

export async function getDatasetSummary(): Promise<DatasetSummary> {
  return (await refFetch("/_ref/dataset/summary")) as DatasetSummary;
}

/**
 * Force a synchronous rebuild of the dataset-summary projection via the
 * existing owner-authenticated `POST /_ref/dataset/summary/rebuild` route.
 * This is the owner recovery path for a projection the read path's retained-size
 * auto-reconcile has not repaired — it rebuilds directly, independent of the
 * read path's own cooldown, so an owner is never blocked from trying again.
 */
export async function rebuildDatasetSummary(): Promise<DatasetSummary> {
  return (await refFetch("/_ref/dataset/summary/rebuild", undefined, {
    body: "{}",
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as DatasetSummary;
}

// `GET /_ref/dataset/size` and `GET /_ref/dataset/top` — finer-grain
// siblings of `getDatasetSummary()`. Both are projection-backed and already
// server-bounded (top is capped at 25 rows, `MAX_TOP_LIMIT` in
// `retained-size-read-model.ts`); callers must not paginate past what these
// return. Mirrors `RetainedSizeRowSchema`/`RetainedSizeTopRowSchema` in
// `packages/reference-contract/src/reference/index.ts`.

export interface RefRetainedSizeRow {
  blob_bytes: number;
  blob_count: number;
  computed_at?: string | null;
  connector_id?: string | null;
  connector_instance_id?: string | null;
  current_record_json_bytes: number;
  dirty: boolean;
  grain: string;
  record_count: number;
  record_family?: string | null;
  record_history_count: number;
  record_history_json_bytes: number;
  stream?: string | null;
  total_retained_bytes: number;
}

export interface RefRetainedSizeTopRow extends RefRetainedSizeRow {
  blob_id: string | null;
  grain_key: string;
  measure: string;
  rank: number;
  record_key: string | null;
  scope: string;
}

export interface RefRetainedSizeProjectionMeta {
  computed_at: string | null;
  dirty: boolean;
  metadata: Record<string, unknown> | null;
}

export interface RefDatasetSizeResponse {
  grain: "global" | "connection" | "stream";
  object: "ref_dataset_size";
  projection: RefRetainedSizeProjectionMeta;
  rows: RefRetainedSizeRow[];
}

export interface RefDatasetTopResponse {
  measure: string;
  object: "ref_dataset_top";
  projection: RefRetainedSizeProjectionMeta;
  rows: RefRetainedSizeTopRow[];
  scope: "connection" | "stream" | "record" | "blob";
}

/**
 * Retained logical bytes at one grain finer than the connector-summary
 * table. `grain: "stream"` is the sibling the deployment page's per-source
 * storage table does not answer today.
 */
export async function getDatasetSize(
  grain: "global" | "connection" | "stream" = "global"
): Promise<RefDatasetSizeResponse> {
  return (await refFetch("/_ref/dataset/size", { grain })) as RefDatasetSizeResponse;
}

/**
 * Bounded (server-capped at 25 rows) retained-size heavy hitters for one
 * scope/measure pair. Never paginate past what this returns — the bound is
 * intentional (`MAX_TOP_LIMIT`), not an arbitrary page size.
 */
export async function getDatasetTop(
  scope: "connection" | "stream" | "record" | "blob",
  measure = "total_retained_bytes"
): Promise<RefDatasetTopResponse> {
  return (await refFetch("/_ref/dataset/top", { measure, scope })) as RefDatasetTopResponse;
}

// The reference deployment diagnostics surface. Consumed by the operator-
// facing /deployment page. Shape matches the report returned by
// server/deployment-diagnostics.ts; the RS redacts secrets before sending,
// and the dashboard must not re-assemble them.
export interface DeploymentDiagnostics {
  database: {
    backend?: "postgres" | "sqlite" | "unknown";
    path: string;
    // Read-only physical on-disk footprint (Postgres-only). `null` on a
    // SQLite backend or when the size read fails — never a fabricated `0`.
    // Distinct from the logical retained payload (`total_retained_bytes`);
    // rendered as a labeled comparison, never aliased or summed. Optional so
    // a server that omits them still parses; absence is unmeasured.
    physical_bytes?: number | null;
    top_relations?: ReadonlyArray<{ name: string; bytes: number }> | null;
  };
  // Whether the server asks for a sign-in, however its password is kept. Optional so a server that omits it still parses.
  owner_sign_in_required?: boolean | null;
  // The update of history that older versions wrote, which runs after start-up. Null when there was none to update.
  // Optional so a server that omits it still parses.
  history_upgrade?: { state: "running"; percent: number } | { state: "done"; completed_at: string | null } | null;
  // Ordered filesystem entries: data dir first, Postgres data mount second
  // (when a distinct volume). Empty array when all probes failed or no probes
  // ran. mount_label is set when more than one distinct FS is reported
  // ("data", "postgres"). Optional for backward compat with older servers
  // that returned a singular object — callers should use `disk_headroom ?? []`.
  disk_headroom?: ReadonlyArray<{
    path: string;
    free_bytes: number | null;
    total_bytes: number | null;
    mount_label?: string;
  }>;
  mcp_resource?: string | null;
  environment: ReadonlyArray<{
    name: string;
    value: string | null;
    provenance: "absent" | "present" | "redacted";
    secret: boolean;
  }>;
  lexical: {
    backend: {
      active: "sqlite_fts5" | "postgres_native_fts" | "pg_search_bm25";
      configured: boolean;
      fallback: boolean;
      pg_search: {
        available: boolean;
        state: "not_applicable" | "unavailable" | "available_disabled" | "enabled" | "fallback_unavailable";
      };
    };
    index: {
      state: "built" | "building";
      backfill_progress: {
        active_jobs: number;
        connector_id: string;
        id: string;
        indexed_rows: number;
        manifest_streams_checked: number;
        manifest_streams_total: number;
        phase: "planning" | "checking" | "rebuilding" | "cleanup";
        records_scanned: number;
        records_total: number | null;
        started_at: string;
        stream: string | null;
        updated_at: string;
      } | null;
    };
  };
  manifests: ReadonlyArray<{
    connector_id: string;
    display_name: string | null;
    provenance: "native" | "polyfill-registered";
    semantic_stream_count: number;
  }>;
  runtime_capabilities: {
    bindings: {
      browser: boolean;
      filesystem: boolean;
      local_device: boolean;
      network: boolean;
    };
    collector_paired: boolean;
    // Versions the reference server is willing to accept on ingest. Empty
    // when the diagnostics adapter could not introspect.
    accepted_collector_protocol_versions: readonly string[];
    // Per-pairing detail. Null when no collector is enrolled.
    collector_pairing: {
      // null when this device pre-dates the X-PDPP-Collector-Protocol
      // header. "legacy_unknown" carries the same idea in a typed form
      // when the device row exists but the column is empty.
      protocol_version: string | "legacy_unknown" | null;
      protocol_outdated: boolean;
      runner_version: string | null;
      connector_versions: Readonly<Record<string, string>>;
    } | null;
    in_container: boolean;
  };
  semantic: {
    backend: {
      configured: boolean;
      available: boolean;
      profile_id: string | null;
      model: string | null;
      dtype: string | null;
      dimensions: number | null;
      distance_metric: string | null;
      language_bias: { primary: string; note?: string } | null;
      model_cache_path: string | null;
      model_cache_present: boolean | null;
      download_allowed: boolean | null;
      warm_status?: {
        cache_bytes: number;
        cache_files: number;
        error: string | null;
        failed_at: string | null;
        last_observed_at: string;
        last_progress_at: string | null;
        mode: "lexical_only" | "semantic";
        reason?: "intel_mac_unsupported";
        ready_at: string | null;
        started_at: string | null;
        status: "not_started" | "downloading" | "ready" | "failed";
      } | null;
    };
    index: {
      kind: "sqlite-vec" | "blob-flat" | null;
      state: "built" | "building" | "stale" | null;
      // Owner-facing reading of `state`; absent on a server that predates it.
      health?: {
        behind_sources: readonly string[];
        cause: "no_backend" | "profile_mismatch" | null;
        // The fields below are absent on a server that predates them.
        cause_detail?: string | null;
        failed_groups?: number;
        kind: "ok" | "catching_up" | "behind" | "broken";
        last_reason?: string | null;
        last_reason_at?: string | null;
        parked_groups?: number;
        source_failures?: readonly { connector_id: string; name: string; reason: string | null }[];
      } | null;
      backfill_progress: {
        active_jobs: number;
        connector_id: string;
        id: string;
        indexed_vectors: number;
        manifest_streams_checked: number;
        manifest_streams_total: number;
        phase: "planning" | "checking" | "rebuilding" | "cleanup";
        records_scanned: number;
        records_total: number | null;
        started_at: string;
        stream: string | null;
        updated_at: string;
      } | null;
    };
    participation: {
      connector_count: number;
      stream_count: number;
      field_count: number;
      tuples: ReadonlyArray<{
        connector_id: string;
        stream: string;
        field: string;
        provenance: "native" | "polyfill-registered";
      }>;
    };
  };
  warnings: ReadonlyArray<{
    code:
      | "zero_participation"
      | "lexical_building_index"
      | "building_index"
      | "stale_index"
      | "backend_unavailable"
      | "missing_model_cache"
      | "download_disabled"
      | "vector_index_fallback"
      | "browser_connectors_need_collector"
      | "collector_protocol_outdated"
      | "low_disk_headroom"
      | "relation_key_indexes_missing";
    message: string;
  }>;
}

/** How long the optional server-address read may take, headers and body together, before the page stops waiting. */
export const SERVER_ADDRESS_READ_MS = 5000;

export type ServerAddressResponse = { you_run_this_server?: boolean } & (
  | { mcp_resource: string | null; same_wifi_paused?: never }
  | { mcp_resource?: never; same_wifi_paused: SameWifiPauseReason }
);

/**
 * The address an assistant uses to reach this server. Any signed-in person may read it (the deployment
 * report that also holds it is an admin's page), so the Connect page uses this one. The read is optional
 * (the page shows a neutral retry when it fails), so a request or a body that never settles is cut off at
 * `timeoutMs`: the abort signal covers the wait for the answer and the reading of its body.
 */
export async function getServerAddress(timeoutMs = SERVER_ADDRESS_READ_MS): Promise<ServerAddressResponse> {
  return (await refFetch("/_ref/server-address", undefined, { signal: AbortSignal.timeout(timeoutMs) })) as ServerAddressResponse;
}

export async function getDeploymentDiagnostics(): Promise<DeploymentDiagnostics> {
  return (await refFetch("/_ref/deployment")) as DeploymentDiagnostics;
}

export interface DeviceSourceInstanceOutboxDiagnostics {
  backlog_open?: number;
  dead_letter?: number;
  /** The collector obeys the settings of its source. Absent from older ones. */
  follows_settings?: true;
  leased?: number;
  oldest_pending_at?: string | null;
  pending?: number;
  retrying?: number;
  stale_leases?: number;
  succeeded?: number;
  total?: number;
}

export type DeviceSourceInstanceOutboxState =
  | "backlog"
  | "dead_letter"
  | "drained"
  | "pending"
  | "retrying"
  | "stale"
  | "unknown";

/**
 * Presented heartbeat health for a device source instance. Mirrors
 * `PresentedHeartbeatHealth` in
 * `reference-implementation/server/heartbeat-lease.ts`.
 */
export type DeviceSourceInstanceHeartbeatHealth =
  | "blocked"
  | "healthy"
  | "retrying"
  | "stale"
  | "starting"
  | "stopped"
  | "unknown";

export interface DeviceSourceInstance {
  device_display_name?: string | null;
  accepted_record_count?: number;
  connector_id: string;
  connector_instance_id?: string | null;
  created_at: string;
  device_id: string;
  display_name?: string | null;
  heartbeat_age_ms?: number | null;
  /**
   * Presented health, derived server-side from heartbeat age against
   * `heartbeat_lease_ms`. `stale` and `unknown` are derivations, never
   * statuses a collector reports. Render THIS — a one-shot collector that was
   * killed leaves its last status in `last_heartbeat_status` forever.
   */
  heartbeat_health?: DeviceSourceInstanceHeartbeatHealth;
  heartbeat_lease_ms?: number;
  last_error?: Record<string, unknown> | null;
  last_heartbeat_at?: string | null;
  /** Last status the collector reported. Evidence, not current health. */
  last_heartbeat_status?: string | null;
  last_ingest_at?: string | null;
  local_binding_name: string;
  local_collector_gaps?: {
    last_updated_at: string | null;
    pending_count: number;
    reasons: string[];
    unreliable?: boolean;
  };
  object: "device_source_instance";
  outbox_diagnostics?: DeviceSourceInstanceOutboxDiagnostics | null;
  outbox_state?: DeviceSourceInstanceOutboxState;
  records_pending?: number | null;
  rejected_record_count?: number;
  source_instance_id: string;
}

export interface DeviceExporter {
  /**
   * Build-derived agent version the device last reported on a heartbeat (e.g.
   * `0.0.0+43f63825f01a`). Owner-only diagnostic for spotting stale-build drift;
   * `null` when the device has never reported a version.
   */
  agent_version?: string | null;
  created_at: string;
  device_id: string;
  display_name?: string | null;
  last_error?: Record<string, unknown> | null;
  last_heartbeat_at?: string | null;
  last_ingest_at?: string | null;
  object: "device_exporter";
  revoked_at?: string | null;
  source_instances: DeviceSourceInstance[];
  stale: boolean;
  status: "active" | "revoked";
  subject_id: string;
}

export interface DeviceEnrollmentCode {
  connector_id: string;
  enrollment_code: string;
  expires_at: string;
  local_binding_name: string;
  object: "device_exporter_enrollment_code";
}

export interface StaticSecretDraftConnection {
  connection_id: string;
  connector_id: string;
  connector_instance_id: string;
  credential_kind: string;
  display_name: string;
  next_step: {
    kind: "capture_static_secret_credential";
    method: "POST";
    reason?: string;
    url: string;
  };
  object: "static_secret_draft_connection";
  status: "active" | "draft";
}

export interface StaticSecretCredentialCapture {
  auto_resume: {
    confirming_run: { run_id?: string; trace_id?: string } | null;
    error_code?: string;
    error_message?: string;
    object: "connection_self_heal";
    status: "active_run_exists" | "blocked" | "no_satisfied_action" | "started";
    terminal_status?: "failed" | "succeeded";
  } | null;
  connection_id: string;
  connector_id: string;
  connector_instance_id: string;
  credential: {
    captured_at: string | null;
    credential_kind: string | null;
    fingerprint: string | null;
    present: boolean;
    revoked_at: string | null;
    rotated_at: string | null;
    status: string | null;
  };
  deduplicated?: boolean;
  // Non-secret account identity from a synchronous credential probe ("Connected
  // as {identity}"). Null when the connector has no probe (first-sync path).
  identity: { account_identity: string; detail: string | null } | null;
  next_step: {
    kind: "run_connection";
    method: "POST";
    reason?: string;
    url: string;
  };
  object: "static_secret_credential_capture";
  validation: "first_sync" | "synchronous";
}

export interface CreateDeviceEnrollmentCodeInput {
  connector_id: string;
  display_name?: string;
  expires_in_seconds?: number;
  local_binding_name: string;
}

export async function createDeviceEnrollmentCode(
  input: CreateDeviceEnrollmentCodeInput
): Promise<DeviceEnrollmentCode> {
  return (await refFetch("/_ref/device-exporters/enrollment-codes", undefined, {
    body: JSON.stringify(input),
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as DeviceEnrollmentCode;
}

export interface StaticSecretSetupField {
  autocomplete: string | null;
  description: string | null;
  env?: string[];
  help_text: string | null;
  help_url: string | null;
  identity: boolean;
  label: string;
  name: string;
  placeholder: string | null;
  required: boolean;
  secret: boolean;
  type: "email" | "password" | "text";
}

export interface StaticSecretSetup {
  connector_id: string;
  credential_capture: {
    description: string | null;
    fields: StaticSecretSetupField[];
    kind: string;
    label: string;
    /**
     * Whether capturing this credential at all is mandatory. `false` means a
     * fully blank submission is a valid choice (e.g. Venmo — the connector
     * always falls back to browser-driven sign-in with zero saved
     * credentials); once ANY field is filled, every field still marked
     * `required: true` on itself is enforced. See
     * `static-secret-payload.ts`'s `bundledSecretPayload` for the
     * enforcement.
     */
    required: boolean;
    /** False for an optional extra the source can use without it: no page calls that a sign-in. */
    sign_in?: boolean;
    submit_label: string | null;
  };
  credential_kind: string;
  deployment_readiness: {
    blockers: Array<{ key: string; label: string; secret: boolean }>;
    guidance: string | null;
    state: "needs_config" | "ready";
  };
  display_name: string;
  file_upload?: {
    accepted_file_extensions: string[];
    accepted_file_names: string[];
    acquisition_methods: Array<{ label: string; detail: string | null; help_url: string | null; posture?: string | null }>;
    /** What the file brings; an older server does not send it. */
    description?: string | null;
    directory_field: string;
    folder_selection: boolean;
    help_text: string | null;
    label: string;
    max_file_bytes: number | null;
  };
  object: "static_secret_setup";
  // Whether the credential is validated synchronously at capture (the route
  // probes the secret and echoes the account identity before storing) or only
  // at first sync. Drives the form's validate-then-redirect flow with no
  // connector-specific branch.
  validation: "first_sync" | "synchronous";
}

export async function getStaticSecretSetup(connectorId: string): Promise<StaticSecretSetup> {
  return (await refFetch(
    `/_ref/connectors/${encodeURIComponent(connectorId)}/static-secret-setup`
  )) as StaticSecretSetup;
}

interface ConnectionUploadRead {
  state: string;
  primary_name?: string;
  files?: readonly { path: string; archive?: true; offset: number; size: number }[];
  folder?: { received_bytes: number; total_bytes: number; omitted_bytes?: number };
  reused_primary?: true;
}

export async function getConnectionUploadForRun(connectionId: string, runId: string): Promise<boolean> {
  const query = new URLSearchParams({ run_id: runId });
  const result = await refFetch(
    `/_ref/connections/${encodeURIComponent(connectionId)}/file-upload?${query}`
  ) as { run_upload?: ConnectionUploadRead | null };
  return Boolean(result.run_upload);
}

function receiptHasFolder(receipt: ConnectionUploadRead | null) {
  return Boolean(receipt?.folder || receipt?.files?.some(({ path, archive }) => archive || path.includes("/")));
}

export async function getConnectionUploadSummary(connectionId: string) {
  const result = await refFetch(`/_ref/connections/${encodeURIComponent(connectionId)}/file-upload`) as {
    current: ConnectionUploadRead | null;
    upload: ConnectionUploadRead | null;
  };
  const pending = result.upload;
  const pendingFolder = pending && ["uploading", "complete", "invalid"].includes(pending.state) && receiptHasFolder(pending) ? pending : null;
  // A file still being read takes its folder once it is read; the pages link to that step from now on.
  const folderNext = pending?.state === "ready" && !receiptHasFolder(pending);
  // A newer file that is not through yet owns the import page, so a folder link would open something else.
  const newerFile = pending && ["uploading", "complete", "invalid", "wrong_key", "retry_needed"].includes(pending.state) && !receiptHasFolder(pending);
  const pendingFiles = pendingFolder?.files?.slice(pendingFolder.reused_primary ? 1 : 0) ?? [];
  return {
    saved: Boolean(result.current || (pending && ["ready", "opened", "wrong_key", "retry_needed"].includes(pending.state))),
    currentFile: result.current?.primary_name,
    unfinishedFile: pending?.state === "uploading" ? pending.primary_name : undefined,
    canAddFolder: result.current?.state === "opened" && !receiptHasFolder(result.current) && !newerFile,
    folderNext,
    unfinishedFolder: pendingFolder ? {
      received: pendingFolder.folder?.received_bytes ?? pendingFiles.reduce((sum, file) => sum + file.offset, 0),
      total: pendingFolder.folder ? pendingFolder.folder.total_bytes - (pendingFolder.folder.omitted_bytes ?? 0) : pendingFiles.reduce((sum, file) => sum + file.size, 0),
    } : null,
  };
}

/**
 * The connector's saved-sign-in setup, or null when the connector has none. A connector that signs in only in a
 * browser (ChatGPT, for example) is answered with 409 static_secret_credential_unsupported; that is "no setup",
 * not a failed read, so its sign-in page still opens.
 */
export async function getStaticSecretSetupIfAny(connectorId: string): Promise<StaticSecretSetup | null> {
  try {
    return await getStaticSecretSetup(connectorId);
  } catch (error) {
    if (error instanceof RefRequestError && error.status === 409 && refErrorCode(error.bodyText) === "static_secret_credential_unsupported") {
      return null;
    }
    throw error;
  }
}

export async function createStaticSecretDraftConnection(
  connectorId: string,
  setupFields: Record<string, string>,
  options: { displayName?: string | null } = {}
): Promise<StaticSecretDraftConnection> {
  return (await refFetch(`/_ref/connectors/${encodeURIComponent(connectorId)}/draft-connection`, undefined, {
    body: JSON.stringify({
      setup_fields: setupFields,
      ...(options.displayName ? { display_name: options.displayName } : {}),
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as StaticSecretDraftConnection;
}

export async function captureStaticSecretCredential(input: {
  connectionId: string;
  credentialKind: string;
  secret: string;
  setupFields?: Record<string, string>;
}): Promise<StaticSecretCredentialCapture> {
  try {
    return (await refFetch(
      `/_ref/connections/${encodeURIComponent(input.connectionId)}/static-secret-credential`,
      undefined,
      {
        body: JSON.stringify({
          credential_kind: input.credentialKind,
          secret: input.secret,
          ...(input.setupFields ? { setup_fields: input.setupFields } : {}),
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }
    )) as StaticSecretCredentialCapture;
  } catch (err) {
    // A capture refusal — the 400 synchronous validation rejection, or a 409
    // replacement-authority conflict — becomes a typed error so the action
    // keeps the owner on the form. Nothing was stored either way. The message
    // is the reference server's own owner-causal reason, carried verbatim.
    if (err instanceof RefRequestError) {
      const code = refErrorCode(err.bodyText);
      if (isCredentialRefusal(err.status, code)) {
        // StaticSecretValidationError threads `err` through to Error's native
        // `cause` (see its constructor above); Biome's syntactic check doesn't
        // look inside a custom class to see that.
        // biome-ignore lint/style/useErrorCause: see comment above.
        throw new StaticSecretValidationError(err.message, code ?? "static_secret_credential_rejected", err);
      }
    }
    throw err;
  }
}

// Owner-facing static-secret setup lifecycle. Projected from the connection's
// real status, non-secret credential metadata, and current/last run — never an
// onboarding-only enum. `setup_state` maps onto the canonical connection-health
// vocabulary the rest of the dashboard uses.
export type StaticSecretSetupStateValue =
  | "active"
  | "awaiting_browser_login"
  | "awaiting_credential"
  | "first_sync_failed"
  | "first_sync_pending"
  | "first_sync_running"
  | "first_sync_unverified_missing_counts"
  | "first_sync_unverified_zero"
  | "first_sync_verified_empty"
  /** @deprecated Kept for references that still emit the pre-disposition state. */
  | "first_sync_zero_yield"
  | "paused"
  | "revoked"
  | "unknown";

export type ConnectionSetupKind = "browser_session" | "manual_upload" | "static_secret" | "unknown";

export interface ConnectionSetupStatus {
  account_identity: string | null;
  connection_id: string;
  connector_id: string;
  created_at: string | null;
  credential: {
    captured_at: string | null;
    credential_kind: string | null;
    present: boolean;
    rotated_at: string | null;
  };
  display_name: string | null;
  health_state: string;
  import_receipt: {
    acquisition_method: string | null;
    accepted_count: number | null;
    batch_id: string | null;
    date_range: {
      end: string | null;
      start: string | null;
    } | null;
    detected_format: string | null;
    duplicate_count: number | null;
    estimated_attachments: number | null;
    estimated_chats: number | null;
    estimated_messages: number | null;
    estimated_participants: number | null;
    estimated_points: number | null;
    estimated_segments: number | null;
    failed_count: number | null;
    media_coverage: unknown;
    parsed_count: number | null;
    remediation: string | null;
    skipped_count: number | null;
    status: string | null;
    uploaded_file_name: string | null;
    warnings: string[];
  } | null;
  last_error: {
    reason: string;
    remediation: string;
  } | null;
  object: "connection_setup_status";
  pending: boolean;
  run: {
    finished_at: string | null;
    records_emitted: number | null;
    reported_records_emitted: number | null;
    run_id: string | null;
    started_at: string | null;
    status: string | null;
  } | null;
  running: boolean;
  setup_kind: ConnectionSetupKind;
  setup_material: {
    captured_at: string | null;
    kind: ConnectionSetupKind;
    label: string;
    present: boolean;
  };
  setup_state: StaticSecretSetupStateValue;
  status: string;
  terminal_setup_disposition: RefTerminalSetupDisposition | null;
  updated_at: string | null;
}

export type StaticSecretSetupStatus = ConnectionSetupStatus;

export interface RejectedRecordReceipt {
  firstInputIndex: number | null;
  payloadBytes: number | null;
  reasonCode: string;
  receiptId: string;
  stream: string;
}

export interface RecordRejectionReceiptPage {
  nextCursor: string | null;
  receipts: RejectedRecordReceipt[];
}

const RUN_RECEIPT_PAGE_SIZE = 25;

/** One page of a run's record-rejection receipts; the server filters by run and pages by cursor. */
export async function listRunRecordRejectionReceipts(
  connectionId: string,
  runId: string,
  cursor: string | null
): Promise<RecordRejectionReceiptPage> {
  const body = (await refFetch(`/_ref/connections/${encodeURIComponent(connectionId)}/record-rejections`, {
    cursor: cursor ?? undefined,
    limit: RUN_RECEIPT_PAGE_SIZE,
    run_id: runId,
  })) as { data?: unknown; next_cursor?: unknown } | null;
  const receipts: RejectedRecordReceipt[] = [];
  for (const item of (Array.isArray(body?.data) ? body.data : []) as Record<string, unknown>[]) {
    if (typeof item.receipt_id !== "string" || typeof item.stream !== "string") {
      continue;
    }
    receipts.push({
      firstInputIndex: isCount(item.first_input_index) ? item.first_input_index : null,
      payloadBytes: isCount(item.payload_bytes) ? item.payload_bytes : null,
      reasonCode: typeof item.reason_code === "string" ? item.reason_code : "unknown",
      receiptId: item.receipt_id,
      stream: item.stream,
    });
  }
  return { nextCursor: typeof body?.next_cursor === "string" ? body.next_cursor : null, receipts };
}

export async function getConnectionSetupStatus(
  connectionId: string,
  runId?: string | null
): Promise<ConnectionSetupStatus> {
  const suffix = runId ? `?run_id=${encodeURIComponent(runId)}` : "";
  return (await refFetch(
    `/_ref/connections/${encodeURIComponent(connectionId)}/setup-status${suffix}`
  )) as ConnectionSetupStatus;
}

export function getStaticSecretSetupStatus(
  connectionId: string,
  runId?: string | null
): Promise<StaticSecretSetupStatus> {
  return getConnectionSetupStatus(connectionId, runId);
}

// ---------------------------------------------------------------------------
// Manual/upload setup: owner-session file capture for manual_or_upload sources
// ---------------------------------------------------------------------------

export interface ManualUploadSetup {
  accepted_file_extensions: string[];
  accepted_file_names: string[];
  acquisition_methods: {
    detail: string | null;
    help_url: string | null;
    label: string;
    platform: string | null;
    posture: string | null;
  }[];
  connector_id: string;
  description: string | null;
  display_name: string;
  help_text: string | null;
  help_url: string | null;
  label: string;
  large_file_fallback: string | null;
  max_file_bytes: number | null;
  object: "manual_upload_setup";
  /** The service as the manifest names it, apart from the connector's label in `display_name`. Absent from older servers. */
  service_name?: string | null;
  validation_expectations: string[];
}

export interface ManualUploadDraftConnection {
  batch_id?: string | null;
  connection_id: string;
  connector_id: string;
  connector_instance_id: string;
  display_name: string;
  next_step: {
    kind: "run_connection" | "show_status";
    method: "GET" | "POST";
    reason?: string;
    url: string;
  };
  object: "manual_upload_draft_connection" | "manual_upload_known_artifact";
  receipt?: Record<string, unknown> | null;
  status: "draft" | string;
  uploaded_file_name: string;
  validation?: {
    date_range: { end: string | null; start: string | null };
    detected_format: string;
    estimated_attachments?: number;
    estimated_chats?: number;
    estimated_messages?: number;
    estimated_participants?: number;
    estimated_points?: number;
    estimated_segments?: number;
    estimated_records?: number;
    source_identity?: unknown;
    status: string;
  } | null;
}

export interface ManualUploadValidationPreview {
  connector_id: string;
  display_name: string;
  duplicate: {
    batch_id: string;
    connection_id: string;
    receipt?: Record<string, unknown> | null;
    status: string;
  } | null;
  next_step: {
    kind: "confirm_import" | "show_status";
    method: "GET" | "POST";
    reason?: string;
    url: string;
  };
  object: "manual_upload_validation_preview";
  uploaded_file_name: string;
  validation?: ManualUploadDraftConnection["validation"] & {
    media_coverage?: unknown;
    remediation?: string;
    warnings?: string[];
  };
}

export async function getManualUploadSetup(connectorId: string): Promise<ManualUploadSetup> {
  return (await refFetch(
    `/_ref/connectors/${encodeURIComponent(connectorId)}/manual-upload-setup`
  )) as ManualUploadSetup;
}

// Matches server/transport.ts's PDPP_MANUAL_UPLOAD_STREAM_CONTENT_TYPE.
// Every manual-upload route that accepts a raw file body requires this
// exact Content-Type so the RS's dedicated streaming parser (not the
// wildcard whole-buffer parser) handles the request -- a browser fetch()
// call with `body: file` and no explicit Content-Type would otherwise
// default to the File object's own MIME type (commonly text/plain or
// application/octet-stream for a .txt/.zip export), silently falling
// through to the buffering parser for a multi-GB upload.
const MANUAL_UPLOAD_STREAM_CONTENT_TYPE = "application/vnd.pdpp.manual-upload";

async function postManualUploadFile(
  path: string,
  file: File,
  errorPrefix: string,
  options: { connectionId?: string | null; displayName?: string | null } = {}
): Promise<unknown> {
  const url = new URL(`${getAsInternalUrl()}${path}`);
  url.searchParams.set("file_name", file.name);
  if (options.connectionId) {
    url.searchParams.set("connection_id", options.connectionId);
  }
  if (options.displayName) {
    url.searchParams.set("display_name", options.displayName);
  }
  const init = await withOwnerSessionCookie({
    body: file,
    cache: "no-store",
    headers: { "Content-Type": MANUAL_UPLOAD_STREAM_CONTENT_TYPE },
    method: "POST",
  });
  let res: Response;
  try {
    res = await referenceFetch(url.toString(), init);
  } catch (err) {
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach authorization server at ${getAsInternalUrl()}`, err);
  }
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 401 && isOwnerSessionRequiredBody(body)) {
      await redirectToOwnerLogin();
    }
    throw new RefRequestError(describeErrorText(body, `${errorPrefix} (${res.status})`), res.status, body);
  }
  return res.json();
}

export async function validateManualUploadArtifact(
  connectorId: string,
  file: File,
  options: { connectionId?: string | null; displayName?: string | null } = {}
): Promise<ManualUploadValidationPreview> {
  return (await postManualUploadFile(
    `/_ref/connectors/${encodeURIComponent(connectorId)}/manual-upload-validation-preview`,
    file,
    "manual upload validation failed",
    options
  )) as ManualUploadValidationPreview;
}

export async function createManualUploadDraftConnection(
  connectorId: string,
  file: File,
  options: { connectionId?: string | null; displayName?: string | null } = {}
): Promise<ManualUploadDraftConnection> {
  return (await postManualUploadFile(
    `/_ref/connectors/${encodeURIComponent(connectorId)}/manual-upload-draft-connection`,
    file,
    "manual upload failed",
    options
  )) as ManualUploadDraftConnection;
}

export async function listDeviceExporters(): Promise<ListResponse<DeviceExporter>> {
  return (await refFetch("/_ref/device-exporters")) as ListResponse<DeviceExporter>;
}

export async function listDeviceExporterSourceInstances(
  opts: { connector_instance_id?: string; device_id?: string } = {}
): Promise<ListResponse<DeviceSourceInstance>> {
  return (await refFetch(
    "/_ref/device-exporters/source-instances",
    opts as Record<string, string | number | undefined>
  )) as ListResponse<DeviceSourceInstance>;
}

export async function listDeviceExporterDiagnostics(): Promise<ListResponse<DeviceExporter>> {
  return (await refFetch("/_ref/device-exporters/diagnostics")) as ListResponse<DeviceExporter>;
}

export async function revokeDeviceExporter(deviceId: string, onlyUnused = false): Promise<{
  device_id: string;
  object: "device_exporter_revocation";
  revoked_at: string;
}> {
  const path = `/_ref/device-exporters/${encodeURIComponent(deviceId)}/revoke`;
  return (await refFetch(onlyUnused ? `${path}/unused` : path, undefined, {
    method: "POST",
  })) as {
    device_id: string;
    object: "device_exporter_revocation";
    revoked_at: string;
  };
}

export async function refSearch(query: string): Promise<{
  object: "search_result";
  traces: TraceSummary[];
  grants: GrantSummary[];
  runs: RunSummary[];
  exact: { kind: "trace" | "grant" | "run"; id: string } | null;
}> {
  return (await refFetch("/_ref/search", { q: query })) as {
    object: "search_result";
    traces: TraceSummary[];
    grants: GrantSummary[];
    runs: RunSummary[];
    exact: { kind: "trace" | "grant" | "run"; id: string } | null;
  };
}

/** Who is asking, as the server projects it: no redirect path or query, ever. */
export interface PendingApprovalClient {
  /** The name the app gave, or null when it gave none. */
  display_name: string | null;
  /** When the app registered with this server. */
  registered_at: string | null;
  /** The host the app sends the owner back to. */
  return_host: string | null;
  /** Set only when this server verified the app's domain. */
  verified_domain: string | null;
  /** The app has no way to renew its access, so it must ask again after a year at the latest. */
  cannot_renew?: boolean;
  /** Set only for an app configured on this server. */
  set_up_on_server?: boolean;
}

export interface PendingConsentApproval {
  approval_id: string;
  /** Batch requests require the hosted per-source review ceremony. */
  batch: boolean;
  client?: PendingApprovalClient | null;
  client_id?: string | null;
  created_at: string;
  /** The stored request cannot be read: it can be dismissed, never allowed. */
  damaged?: boolean;
  grant_preview?: {
    source?: SourceObject | null;
    streams?: Array<{ name?: string } | string>;
  } | null;
  kind: "consent";
  object: "approval";
  user_code?: string | null;
}

export interface PendingOwnerDeviceApproval {
  approval_id: string;
  client?: PendingApprovalClient | null;
  client_id?: string | null;
  created_at: string;
  grant_preview?: null;
  kind: "owner_device";
  object: "approval";
  user_code?: string | null;
}

export type PendingApproval = PendingConsentApproval | PendingOwnerDeviceApproval;

export async function listPendingApprovals(): Promise<ListResponse<PendingApproval>> {
  return (await refFetch("/_ref/approvals")) as ListResponse<PendingApproval>;
}

export type ApprovalReviewJson =
  | boolean
  | null
  | number
  | string
  | ApprovalReviewJson[]
  | { [key: string]: ApprovalReviewJson };

export interface ReviewedStreamArtifact {
  fields: string[];
  instance_ids: string[];
  name: string;
  resources?: string[];
  time_constraint?: { field: string; since?: string; until?: string };
}

export interface ReviewedClientArtifact {
  client_display?: {
    logo_uri?: string | null;
    name?: string | null;
    policy_uri?: string | null;
    tos_uri?: string | null;
    uri?: string | null;
  } | null;
  client_id: string;
  registration_mode: string;
}

export interface ReviewedSourceArtifact {
  id: string;
  kind: string;
}

export interface SourceDeclarationArtifact {
  accepted_revision_reference?: string;
  digest: string;
  publisher_attribution?: {
    id: string;
    status: "unverified";
  };
  resource_authority?: { status: "local_operator_provisioned" } | { authority_binding: string; status: "verified" };
  version: string;
}

export interface ReviewClientClaimsArtifact {
  commitments: string[];
}

export interface SingleConsentApprovalArtifact {
  access_mode: string;
  ai_training_consented: boolean | null;
  client: ReviewedClientArtifact;
  client_claims: ReviewClientClaimsArtifact | null;
  expires_at: string | null;
  purpose_code: string;
  purpose_description: string | null;
  /** The server wrote the purpose; the app stated none. */
  purpose_set_by?: "server";
  resolved_streams: ReviewedStreamArtifact[];
  retention: { max_duration?: string; on_expiry?: string } | null;
  selection_preset: string | null;
  source: ReviewedSourceArtifact;
  source_declaration: SourceDeclarationArtifact;
  subject: { id: string };
  version: "reference.approval-review.v1";
}

export interface BatchConsentApprovalArtifact {
  access_mode: string | null;
  approved_source_indexes: number[];
  client: ReviewedClientArtifact;
  expires_at: string | null;
  parent_package_id: string | null;
  source_narrowing: Record<string, ApprovalReviewJson>;
  sources: Array<{
    access_mode: string;
    client_claims: ReviewClientClaimsArtifact | null;
    index: number;
    purpose_code: string;
    purpose_description: string | null;
    resolved_streams: ReviewedStreamArtifact[];
    retention: { max_duration?: string; on_expiry?: string } | null;
    selection_preset: string | null;
    source: ReviewedSourceArtifact;
    source_declaration: SourceDeclarationArtifact;
  }>;
  subject: { id: string };
  version: "reference.batch-approval-review.v1";
}

export type ConsentApprovalArtifact = SingleConsentApprovalArtifact | BatchConsentApprovalArtifact;

export interface ConsentApprovalReview {
  approval_id: string;
  approval_review: ConsentApprovalArtifact;
  approval_review_revision: string;
  batch: boolean;
  consent_display?: {
    sourceName: string | null;
    allStreamsCount?: number | null;
    fieldCounts?: Readonly<Record<string, number>>;
    streamLabels: Readonly<Record<string, string | null>>;
    timeTerms?: Readonly<Record<string, { contentMayExceed?: boolean; meaning?: string | null; undatedPossible?: boolean }>>;
    accounts?: readonly (string | { name: string | null; accountLabel?: string; connectionId?: string | null; presentationName?: string } | null)[];
  };
  kind: "consent";
  object: "approval_review";
  request_uri: string;
}

export interface LegacyConsentApprovalReview {
  approval_id: string;
  client: {
    client_id: string;
    display: { name: string | null; policy_uri: string | null; tos_uri: string | null; uri: string | null };
    registration_mode: string;
  };
  created_at: string;
  expires_at: string;
  grant_outcome: { access_mode: string; description: string };
  kind: "consent";
  object: "approval_review";
  purpose: { code: string | null; description: string | null };
  retention: ApprovalReviewJson | null;
  source: { id: string; kind: "connector" | "provider_native" } | null;
  streams: Array<{
    client_claims: ApprovalReviewJson | null;
    connection_id: string | null;
    fields: string[] | null;
    name: string;
    necessity: string | null;
    resources: ApprovalReviewJson[] | null;
    time_range: { since: string | null } | null;
    view: string | null;
  }>;
  trust: "unverified";
}

export interface OwnerDeviceApprovalReview {
  approval_id: string;
  client_id: string;
  created_at: string;
  expires_at: string;
  kind: "owner_device";
  object: "approval_review";
}

export type ApprovalReview = ConsentApprovalReview | OwnerDeviceApprovalReview;

export interface ApprovalOutcome {
  state: "waiting" | "approved" | "refused" | "expired";
  name: string | null;
  address: string | null;
  clientId?: string | null;
  refusedByOwner?: true;
}

export async function findApprovalOutcome(approvalId: string): Promise<ApprovalOutcome | null> {
  try {
    return (await refFetch(`/_ref/approvals/${encodeURIComponent(approvalId)}/outcome`)) as ApprovalOutcome;
  } catch (error) {
    if (error instanceof RefNotFoundError) return null;
    throw error;
  }
}

export async function getPendingApprovalReview(approvalId: string): Promise<ApprovalReview> {
  const detail = (await refFetch(`/_ref/approvals/${encodeURIComponent(approvalId)}`)) as
    | LegacyConsentApprovalReview
    | OwnerDeviceApprovalReview;
  if (detail.kind !== "consent") {
    return detail;
  }
  const body = (await refFetch("/consent/review", undefined, {
    body: JSON.stringify({ approval_id: approvalId }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  })) as {
    approval_review?: unknown;
    approval_review_revision?: unknown;
    batch?: unknown;
    consent_display?: ConsentApprovalReview["consent_display"];
    request_uri?: unknown;
  };
  if (
    typeof body.request_uri !== "string" ||
    typeof body.approval_review_revision !== "string" ||
    !body.approval_review ||
    typeof body.approval_review !== "object" ||
    Array.isArray(body.approval_review)
  ) {
    throw new RefRequestError(
      "consent review did not return an immutable approval artifact",
      400,
      JSON.stringify(body)
    );
  }
  return {
    approval_id: detail.approval_id,
    approval_review: body.approval_review as ConsentApprovalArtifact,
    approval_review_revision: body.approval_review_revision,
    batch: body.batch === true,
    ...(body.consent_display ? { consent_display: body.consent_display } : {}),
    kind: "consent",
    object: "approval_review",
    request_uri: body.request_uri,
  };
}

/** Operator-issued OAuth client (one per dashboard-issued bearer). */
export interface OwnerIssuedClient {
  /** Live, subject-scoped owner bearers. The identifiers are public revoke handles. */
  full_access_tokens?: readonly { id: string; createdAt: string }[];
  active_token_count: number;
  client_id: string;
  client_name: string | null;
  created_at: string;
}

/**
 * Operator-scoped listing of dynamic clients the dashboard registered for the
 * signed-in operator (one per issued owner self-export bearer). Backs the
 * Tokens page list + Revoke UX.
 *
 * Spec: openspec/changes/dcr-per-owner-token-with-revoke/specs/
 *       reference-implementation-architecture/spec.md
 */
export async function listOwnerIssuedClients(): Promise<ListResponse<OwnerIssuedClient>> {
  const inventory = (await refFetch("/_ref/clients", { owner: "true" })) as ListResponse<OwnerIssuedClient>;
  if (!inventory || inventory.object !== "list" || inventory.has_more !== false || !Array.isArray(inventory.data)) {
    throw new Error("Owner-issued client inventory is incomplete or invalid.");
  }
  return inventory;
}

export interface UpdatedOwnerClient {
  client_id: string;
  client_name: string | null;
  created_at: string;
  updated_at: string | null;
}

/**
 * RFC 7592 client-name update (`PATCH /oauth/register/:clientId`). Edits the
 * owner-facing credential label only; scope and bearer material are not
 * editable. The AS bumps `oauth_clients.updated_at`, so the next
 * `listOwnerIssuedClients()` read reflects the rename in one render cycle.
 *
 * Owner-session-gated. `10.C.1`.
 */
export async function updateOwnerClientName(clientId: string, clientName: string): Promise<UpdatedOwnerClient> {
  return (await refFetch(`/oauth/register/${encodeURIComponent(clientId)}`, undefined, {
    body: JSON.stringify({ client_name: clientName }),
    headers: { "content-type": "application/json" },
    method: "PATCH",
  })) as UpdatedOwnerClient;
}

/**
 * One active bearer token issued against an owner client. The `token_id_public`
 * is a non-reversible digest of the live bearer — it is a stable revoke handle,
 * never a usable credential. The literal bearer never leaves the AS.
 *
 * `10.C.2`.
 */
export interface OwnerClientToken {
  created_at: string;
  expires_at: string | null;
  object: "owner_client_token";
  token_id_public: string;
  token_kind: string;
}

/**
 * Per-client active-token listing (`GET /_ref/clients/:clientId/tokens?owner=true`).
 * Backs the drilldown a client shows when `active_token_count > 1`. Owner-session-gated.
 * No literal bearer is present in the response.
 */
export async function listOwnerClientTokens(clientId: string): Promise<ListResponse<OwnerClientToken>> {
  return (await refFetch(`/_ref/clients/${encodeURIComponent(clientId)}/tokens`, {
    owner: "true",
  })) as ListResponse<OwnerClientToken>;
}

/**
 * Per-token revoke (`DELETE /_ref/clients/:clientId/tokens/:tokenIdPublic`).
 * Revokes exactly one bearer, addressed by its non-bearer public id, without
 * deleting the client or its other tokens. Owner-session-gated. `10.C.3`.
 */
export async function revokeOwnerClientToken(
  clientId: string,
  tokenIdPublic: string
): Promise<{ object: "owner_client_token_revocation"; revoked: boolean; token_id_public: string }> {
  return (await refFetch(
    `/_ref/clients/${encodeURIComponent(clientId)}/tokens/${encodeURIComponent(tokenIdPublic)}`,
    undefined,
    { method: "DELETE" }
  )) as { object: "owner_client_token_revocation"; revoked: boolean; token_id_public: string };
}

export interface CimdClientDocument {
  client_id: string;
  client_name: string | null;
  created_at: string;
  document_id: string;
  logo_uri: string | null;
  object: "cimd_client_metadata_document";
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  updated_at: string;
}

export interface CreateCimdClientDocumentInput {
  clientName?: string | null;
  logoUri?: string | null;
  redirectUris: string[];
}

export async function listCimdClientDocuments(): Promise<ListResponse<CimdClientDocument>> {
  return (await refFetch("/_ref/cimd-client-documents")) as ListResponse<CimdClientDocument>;
}

export async function createCimdClientDocument(input: CreateCimdClientDocumentInput): Promise<CimdClientDocument> {
  return (await refFetch("/_ref/cimd-client-documents", undefined, {
    body: JSON.stringify(input),
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as CimdClientDocument;
}

/** Every permission the removal of a hosted client document would end or has to ask about. */
export async function reviewCimdClientDocumentRemoval(documentId: string): Promise<{ grants: readonly AccessEndingGrant[] }> {
  return (await refFetch("/_ref/access-endings/review", {
    action: "disconnect_client",
    document_id: documentId,
  })) as { grants: readonly AccessEndingGrant[] };
}

/** `dispositions` is keep or delete for each permission the review lists; the server refuses the delete without them. */
export async function deleteCimdClientDocument(documentId: string, dispositions: Record<string, EndingDisposition>): Promise<{
  client_id: string;
  deleted: true;
  document_id: string;
  object: "cimd_client_metadata_document_deletion";
}> {
  return (await refFetch(`/_ref/cimd-client-documents/${encodeURIComponent(documentId)}`, undefined, {
    body: JSON.stringify({ dispositions }),
    headers: { "content-type": "application/json" },
    method: "DELETE",
  })) as {
    client_id: string;
    deleted: true;
    document_id: string;
    object: "cimd_client_metadata_document_deletion";
  };
}

// ---------------------------------------------------------------------------
// Client event subscriptions — operator oversight surface
//
// Spec: openspec/changes/add-client-event-subscription-management/specs/
//       reference-implementation-architecture/spec.md
// ---------------------------------------------------------------------------

export type ClientEventSubscriptionStatus =
  | "pending_verification"
  | "active"
  | "disabled"
  | "disabled_failure"
  | "disabled_revoked"
  | "deleted";

export interface ClientEventSubscriptionSummary {
  callback_host: string;
  client_id: string;
  created_at: string;
  disabled_at: string | null;
  disabled_reason: string | null;
  final_failure_count: number;
  grant_id: string;
  last_attempt_ok: boolean | null;
  last_attempt_status_code: number | null;
  last_attempted_at: string | null;
  pending_queue_count: number;
  status: ClientEventSubscriptionStatus;
  subscription_id: string;
  updated_at: string;
}

export interface ClientEventSubscriptionAttempt {
  attempt_id: number;
  attempted_at: string;
  error: string | null;
  event_id: string;
  event_type: string;
  latency_ms: number | null;
  ok: boolean;
  queue_id: number;
  response_snippet: string | null;
  status_code: number | null;
}

export interface ClientEventSubscriptionDetail extends ClientEventSubscriptionSummary {
  callback_url: string;
  recent_attempts: ClientEventSubscriptionAttempt[];
  scope: { source?: unknown; streams?: Array<{ name: string }> } | null;
  subject_id: string;
}

export interface ListClientEventSubscriptionsQuery {
  client_id?: string;
  grant_id?: string;
  status?: ClientEventSubscriptionStatus | string;
}

export async function listClientEventSubscriptions(
  opts: ListClientEventSubscriptionsQuery = {}
): Promise<ListResponse<ClientEventSubscriptionSummary>> {
  return (await refFetch(
    "/_ref/event-subscriptions",
    opts as Record<string, string | number | undefined>
  )) as ListResponse<ClientEventSubscriptionSummary>;
}

export async function getClientEventSubscription(
  subscriptionId: string
): Promise<ClientEventSubscriptionDetail | null> {
  try {
    return (await refFetch(
      `/_ref/event-subscriptions/${encodeURIComponent(subscriptionId)}`
    )) as ClientEventSubscriptionDetail;
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      return null;
    }
    throw err;
  }
}

export async function disableClientEventSubscription(
  subscriptionId: string,
  reason?: string | null
): Promise<ClientEventSubscriptionDetail> {
  return (await refFetch(`/_ref/event-subscriptions/${encodeURIComponent(subscriptionId)}/disable`, undefined, {
    body: JSON.stringify(reason ? { reason } : {}),
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as ClientEventSubscriptionDetail;
}

/**
 * Owner-facing grant-package summary used by the dashboard list view.
 * Mirrors the `_ref/grant-packages` envelope. Never carries secret
 * material — the underlying storage does not expose token bytes through
 * this surface.
 */
export interface GrantPackageSummary {
  approved_at: string | null;
  client_id: string;
  created_at: string;
  member_count: number;
  object: "grant_package_summary";
  package_id: string;
  parent_package_id: string | null;
  revoked_at: string | null;
  status: string;
  subject_id: string;
}

export interface GrantPackageChild {
  added_at: string;
  grant_id: string;
  grant_status: string;
  member_status: string;
  object: "grant_package_child";
  revoked_at: string | null;
  source: { kind?: string; id?: string; connector_id?: string; connection_id?: string | null } | null;
}

export interface GrantPackageDetail {
  approved_at: string | null;
  children: GrantPackageChild[];
  client_id: string;
  created_at: string;
  member_count: number;
  object: "grant_package";
  package_id: string;
  parent_package_id: string | null;
  /**
   * The raw `grant_packages.status` column, as distinct from the derived
   * `status` below (active / expired / revoked). Use this — never `status` —
   * to decide whether to OFFER revocation: an expired package has not been
   * revoked and is still revokable. Optional because an older reference
   * server does not send it; callers should treat its absence as "fall back
   * to `status`".
   */
  persisted_status?: string;
  revoked_at: string | null;
  scenario_id: string | null;
  /** Derived lifecycle for DISPLAY: active / expired / revoked. */
  status: string;
  subject_id: string;
  trace_id: string | null;
}

/**
 * Cumulative per-client view across one client's lineage of incremental
 * add-source authorization records linked by `parent_package_id`.
 * Lineage is grouping/audit metadata only — every source authorization remains
 * independently revocable.
 */
export interface CumulativeClientPackage {
  approved_at: string | null;
  created_at: string;
  member_count: number;
  object: "grant_package_lineage_member";
  package_id: string;
  parent_package_id: string | null;
  revoked_at: string | null;
  status: string;
}

export interface CumulativeClientChild {
  added_at: string;
  grant_id: string;
  grant_status: string;
  member_status: string;
  object: "grant_package_child";
  package_id: string;
  revoked_at: string | null;
  source: { kind?: string; id?: string; connector_id?: string; connection_id?: string | null } | null;
}

export interface CumulativeClientAccess {
  active_child_count: number;
  children: CumulativeClientChild[];
  client_id: string;
  experimental: string;
  object: "grant_package_cumulative_view";
  package_count: number;
  packages: CumulativeClientPackage[];
  root_package_id: string;
  subject_id: string;
}

export async function listGrantPackages(): Promise<ListResponse<GrantPackageSummary>> {
  return (await refFetch("/_ref/grant-packages")) as ListResponse<GrantPackageSummary>;
}

export interface GrantPackageCount {
  count: number;
  object: "grant_package_count";
}

/**
 * Cheap grant-package count (`GET /_ref/grant-packages/count`) so the overview
 * can surface package presence/count without paging the full list. Owner-session-gated.
 * `10.C.4`.
 */
export async function getGrantPackageCount(): Promise<GrantPackageCount> {
  return (await refFetch("/_ref/grant-packages/count")) as GrantPackageCount;
}

/**
 * Find a grant's parent package id, if any. Issues a narrow `_ref/grants?q=…`
 * read and inspects the resulting row. Returns null when no matching row
 * exists or the row is not package-bound.
 *
 * Used by the grant detail page to render the package pivot affordance
 * without minting a dedicated lookup endpoint.
 */
export async function lookupGrantPackageIdForGrant(grantId: string): Promise<string | null> {
  if (!grantId) {
    return null;
  }
  try {
    const page = await listGrants({ limit: 5, q: grantId });
    for (const row of page.data) {
      if (row.grant_id === grantId && typeof row.grant_package_id === "string" && row.grant_package_id.length > 0) {
        return row.grant_package_id;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export async function getGrantPackage(packageId: string, signal?: AbortSignal): Promise<GrantPackageDetail | null> {
  try {
    return (await refFetch(`/_ref/grant-packages/${encodeURIComponent(packageId)}`, undefined, { signal })) as GrantPackageDetail;
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      return null;
    }
    throw err;
  }
}

/**
 * Cumulative per-client view across the related access records.
 * Returns null when the access-group id is unknown.
 */
export async function getCumulativeClientAccess(packageId: string): Promise<CumulativeClientAccess | null> {
  try {
    return (await refFetch(
      `/_ref/grant-packages/${encodeURIComponent(packageId)}/cumulative`
    )) as CumulativeClientAccess;
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      return null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Browser-enrollment shell: in-dashboard browser-bound connector setup
// ---------------------------------------------------------------------------

/**
 * Response from POST /_ref/connectors/:connectorId/browser-enrollment-shell.
 *
 * Creates a draft connection shell for a browser-bound connector. This is the
 * Plaid link_token analog: a short-lived (2h), owner-session-only draft row
 * that the in-dashboard neko browser flow transitions to active once the owner
 * completes login and the connector captures a valid session. Until enrollment
 * completes the shell is invisible to all list/read surfaces.
 */
export interface BrowserEnrollmentShell {
  connection_id: string;
  connector_id: string;
  connector_instance_id: string;
  display_name: string;
  enrollment_expires_at: string;
  next_step: {
    kind: "browser_enrollment_run";
    reason: string;
  };
  object: "browser_enrollment_shell";
  status: "draft";
}

/**
 * Create a browser-enrollment shell for a browser-bound connector.
 *
 * Owner-session cookie required. Returns a draft connection_id + TTL that the
 * browser-session connect page uses to start an enrollment run.
 */
export async function createBrowserEnrollmentShell(
  connectorId: string,
  options: { displayName?: string | null } = {}
): Promise<BrowserEnrollmentShell> {
  const body = options.displayName?.trim() ? { display_name: options.displayName.trim() } : {};
  return (await refFetch(`/_ref/connectors/${encodeURIComponent(connectorId)}/browser-enrollment-shell`, undefined, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as BrowserEnrollmentShell;
}

/**
 * Abandon (retire) a browser-enrollment shell when the owner cancels setup.
 * No-op if the shell is already revoked. Typed 409 if enrollment is already
 * complete (shell is active).
 */
export async function abandonBrowserEnrollmentShell(
  connectionId: string
): Promise<{ object: "enrollment_abandoned"; connection_id: string; connector_id: string; status: string }> {
  return (await refFetch(`/_ref/connections/${encodeURIComponent(connectionId)}/abandon-enrollment`, undefined, {
    body: "{}",
    headers: { "content-type": "application/json" },
    method: "POST",
  })) as { object: "enrollment_abandoned"; connection_id: string; connector_id: string; status: string };
}

export type { SyncHistory, SyncHistoryQuery as SyncHistoryInput, SyncDay, SyncEntry, SyncOutcome } from "pdpp-reference-implementation/sync-history";
export type { AppHistory, AppHistoryInput, AppReadDay, AppReadEntry, AppLastRead, AppLook, AccessChange } from "pdpp-reference-implementation/app-history";
export async function listSyncHistory(input: import("pdpp-reference-implementation/sync-history").SyncHistoryQuery): Promise<import("pdpp-reference-implementation/sync-history").SyncHistory> {
  return await refFetch(`/_ref/sync-history?${historyQuery(input)}`) as import("pdpp-reference-implementation/sync-history").SyncHistory;
}
export async function listAppHistory(input: import("pdpp-reference-implementation/app-history").AppHistoryInput): Promise<import("pdpp-reference-implementation/app-history").AppHistory> {
  return await refFetch(`/_ref/app-history?${historyQuery(input)}`) as import("pdpp-reference-implementation/app-history").AppHistory;
}
export async function listAppLastReads(input: import("pdpp-reference-implementation/app-history").AppHistoryInput): Promise<import("pdpp-reference-implementation/app-history").AppLastRead[]> {
  return await refFetch(`/_ref/app-history/last-read?${historyQuery(input)}`) as import("pdpp-reference-implementation/app-history").AppLastRead[];
}
export async function listRecentAppRecords(input: import("pdpp-reference-implementation/app-history").AppReadScope): Promise<import("pdpp-reference-implementation/app-history").RecentAppRecords> {
  return await refFetch(`/_ref/app-history/records?${historyQuery(input)}`) as import("pdpp-reference-implementation/app-history").RecentAppRecords;
}
function historyQuery(input: object): string {
  const params = new URLSearchParams();
  for (const [key,value] of Object.entries(input)) {
    if (value !== undefined) params.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  return params.toString();
}
