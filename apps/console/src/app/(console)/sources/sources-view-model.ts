import { compareNames, countForm, countWords, formatCount } from "@pdpp/display/plain-words";
import { isFailedRunStatus, isUnsuccessfulSyncTimelineStatus, isFinishedWellRunStatus, isFinishedWithGapsRunStatus } from "@pdpp/display/run-status";
import { needKind, sourceActionSurface } from "../lib/need-groups.ts";
import type { NeedKind } from "../lib/need-groups.ts";
import { sourceApiTotal, sourceRecordCount } from "../lib/source-record-count.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sources view model — pure projection of the live connector summaries into
 * the serializable shape the Recordroom "loading dock" presentation consumes.
 *
 * This module is the data-source seam for the redesigned Sources view. The
 * server page fetches ONE bounded `RefConnectorSummary[]` page through the
 * existing `liveDashboardDataSource.listConnectorSummaries` binding (a
 * shared `ConnectorSummaryPager` reaches further pages) and maps it here into
 * `SourceInstanceView`s. We bind directly to `RefConnectorSummary` (not the
 * lossy `ConnectorOverview` projection) because that envelope carries the
 * schedule, connection health, next action, and retained-bytes the passport
 * needs — exactly the documented Sources data contract.
 *
 * Keeping the mapping pure means:
 *   - the client presentation receives only serializable, non-secret data,
 *   - the health→status, schedule, and account derivations are unit-testable
 *     without rendering, and
 *   - the real fetch path stays untouched — this is presentation projection,
 *     not a new read.
 *
 * Voice rule honored throughout: protocol values (ids, timestamps, intervals)
 * stay verbatim; human copy is derived. Nothing here fabricates a value the
 * spine did not supply — absent fields render as honest "unknown"/null, never
 * a false zero or green.
 */

import type { ConnectorIconLike } from "@pdpp/brand-react";
import { archivedEntryLine, type FusedSourceStatus, type StreamManifestEntry } from "@pdpp/display";
import { personDate, type PersonZone } from "../history/day-cut.ts";
import { archivedSourceName, dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import {
  deriveSourceDisplayNameFallback,
  isSetupInProgressSource,
  isFallbackConnectionLabel,
  streamDisplayLabel,
} from "@pdpp/display";
import {
  type ConnectorManifestLike,
  canonicalConnectorKey,
  manualUploadSetupFromManifest,
} from "pdpp-reference-implementation/connection-setup-plan";
import { formatStreamCollectionFacts, indexCollectionReportByStream } from "../lib/collection-report.ts";
import { isConnectorNotInstalled } from "../lib/connector-implementation.ts";
import { connectionPresentationNames, sourceAccountLabels, sourceConnectionDisplayName } from "../lib/connection-display-name.ts";
import { isActiveConnectorRunSummaryStatus } from "../lib/connector-run-summary-status.ts";
import type { FormattedNextAction } from "../lib/next-action.ts";
import type {
  RefConnectorRunSummary,
  RefConnectorRuntimeStatus,
  RefConnectorSummary,
  RefCountState,
  RefRecordVersionStatsRow,
  RefSchedule,
} from "../lib/ref-client.ts";
import { scheduleEnabled, scheduleIntervalSeconds } from "../lib/schedule-evidence.ts";
import { formatSourceRowSchedule, isScheduled, lastSuccessfulSync, overdueScheduleSentence } from "../lib/schedule-words.ts";
import { isRecentNeed, needingSince } from "../components/views/home-recent.ts";
import {
  isArchivedSource,
  isRevokedConnector,
  isSetupFailedSource,
  isSetupInProgressConnector,
  projectSourceActionability,
  type SourceOwnerActionCue,
  type SourcePrimaryVerdictAction,
  type SourceStatusFlag,
} from "../lib/source-actionability.ts";
import { ENTER_THE_CODE, FINISH_THE_STEP, manualStartWithheld, manualStartWithheldWords, onlyUnmeasuredCompleteness, type SourceStatusWords, sourceStatusWords } from "../lib/source-status-words.ts";
import { RETRY_AFTER_FAILURE_LABEL } from "../lib/sync-cause.ts";
import { formatTotalRecordsLabel, isTotalRecordsAuthoritative } from "../lib/total-records-label.ts";
import { summarizeVersionChurn } from "../lib/version-churn-summary.ts";

/**
 * The status flag rendered against each instance in the list and the passport.
 * Derived from the server-owned `RenderedVerdict.pill` (plus co-required
 * annotations) via `deriveRenderedSourceStatus` in `source-actionability.ts`
 * — the single derivation every owner surface consumes. There is no
 * client-side fallback to raw connection-health `state`: a source with no
 * verdict reads honest "unknown", never a guess reconstructed from raw axes
 * (Wave 10a/10b, 2026-07-09 state-model convergence — see
 * `design-notes/studio-critique-20260709.md`).
 *
 *   ● healthy    — green dot       (verdict tone: green)
 *   ◐ degraded   — amber half-dot  (verdict tone: amber)
 *   ⊘ blocked    — red interdict   (verdict tone: red)
 *   ○ unknown    — muted ring      (no verdict, or verdict tone: grey)
 *   ⊘ revoked    — struck          (revoked lifecycle, overrides the verdict)
 */
/** One row in the passport's stream manifest table. */
export interface SourceStreamManifestRow {
  /**
   * Per-stream collection facts from the reference's Collection Report. Null
   * means this reference/connector has not supplied stream-level facts yet; the
   * UI must say that honestly instead of rendering blank columns.
   */
  collection: SourceStreamCollectionFacts | null;
  /** Cursor/checkpoint hint, or null when none is exposed at the index level. */
  cursor: string | null;
  /** Human display label from manifest display.label, or stream name if absent. */
  displayLabel: string;
  /** Deep-link into Explore for this connection + stream. */
  exploreHref: string;
  name: string;
  /** Server-retained record count for the stream, or null when unknown. */
  recordCount: number | null;
  /**
   * Whether the stream's records are lexically searchable. `null` when the
   * manifest does not declare it — we render "unknown" rather than guess
   * "sealed", which would imply a determination the data did not make.
   */
  searchable: boolean | null;
}

export interface SourceStreamCollectionFacts {
  countsLabel: string | null;
  countsTitle: string;
  coverageLabel: string;
  coverageTitle: string;
  dispositionLabel: string | null;
  dispositionTitle: string | null;
  pendingDetailGaps: number;
  pendingDetailGapsIsFloor: boolean;
  pendingDetailGapsLabel: string | null;
  skipLabel: string | null;
  tone: "danger" | "neutral" | "success" | "warning";
}

/** A row in the passport KV block — a typed key/value pair. */
export interface SourcePassportField {
  k: string;
  /** Render in the mono protocol voice (ids, timestamps, intervals). */
  mono?: boolean;
  /** Already-formatted, non-secret value. Null renders an em dash. */
  value: string | null;
}

/** The fully-projected, serializable view of one source instance. */
export interface SourceInstanceView {
  /** Human account/identity line for the list (display name vs. type). */
  accountLine: string;
  /**
   * Preserved records, no collection, never resuming. Derived from the
   * server's `source_visibility`. An archived source renders in its own
   * Sources group and must never read as healthy or current: the list row
   * shows no live status dot and offers no action implying collection could
   * resume.
   */
  archived: boolean;
  /** Stable connection selector for routing + revoke (connection_id). */
  connectionId: string | null;
  /** Acquisition mode sent by the reference, used to guard server-started syncs. */
  sourceKind: RefConnectorSummary["source_kind"];
  /** Connector type id (e.g. "gmail"), used for sync + add-source. */
  connectorId: string;
  /**
   * The reference reports no implementation to run this connector
   * (`connector_implementation.state: "not_installed"`), so it cannot sync
   * until the owner installs it. Marked on the list row; absent evidence is
   * `false`, never a guess.
   */
  connectorNotInstalled: boolean;
  /** The server refused a manual start or could not say (`manual_start` refused or `null`); the one fact that hides the menu's "Sync now". */
  manualStartWithheld: boolean;
  manualStartNote?: string | null;
  unmeasuredCompleteness?: boolean;
  /** The instance-scoped selector the sync action prefers. */
  connectorInstanceId: string | null;
  /** Deep link to the in-app connection detail page (the always-safe target). */
  detailHref: string;
  /** Owner-facing display name (passport + list title). */
  displayName: string;
  /**
   * The fused owner-facing status line (state · last updated · syncing now).
   * Never cheerier than its worst axis; see `lib/fused-source-status.ts`.
   */
  fusedStatus: FusedSourceStatus;
  /** Optional manifest-declared brand glyph; absent renders the Monogram fallback (see ConnectorIcon). */
  icon?: SourceManifestLike["icon"];
  /** Stable React key + route id. */
  id: string;
  /** True when this connection's data arrives by device push (sync is inert). */
  isLocalDevicePush: boolean;
  /** True when the latest run is active, so reprocessing should not start again. */
  isRunning: boolean;
  /** When the running sync started, so its row can say how long; null when not running or unknown. */
  runningStartedAt?: string | null;
  /** The newest sync was stopped by a person, on purpose. */
  stoppedByPerson?: boolean;
  /** Connector type label (mono kind line in the list). */
  kind: string;
  /** Quiet connector type tag for the list row; omitted when it repeats the name. */
  listKind: string | null;
  /** Existing-source import route for manual/upload connectors. */
  manualUploadHref: string | null;
  /** True when the visible label is a generated fallback rather than owner-authored. */
  needsOwnerLabel: boolean;
  /** Owner CTA derived from rendered_verdict.required_actions, or null. */
  nextAction: FormattedNextAction | null;
  /** Compact list-row cue for non-urgent owner-runnable advisory actions. */
  ownerActionCue: SourceOwnerActionCue | null;
  /** Passport KV rows; the title owns identity, so rows only add non-duplicative facts. */
  passportFields: SourcePassportField[];
  /**
   * First server-rendered verdict action, whether or not it is owner-runnable.
   * `nextAction` intentionally filters out maintainer/wait actions; the
   * passport foot still needs this fact so it does not fall back to generic
   * Sync/Reauthorize controls for a source the owner cannot repair.
   */
  primaryVerdictAction: SourcePrimaryVerdictAction | null;
  /** The sync where the person answers what it waits for (a security code, or another step); set only while it waits. */
  pendingStepHref?: string | null;
  revoked: boolean;
  /** The server classified this connection as a retired setup attempt. */
  setupFailed: boolean;
  /** A setup that is still waiting for the person to finish it: the list shows it as "Setup unfinished". */
  setupUnfinished: boolean;
  /** First run failed, no run ever completed, and no records are held. */
  neverCompletedRun?: boolean;
  /** What the person must do, for grouping the "Needs you" lines the way Home does. */
  needKind: NeedKind;
  /** The last run ended in failure, so "stopped" is known and not guessed. */
  lastRunFailed: boolean;
  lastRunStopped?: boolean;
  /** The service name, the row title. */
  rowTitle: string;
  /** The person's own label or account, drawn quietly under the title; null when it only repeats the service. */
  rowLabel: string | null;
  /** An archived entry's line under its name: what it saved and over which days. Null for every other source. */
  archiveLine: string | null;
  /**
   * The server's own honest sentence for WHY this setup failed — e.g. "This
   * setup attempt expired while waiting for you to finish signing in" for a
   * TTL-expired shell, vs. the generic "Setup never finished" for every other
   * cause. Server-derived (`archiveRenderedVerdict` in `ref-control.ts`) so
   * every consumer of `rendered_verdict.forward_statement` — this passport
   * pane, the `sources-report` CLI, anything else — renders the SAME
   * specific reason, never a console-local guess. `null` only when
   * `setupFailed` is false or the mirror predates `rendered_verdict`.
   */
  setupFailedForwardStatement: string | null;
  /** Canonical connection lifecycle emitted for acceptance DOM reconciliation. */
  sourceScope: "active" | "draft" | "paused" | "rejected" | "revoked" | "unknown";
  /** Status flag (dot + Endorse) derived from rendered verdict, with legacy fallback. */
  status: SourceStatusFlag;
  /** Status words shared with Home and the data source page. */
  statusWords: SourceStatusWords;
  /** The schedule label used by the compact list. */
  scheduleLabel: string;
  /** Wire-backed grouping and age facts; older fixtures may omit them. */
  listSync?: { at: string | null; scheduled: boolean; overdue: boolean; olderNeed: boolean };
  /** The record count as shown in the list's Records column. */
  recordsLabel: string;
  /** Stream manifest rows for the passport table. */
  streams: SourceStreamManifestRow[];
  /** Total retained records across all streams. */
  totalRecords: number;
  /**
   * Orthogonal state for `totalRecords` (`reconcile-active-summary-evidence`
   * design.md "Health boundary"): `"stale"` when the value is carried over
   * from a non-current record_snapshot — a non-authoritative hint, never a
   * proven exact count. `undefined` for a reference predating this field.
   */
  totalRecordsState?: "known" | "known_zero" | "unobserved" | "stale" | "unknown";
}

export interface DuplicateSourceReview {
  connectorId: string;
  firstUnnamedHref: string;
  kind: string;
  total: number;
  unnamed: number;
}

export interface DuplicateSourceGroup {
  connectorId: string;
  items: readonly SourceInstanceView[];
  kind: string;
  total: number;
}

export interface SourcesRuntimeAdvisory {
  headline: string;
  note: string;
}

type SourceManifestLike = ConnectorManifestLike & {
  connector_id: string;
  /** Optional manifest-declared brand glyph; absent renders the Monogram fallback (see ConnectorIcon). */
  icon?: {
    color?: string | null;
    kind?: string | null;
    svg?: string | null;
  } | null;
  streams?: readonly StreamManifestEntry[];
};

const DUPLICATE_SOURCE_GROUP_MIN_UNNAMED = 3;

const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_MINUTE = 60;

/** Humanize a schedule interval in seconds (e.g. 86400 → "1d"). */
function formatInterval(seconds: number): string {
  if (!(Number.isFinite(seconds) && seconds > 0)) {
    return "—";
  }
  if (seconds % SECONDS_PER_DAY === 0) {
    return `${seconds / SECONDS_PER_DAY}d`;
  }
  if (seconds % SECONDS_PER_HOUR === 0) {
    return `${seconds / SECONDS_PER_HOUR}h`;
  }
  if (seconds % SECONDS_PER_MINUTE === 0) {
    return `${seconds / SECONDS_PER_MINUTE}m`;
  }
  return `${seconds}s`;
}

// isTotalRecordsAuthoritative / formatTotalRecordsLabel moved to
// ../lib/total-records-label.ts (imported above) to break a real import
// cycle with ../lib/connection-evidence.ts.

/**
 * Connector detail-page header count. A failed/never-observed record
 * snapshot's carried-over `totalRecords` value is a non-authoritative hint,
 * never an authoritative count (reconcile-active-summary-evidence design.md
 * "Health boundary", Sol third-verdict P1.3) — the header must say so rather
 * than rendering it as a confident "N records". `totalRecordsState`
 * `undefined` (a reference predating this field) preserves the exact prior
 * always-numeric rendering.
 */
export function formatConnectorHeaderCount({
  pendingOnDevices,
  streamCount,
  totalRecords,
  totalRecordsState,
}: {
  pendingOnDevices: number;
  streamCount: number;
  totalRecords: number;
  totalRecordsState?: RefCountState;
}): string {
  const streamLabel = countWords(streamCount, { one: "stream", other: "streams" }, "en-US");
  const recordsLabel = formatTotalRecordsLabel(totalRecords, totalRecordsState, "records");
  const base = `${recordsLabel} · ${streamLabel}`;
  if (pendingOnDevices > 0) {
    return `${base} · +${formatCount(pendingOnDevices, "en-US")} pending on devices`;
  }
  return base;
}

/**
 * The record-count clause for the sources-list reactivate-confirmation copy.
 * A stale/unobserved count is a non-authoritative carried-over hint (Sol
 * P1.3) — this copy must not state a specific number it cannot currently
 * back, so it falls back to the same generic phrasing a genuine zero never
 * needed anyway. `totalRecordsState` `undefined` (a reference predating this
 * field) preserves the exact prior >0 numeric behavior.
 */
export function reactivateRecordCopy(totalRecords: number, totalRecordsState?: RefCountState, language = "en-US"): string {
  return isTotalRecordsAuthoritative(totalRecordsState) && totalRecords > 0
    ? countWords(totalRecords, { one: "saved record is", other: "saved records are" }, language)
    : "saved records are";
}

export function formatSourceRowRecords(totalRecords: number, state?: RefCountState, language = "en-US"): string {
  if (state === "stale") {
    return `${formatCount(totalRecords, language)} (not checked lately)`;
  }
  return isTotalRecordsAuthoritative(state) ? formatCount(totalRecords, language) : "—";
}

export { formatSourceRowSchedule };

export type SourceRowMenuItem =
  | { kind: "sync"; label: ReturnType<typeof sourceRowSyncLabel> }
  | { kind: "add_export"; href: string; label: "Add another export" }
  | { kind: "reprocess"; label: "Read the files again" }
  | { kind: "remove"; href: string; label: "Remove…" }
  | { kind: "delete"; href: string; label: "Delete this data source" }
  | { kind: "reactivate"; label: "Sync again" }
  | { kind: "open"; href: string; label: "Open this data source" };

export function sourceRowSyncLabel(instance: SourceInstanceView): "Sync now" | typeof RETRY_AFTER_FAILURE_LABEL {
  return instance.lastRunStopped || instance.lastRunFailed ? RETRY_AFTER_FAILURE_LABEL : "Sync now";
}

/** Only actions and destinations belong in the row menu; status words stay on the row. */
export function sourceRowMenuItems(instance: SourceInstanceView, interactive = true): SourceRowMenuItem[] {
  const action = instance.statusWords.action;
  const rowStartsSync = action?.kind === "sync_now" || action?.kind === "retry_first_sync" ||
    (action?.kind === "server_cta" && instance.primaryVerdictAction?.ownerRunnable &&
      (instance.primaryVerdictAction.kind === "refresh_now" || instance.primaryVerdictAction.kind === "retry_gap"));
  // Disregard the measurement advisory while keeping any step the owner still needs to take.
  const primaryAction = instance.primaryVerdictAction;
  const measurementAdvisory = instance.unmeasuredCompleteness && primaryAction?.kind === "code_fix" && primaryAction.audience === "maintainer";
  const serverActionBelongsElsewhere = instance.nextAction !== null || action?.label === ENTER_THE_CODE ||
    (primaryAction !== null && !measurementAdvisory);
  // The server starts only active and draft connections (it never asks the controller about a paused one), so a
  // paused row offers Resume, not Sync now.
  const canSyncFromServer = instance.sourceKind !== "manual" && instance.sourceKind !== "local_device" &&
    !instance.connectorNotInstalled && !instance.revoked && !instance.archived && !instance.setupFailed &&
    instance.sourceScope !== "paused" && instance.sourceScope !== "draft" && !instance.isRunning;
  const items: SourceRowMenuItem[] = [];

  if (canSyncFromServer && !rowStartsSync && !serverActionBelongsElsewhere && !instance.manualStartWithheld) {
    items.push({ kind: "sync", label: sourceRowSyncLabel(instance) });
  }
  if (instance.manualUploadHref) {
    items.push({ kind: "add_export", href: instance.manualUploadHref, label: "Add another export" });
    items.push({ kind: "reprocess", label: "Read the files again" });
  }
  if (interactive && instance.connectionId && !instance.revoked && !instance.setupFailed) {
    // The server disconnects only a source that finished setup; one still in setup can only be deleted.
    items.push(instance.sourceScope === "draft"
      ? { kind: "delete", href: `/data-sources/${encodeURIComponent(instance.connectionId)}#danger-zone`, label: "Delete this data source" }
      : { kind: "remove", href: `${instance.detailHref}#danger-zone`, label: "Remove…" });
  }
  if (interactive && instance.connectionId && instance.revoked && !instance.setupFailed && !instance.archived && instance.statusWords.action?.kind !== "set_up_again") {
    items.push({ kind: "reactivate", label: "Sync again" });
  }
  items.push({ kind: "open", href: instance.detailHref, label: "Open this data source" });
  return items;
}

/**
 * One-line schedule summary from the effective mode + interval. Honest about
 * "enabled but ineligible" (the scheduler will not run it) so the passport
 * never implies a paused-by-policy schedule is running.
 */
export function formatSchedule(schedule: RefSchedule | null): string {
  if (!schedule) {
    return "manual — no schedule";
  }
  const enabled = scheduleEnabled(schedule.enabled);
  if (schedule.effective_mode === "paused" || enabled === false) {
    return "paused";
  }
  const interval = scheduleIntervalSeconds(schedule.interval_seconds);
  if (enabled === null || interval === null) {
    return "schedule details unavailable";
  }
  if (schedule.ineligibility_reason) {
    return `every ${formatInterval(interval)} · paused by policy`;
  }
  if (schedule.effective_mode === "automatic") {
    return `every ${formatInterval(interval)} · automatic`;
  }
  return `every ${formatInterval(interval)} · manual`;
}

/**
 * A non-fabricating auth descriptor. The connector summary does not carry a
 * credential surface, so we describe the interaction the next action implies,
 * falling back to a neutral "session / stored credential" line. Never prints a
 * secret or invents a method name.
 */
function deriveAuthLine(
  primaryAction: SourcePrimaryVerdictAction | null,
  isLocalDevicePush: boolean,
  manualUploadHref: string | null
): string {
  if (isLocalDevicePush) {
    return "local device push";
  }
  if (manualUploadHref) {
    return "owner file import";
  }
  if (primaryAction?.ownerRunnable && primaryAction.kind === "reauth") {
    return "owner action required";
  }
  return "session / stored credential";
}

/** Format a run summary as a short "status · when" line. */
function formatLastRun(run: RefConnectorRunSummary | null): string | null {
  if (!run) {
    return null;
  }
  const status = isFinishedWellRunStatus(run.status) ? "succeeded"
    : isFinishedWithGapsRunStatus(run.status) ? "succeeded with gaps"
    : isFailedRunStatus(run.status) ? "failed"
    : run.status.replace(/_/g, " ");
  // `last_at` is the most recent event timestamp on the run summary.
  return `${status} · ${run.last_at}`;
}

const EXPLORE_BASE = "/explore";

/** Build the Explore deep-link for one connection + stream. */
export function exploreHrefFor(connectionId: string, streamName: string): string {
  const params = new URLSearchParams({ connection: connectionId, stream: streamName });
  return `${EXPLORE_BASE}?${params.toString()}`;
}

/**
 * The single "Continue/Open" target for one source row. A draft connection
 * has no `/sources/:id` detail page (there is no health/coverage/schedule
 * evidence to show yet) — its one durable, binding-agnostic status surface
 * is `/connect/status/:id` (`connect/status/[connectionId]/page.tsx`), which
 * already resolves `draft` connections for both static-secret and
 * browser-enrollment-shell setup. Every owner-facing "Continue setup" CTA
 * (list row click, next-action CTA, passport-foot action, and — via
 * `syncs-model.ts`'s shared projection — the Syncs pending-setup card) binds
 * to THIS href, so there is exactly one place a fresh connection resolves
 * to. See fix-pending-connection-discovery design.
 */
export function sourceDetailHrefFor(routeId: string, summary: RefConnectorSummary): string {
  if (isSetupInProgressConnector(summary)) {
    return `/connect/status/${encodeURIComponent(routeId)}`;
  }
  return `/data-sources/${encodeURIComponent(routeId)}`;
}

function manifestMatchesConnectorId(manifest: SourceManifestLike, connectorId: string): boolean {
  const canonical = canonicalConnectorKey(connectorId);
  return (
    manifest.connector_id === connectorId ||
    manifest.connector_key === connectorId ||
    canonicalConnectorKey(manifest.connector_id) === canonical ||
    (manifest.connector_key ? canonicalConnectorKey(manifest.connector_key) === canonical : false)
  );
}

export function manualUploadHrefForSource(
  summary: Pick<RefConnectorSummary, "connection_id" | "connector_id" | "connector_instance_id">,
  manifests: readonly SourceManifestLike[] | undefined
): string | null {
  // connection_id is non-optional in the current contract; connector_instance_id
  // is a real legacy-server fallback (see schedule-row.tsx's
  // recordsHrefForSummary for the same documented pattern).
  // biome-ignore lint/suspicious/noUnnecessaryConditions: see comment above.
  const connectionId = summary.connection_id ?? summary.connector_instance_id;
  if (!(connectionId && manifests)) {
    return null;
  }
  const manifest = manifests.find((candidate) => manifestMatchesConnectorId(candidate, summary.connector_id));
  const setup = manifest ? manualUploadSetupFromManifest(manifest) : null;
  if (!setup?.importDirEnvVar) {
    return null;
  }
  const connectorKey = canonicalConnectorKey(summary.connector_id);
  const params = new URLSearchParams({ connection_id: connectionId });
  return `/connect/manual-upload/${encodeURIComponent(connectorKey)}?${params.toString()}`;
}

function streamNamesForSource(
  summary: RefConnectorSummary,
  collectionFactsByStream: ReadonlyMap<string, unknown>,
  streamRecordsByStream: ReadonlyMap<string, unknown>
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | null | undefined) => {
    const name = candidate?.trim() ?? "";
    if (!name || seen.has(name)) {
      return;
    }
    seen.add(name);
    names.push(name);
  };

  for (const name of summary.streams) {
    add(name);
  }
  for (const name of collectionFactsByStream.keys()) {
    add(name);
  }
  for (const name of streamRecordsByStream.keys()) {
    add(name);
  }
  return names;
}

/**
 * The primary sources-LIST account line ("N records · N streams"), and the
 * exact surface Sol's fourth verdict found still rendering a failed/stale
 * `total_records` snapshot as an authoritative count — the header/reactivate
 * copy already used `total_records_state`, but this list line (the visible
 * account line for EVERY source) did not. Routed through the same
 * centralized `formatTotalRecordsLabel` primitive as every other renderer.
 */
function formatSourceListFacts(summary: RefConnectorSummary, language: string, streamCountOverride: number | null = null): string {
  const projected = sourceRecordCount(summary);
  const apiTotal = sourceApiTotal(summary);
  const recordsLabel = projected.count === null || !isTotalRecordsAuthoritative(projected.state)
    ? formatTotalRecordsLabel(apiTotal.total_records, apiTotal.total_records_state, countForm(apiTotal.total_records, { one: "record", other: "records" }))
    : countWords(projected.count, { one: "record", other: "records" }, language);
  const streamCountRaw = streamCountOverride ?? summary.stream_count ?? summary.streams.length;
  const streamCount = Number.isFinite(streamCountRaw) ? Math.max(0, Math.floor(streamCountRaw)) : 0;
  const facts = `${recordsLabel} · ${countWords(streamCount, { one: "stream", other: "streams" }, language)}`;
  // A schedule the runtime refuses to run (manifest policy: not
  // background-safe) stays `enabled` forever and never fires, so the row's
  // status — driven by run history alone — keeps rendering whatever the last
  // MANUAL run left behind. Chase and USAA read green on this list while
  // automatic refresh is structurally dead. The detail page has said "paused
  // by policy" all along; this is the list saying it too.
  if (summary.schedule?.ineligibility_reason) {
    return `${facts} · manual only`;
  }
  return facts;
}

function normalizeLabelForContainment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Words that identify no connector on their own. "Desktop" appearing in both a
 * connection name and a kind is a coincidence; "Codex" appearing in both is the
 * same connector named twice.
 */
const GENERIC_KIND_WORDS: ReadonlySet<string> = new Set(["app", "cli", "desktop", "inc", "web"]);

export function listKindForDisplayName(displayName: string, kind: string): string | null {
  const display = normalizeLabelForContainment(displayName);
  const kindLabel = normalizeLabelForContainment(kind);
  if (!kindLabel || display.includes(kindLabel)) {
    return null;
  }
  // Whole-label containment alone reads the owner's own name for a connection
  // as unrelated to the connector whenever the manifest spells the product more
  // fully than he does. `workstation Codex` does not contain `OpenAI Codex CLI`,
  // so /sources rendered "workstation Codex OpenAI Codex CLI" — the connector
  // named twice, once in his words and once in the registry's.
  //
  // Matching on any MEANINGFUL word fixes that without hiding a kind the name
  // genuinely omits: `workstation` shares no word with `Signal Desktop`, so that
  // connection still gets its kind and stays legible.
  const displayWords = new Set(display.split(" "));
  const kindWords = kindLabel.split(" ").filter((word) => word.length > 2 && !GENERIC_KIND_WORDS.has(word));
  if (kindWords.some((word) => displayWords.has(word))) {
    return null;
  }
  return kind;
}

/** A stop the person asked for is not a sync that failed. */
function isStoppedByPerson(run: RefConnectorSummary["last_run"]): boolean {
  const reason = run?.failure_reason ?? run?.terminal_reason;
  return run?.status === "cancelled" && (reason === "owner_cancelled" || reason === "owner_cancel_forced");
}

/**
 * Whether a data source is not fully up to date: its newest finished sync did not succeed, its status says records are
 * missing, or this version cannot sync it. Age alone never counts, and neither does a source that has only not synced
 * yet. Home and Data
 * sources both ask here (through `groupSourcesForList`), so their counts agree.
 */
export function isSourceBehind(instance: SourceInstanceView): boolean {
  if (instance.isRunning || instance.stoppedByPerson) return false;
  if (instance.lastRunFailed || instance.lastRunStopped) return true;
  const row = instance.statusWords.row;
  // Row 4: its connector cannot run here, so it is not syncing on any schedule, whatever its schedule says.
  return row === 4 || row === 25 || (Boolean(instance.listSync?.at) && row >= 14 && row <= 16);
}

function sourceScopeForSummary(summary: RefConnectorSummary, revoked: boolean): SourceInstanceView["sourceScope"] {
  if (revoked) {
    return "revoked";
  }
  if (summary.status === "draft" || isSetupInProgressConnector(summary)) {
    return "draft";
  }
  if (summary.status === "active" || summary.status === "paused" || summary.status === "rejected") {
    return summary.status;
  }
  return "unknown";
}

/**
 * Project one `RefConnectorSummary` into a `SourceInstanceView`. Pure; takes no
 * I/O. Per-stream retained record counts come from the owner-only
 * `stream_records` projection; collection facts stay separate because they
 * describe the latest run, not the durable records currently retained.
 */
export function toSourceInstanceView(
  summary: RefConnectorSummary,
  options: {
    connectorIcons?: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
    accountLabel?: string | null;
    singleton?: boolean;
    /** The one presentation line naming this source everywhere; absent only for a lone-row caller. */
    presentationName?: string;
    manifests?: readonly SourceManifestLike[];
    language?: string;
    now?: Date;
    offset?: number;
    /** Whether an update is ready for a connector; read by the page only when a stop needs one. Absent means not read. */
    updateReadyFor?: (connectorId: string) => boolean | undefined;
    /** Whether the person reading may update connectors for everyone; absent means no (see `SourceStatusOptions`). */
    viewerCanUpdateConnectors?: boolean;
    /** The viewer's named zone, for dates that may fall on either side of a daylight-saving change. */
    zone?: PersonZone;
  } = {}
): SourceInstanceView {
  const connectorId = summary.connector_id;
  const language = options.language ?? "en-US";
  const recordTotal = sourceRecordCount(summary);
  const recordsAmount = recordTotal.count ?? recordTotal.countHint ?? 0;
  const apiTotal = sourceApiTotal(summary);
  const connectionId = summary.connection_id;
  const connectorInstanceId = summary.connector_instance_id ?? null;
  const actionability = projectSourceActionability(summary);
  // connectionId (summary.connection_id) is non-optional in the current
  // contract; connectorInstanceId is a real legacy-server fallback (see
  // schedule-row.tsx's recordsHrefForSummary for the same documented pattern).
  // biome-ignore lint/suspicious/noUnnecessaryConditions: see comment above.
  const routeId = connectionId ?? connectorInstanceId ?? actionability.routeId;
  const revoked = isRevokedConnector(summary);
  const sourceScope = sourceScopeForSummary(summary, revoked);
  const archived = isArchivedSource(summary);
  const setupFailed = isSetupFailedSource(summary);
  const neverCompletedRun =
    !revoked && !archived && summary.status !== "paused" &&
    summary.last_run?.status === "failed" && !summary.last_successful_run && recordTotal.count === 0;
  // Modality is persisted server authority. A missing heartbeat must not
  // resurrect remote Sync controls for a local-device connection.
  const isLocalDevicePush = summary.source_kind === "local_device";
  const isRunning = summary.last_run !== null && isActiveConnectorRunSummaryStatus(summary.last_run.status);
  const manualUploadHref = manualUploadHrefForSource(summary, options.manifests);
  const connectorNotInstalled = isConnectorNotInstalled(summary);
  const collectionFactsByStream = new Map(
    [...indexCollectionReportByStream(summary.collection_report)].map(([stream, entry]) => [
      stream,
      formatStreamCollectionFacts(entry, {
        connectorNotInstalled,
        coverageAsOf: summary.coverage_as_of ?? null,
      }),
    ])
  );
  const streamRecordsByStream = new Map((summary.stream_records ?? []).map((entry) => [entry.stream, entry]));
  const sourceStreamNames = streamNamesForSource(summary, collectionFactsByStream, streamRecordsByStream);

  const manifest = options.manifests?.find((candidate) => manifestMatchesConnectorId(candidate, connectorId));
  // An archived entry has no account name and its saved name is its connector key: one rule names it.
  const service = archived
    ? archivedSourceName(manifest)
    : dataSourceServiceName(manifest ?? { display_name: summary.connector_display_name }, connectorId);
  const hasFallbackLabel = !archived && isFallbackConnectionLabel({
    connectorId,
    displayName: summary.display_name,
    name: service,
  });
  const kind = service;
  const accountLabel = options.accountLabel ?? sourceAccountLabels([summary]).get(summary.connection_id);
  // A removed entry is named by the one shared naming function, like every other place, so beside live
  // siblings ("Steam · Account 1") it reads "Steam (removed)", not plain "Steam".
  const displayName = archived
    ? options.presentationName ?? sourceConnectionDisplayName({
        ...summary,
        connector_display_name: service,
        archive: summary.archive ? { ...summary.archive, name_detail: null } : summary.archive,
      }, accountLabel)
    : options.presentationName ?? (options.singleton ? service : sourceConnectionDisplayName({ ...summary, connector_display_name: service }, accountLabel));

  const listKind = listKindForDisplayName(displayName, kind);
  let accountLine: string;
  if (hasFallbackLabel) {
    const fallbackName = deriveSourceDisplayNameFallback({
      connectorId,
      displayName: summary.display_name,
      name: service,
    });
    accountLine = `${fallbackName} · ${formatSourceListFacts(summary, language, summary.streams.length)}`;
  } else {
    accountLine = formatSourceListFacts(summary, language, summary.streams.length);
  }
  const { primaryVerdictAction } = actionability;
  const statusWordsNow = sourceStatusWords(summary, { serviceName: service, now: options.now ?? new Date(),language:options.language,offset:options.offset,updateReady: options.updateReadyFor?.(connectorId),viewerCanUpdateConnectors: options.viewerCanUpdateConnectors,streams: manifest?.streams as StreamManifestEntry[] | undefined });
  const nextAction = primaryVerdictAction?.ownerRunnable ? null : actionability.nextAction;
  const { ownerActionCue } = actionability;
  const status = actionability.renderedStatus;
  const { fusedStatus } = actionability;

  const listNeed = needKind({ actionSurface: sourceActionSurface(summary), source: summary, status: statusWordsNow });
  const lastSyncAt = lastSuccessfulSync(summary);
  const scheduled = summary.schedule?.effective_mode !== "paused" && !summary.schedule?.ineligibility_reason && isScheduled(summary.schedule);
  const listNow = options.now ?? new Date();
  const overdue = scheduled && overdueScheduleSentence(service, summary.schedule, listNow, lastSyncAt, { language, zone: options.zone ?? options.offset ?? 0 }) !== null;
  const olderNeed = statusWordsNow.needsYou && !isRecentNeed(needingSince(summary, listNeed), listNow.getTime());
  const streamsByName = new Map<string, StreamManifestEntry | undefined>();
  if (manifest?.streams) {
    for (const stream of manifest.streams) {
      streamsByName.set(stream.name, stream as StreamManifestEntry);
    }
  }

  const streams: SourceStreamManifestRow[] = sourceStreamNames.map((name) => {
    const facts = collectionFactsByStream.get(name) ?? null;
    const retained = streamRecordsByStream.get(name) ?? null;
    const streamDecl = streamsByName.get(name);
    return {
      collection: facts
        ? {
            countsLabel: facts.countsLabel,
            countsTitle: facts.countsTitle,
            coverageLabel: `${facts.coverage.dimension} · ${facts.coverage.value}`,
            coverageTitle: facts.coverage.title,
            dispositionLabel: facts.disposition ? `Next run: ${facts.disposition.label}` : null,
            dispositionTitle: facts.disposition?.title ?? null,
            pendingDetailGaps: facts.pendingDetailGaps,
            pendingDetailGapsIsFloor: facts.pendingDetailGapsIsFloor,
            pendingDetailGapsLabel: facts.pendingDetailGapsLabel,
            skipLabel: facts.skipLabel,
            tone: facts.tone,
          }
        : null,
      cursor: null,
      displayLabel: streamDisplayLabel(name, streamDecl),
      exploreHref: exploreHrefFor(routeId, name),
      name,
      recordCount: retained ? retained.record_count : null,
      searchable: null,
    };
  });

  const passportFields: SourcePassportField[] = [
    ...(listKind ? [{ k: "type", mono: false, value: kind } satisfies SourcePassportField] : []),
    { k: "config", mono: true, value: `${sourceStreamNames.length} ${countForm(sourceStreamNames.length, { one: "stream", other: "streams" })}` },
    { k: "auth", value: deriveAuthLine(primaryVerdictAction, isLocalDevicePush, manualUploadHref) },
    { k: "schedule", mono: true, value: formatSchedule(summary.schedule) },
    { k: "last run", mono: true, value: formatLastRun(summary.last_run) },
    {
      k: "records",
      mono: true,
      // Sol fourth-verdict P1.3: the passport independently rendered the
      // raw number, bypassing `total_records_state` entirely — the second
      // of the two concrete authoritative-zero-rendering sites the verdict
      // named on this surface (the list account line above is the first).
      value: isTotalRecordsAuthoritative(apiTotal.total_records_state)
        ? formatCount(apiTotal.total_records, language)
        : formatTotalRecordsLabel(apiTotal.total_records, apiTotal.total_records_state, "records"),
    },
    { k: "added", mono: true, value: summary.last_successful_run?.first_at ?? null },
  ];

  return {
    accountLine,
    connectionId,
    sourceKind: summary.source_kind,
    connectorId,
    connectorInstanceId,
    connectorNotInstalled,
    manualStartWithheld: manualStartWithheld(summary),
    manualStartNote: manualStartWithheldWords(summary, { now: listNow, language, zone: options.zone ?? options.offset }, service),
    unmeasuredCompleteness: onlyUnmeasuredCompleteness(summary),
    detailHref: sourceDetailHrefFor(routeId, summary),
    displayName,
    icon: options.connectorIcons?.[connectorId] ?? manifest?.icon ?? null,
    id: routeId,
    sourceScope,
    isLocalDevicePush,
    isRunning,
    kind,
    listKind,
    manualUploadHref,
    needsOwnerLabel: hasFallbackLabel,
    nextAction,
    ownerActionCue,
    archived,
    passportFields,
    primaryVerdictAction,
    pendingStepHref: [ENTER_THE_CODE, FINISH_THE_STEP].includes(statusWordsNow.action?.label ?? "") && actionability.primaryAction?.target?.kind === "sync"
      ? `/sync-history/${encodeURIComponent(actionability.primaryAction.target.run_id)}`
      : null,
    revoked,
    fusedStatus,
    setupFailed,
    // A first sync that ran (and found nothing, or could not be verified) is a result, not an unfinished setup.
    // A first sync that failed before anything was ever copied has not set the source up either: it is listed
    // under "Setup unfinished", not counted as an account that needs you.
    setupUnfinished: !setupFailed && ((isSetupInProgressSource(summary) && !summary.last_run) || neverCompletedRun),
    neverCompletedRun,
    needKind: listNeed,
    lastRunFailed: summary.last_run?.status === "failed",
    lastRunStopped: isUnsuccessfulSyncTimelineStatus(summary.last_run?.status),
    stoppedByPerson: isStoppedByPerson(summary.last_run),
    runningStartedAt: isRunning ? summary.last_run?.started_at ?? null : null,
    // An archived entry is listed by its whole name ("GitHub · scene-account"), with its line under it.
    rowTitle: displayName,
    rowLabel: null,
    archiveLine: archived
      ? archivedEntryLine(summary.archive, { language, now: (options.now ?? new Date()).getTime(), zone: options.zone ?? options.offset ?? 0 })
      : null,
    setupFailedForwardStatement: setupFailed ? (summary.rendered_verdict?.forward_statement ?? null) : null,
    status,
    statusWords: statusWordsNow,
    scheduleLabel: formatSourceRowSchedule(summary.schedule),
    listSync: { at: lastSyncAt, scheduled, overdue, olderNeed },
    recordsLabel: formatSourceRowRecords(recordsAmount, recordTotal.state, language),
    streams,
    totalRecords: recordsAmount,
    totalRecordsState: recordTotal.state,
  };
}

export function buildDuplicateSourceReview(instances: readonly SourceInstanceView[]): DuplicateSourceReview[] {
  const byConnector = new Map<string, SourceInstanceView[]>();
  for (const instance of instances) {
    if (instance.revoked) {
      continue;
    }
    const bucket = byConnector.get(instance.connectorId);
    if (bucket) {
      bucket.push(instance);
    } else {
      byConnector.set(instance.connectorId, [instance]);
    }
  }

  const reviews: DuplicateSourceReview[] = [];
  for (const [connectorId, items] of byConnector) {
    const unnamedItems = items.filter((item) => item.needsOwnerLabel);
    // One account still unnamed beside named ones can already be told apart; the notice is for look-alikes.
    if (items.length <= 1 || unnamedItems.length === 0 || (unnamedItems.length === 1 && items.length > 1)) {
      continue;
    }
    reviews.push({
      connectorId,
      firstUnnamedHref: unnamedItems[0]?.detailHref ?? items[0]?.detailHref ?? "/data-sources",
      kind: items[0]?.kind ?? connectorId,
      total: items.length,
      unnamed: unnamedItems.length,
    });
  }
  return reviews.sort((a, b) => b.unnamed - a.unnamed || a.kind.localeCompare(b.kind));
}

export function collapseDuplicateFallbackSources(instances: readonly SourceInstanceView[]): {
  duplicateGroups: readonly DuplicateSourceGroup[];
  visibleActiveInstances: readonly SourceInstanceView[];
} {
  const activeInstances = instances.filter((instance) => !instance.revoked);
  const byConnector = new Map<string, SourceInstanceView[]>();
  for (const instance of activeInstances) {
    if (!instance.needsOwnerLabel) {
      continue;
    }
    const bucket = byConnector.get(instance.connectorId);
    if (bucket) {
      bucket.push(instance);
    } else {
      byConnector.set(instance.connectorId, [instance]);
    }
  }

  const duplicateGroups: DuplicateSourceGroup[] = [];
  const groupedIds = new Set<string>();
  for (const [connectorId, items] of byConnector) {
    if (items.length < DUPLICATE_SOURCE_GROUP_MIN_UNNAMED) {
      continue;
    }
    for (const item of items) {
      groupedIds.add(item.id);
    }
    duplicateGroups.push({
      connectorId,
      items,
      kind: items[0]?.kind ?? connectorId,
      total: items.length,
    });
  }

  return {
    duplicateGroups: duplicateGroups.sort((a, b) => b.total - a.total || a.kind.localeCompare(b.kind)),
    visibleActiveInstances: activeInstances.filter((instance) => !groupedIds.has(instance.id)),
  };
}

/**
 * Map a list of summaries into the Sources view, preserving input order.
 *
 * Every summary maps to a row, including archived ones. The list previously
 * dropped pure recovered historical fragments here; that made their records
 * — 163,966 of them on the owner's instance — visible on no summary surface
 * at all, violating the standing principle that no data known to the system
 * may be invisible in the UI. They are now classified (`archived`) and
 * rendered in their own group rather than filtered away.
 */
export function toSourcesView(
  summaries: RefConnectorSummary[],
  options: {
    connectorIcons?: Readonly<Record<string, ConnectorIconLike | null | undefined>>;
    manifests?: readonly SourceManifestLike[];
    inventoryComplete?: boolean;
    language?: string;
    now?: Date;
    offset?: number;
    updateReadyFor?: (connectorId: string) => boolean | undefined;
    viewerCanUpdateConnectors?: boolean;
    /** The viewer's named zone, for dates that may fall on either side of a daylight-saving change. */
    zone?: PersonZone;
  } = {}
): SourceInstanceView[] {
  const now = options.now ?? new Date();
  const viewOptions = { ...options, now };
  const labels = sourceAccountLabels(summaries);
  // In this list a removed entry's line already says what it saved and over which days, so its name leaves out
  // the words that tell it apart where it stands alone.
  const names = connectionPresentationNames(summaries.map(summary => summary.archive?.name_detail
    ? { ...summary, archive: { ...summary.archive, name_detail: null } }
    : summary), date =>
    personDate(date, options.zone ?? options.offset ?? 0, options.language ?? "en-US", now.getTime()));
  return summaries.map(summary => {
    const name = names.get(summary.connection_id);
    const view = toSourceInstanceView(summary, {
      ...viewOptions, accountLabel: labels.get(summary.connection_id), presentationName: name?.line,
    });
    return name?.listLabel ? { ...view, rowTitle: name.title, rowLabel: name.listLabel } : view;
  });
}

export type SourceListSort = "name" | "last-synced";

/** Only live list rows enter the status groups or compete with the page's Add action. */
export function isActiveSourceListRow(instance: SourceInstanceView): boolean {
  return !instance.setupFailed && !instance.setupUnfinished && !instance.archived && !instance.revoked;
}

/** Put paused sources after the sync groups, even when stale active signals remain. */
export function groupSourcesForList(instances: readonly SourceInstanceView[], sort: SourceListSort) {
  const groups = { needs: [] as SourceInstanceView[], running: [] as SourceInstanceView[], manual: [] as SourceInstanceView[], scheduled: [] as SourceInstanceView[], device: [] as SourceInstanceView[], paused: [] as SourceInstanceView[], behind: [] as SourceInstanceView[] };
  for (const instance of instances) {
    const key = instance.statusWords.row === 10 ? "paused" : instance.statusWords.needsYou ? "needs" : isSourceBehind(instance) ? "behind" : instance.isRunning ? "running" :
      instance.isLocalDevicePush ? "device" : instance.listSync?.scheduled ? "scheduled" : "manual";
    groups[key].push(instance);
  }
  const name = (a: SourceInstanceView, b: SourceInstanceView) => compareNames(a.displayName, b.displayName);
  const at = (item: SourceInstanceView) => {
    const value = Date.parse(item.listSync?.at ?? "");
    return Number.isFinite(value) ? value : null;
  };
  const newest = (a: SourceInstanceView, b: SourceInstanceView) =>
    (at(b) ?? -Infinity) - (at(a) ?? -Infinity) || name(a, b);
  groups.needs.sort(name);
  groups.running.sort(name);
  const oldest = (a: SourceInstanceView, b: SourceInstanceView) =>
    (at(a) ?? -Infinity) - (at(b) ?? -Infinity) || name(a, b);
  groups.behind.sort(oldest);
  groups.manual.sort(oldest);
  // The group keeps the order the person chose, regardless of lateness.
  groups.scheduled.sort((a, b) => sort === "last-synced" ? newest(a, b) : name(a, b));
  groups.device.sort(name);
  groups.paused.sort(name);
  return groups;
}

export function orderSourcesForList(instances: readonly SourceInstanceView[]): SourceInstanceView[] {
  return [...instances].sort((a, b) => {
    const priority = (instance: SourceInstanceView) =>
      instance.statusWords.tone === "attention" ? 0 : instance.statusWords.row === 11 ? 1 : 2;
    return priority(a) - priority(b) || compareNames(a.displayName, b.displayName);
  });
}

export function filterSourcesForList(instances: readonly SourceInstanceView[], query: string): SourceInstanceView[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...instances];
  return instances.filter((instance) =>
    `${instance.displayName} ${instance.accountLine} ${instance.kind}`.toLocaleLowerCase().includes(needle)
  );
}

/**
 * Project the one global runtime status into the Sources page advisory. Runtime
 * faults are not per-source attention events: the rendered verdict caps every
 * connection channel at calm, and this single banner carries the global cause.
 */
export function buildSourcesRuntimeAdvisory(
  runtime: RefConnectorRuntimeStatus | null | undefined
): SourcesRuntimeAdvisory | null {
  if (!runtime || runtime.ok) {
    return null;
  }
  return {
    headline: runtime.label,
    note: runtime.message ?? "Saved records remain available. Syncing resumes when DataConnect is back.",
  };
}

/**
 * Quiet, serializable version-churn advisory for the Sources surface.
 *
 * The old records page surfaced version churn through `VersionChurnNotice`; the
 * Recordroom Sources redesign replaced that page and dropped the notice. This
 * is the same signal, folded back in honestly: it is metadata only (counts from
 * `/_ref/records/version-stats`, never record payloads) and it reuses the
 * already-tested `summarizeVersionChurn` derivation rather than re-deriving any
 * disposition logic.
 *
 * The Sources surface is informational, not the version-churn remediation
 * console — so this advisory is intentionally lossy: it carries only the
 * headline verdict and the highest-signal line, plus the honest `needsReview`
 * flag, and links the owner to the per-source detail where the full drilldown
 * (dry-run commands, dispositions) lives. The full table is NOT re-rendered here.
 */
export interface SourcesChurnAdvisory {
  /** Honest collapsed verdict from `summarizeVersionChurn` (review-needed vs. classified). */
  headline: string;
  /** "Highest signal: ynab / budgets retains 273.75 versions per current record." */
  highestSignal: string;
  /**
   * True only when at least one churning stream is genuinely unclassified and
   * needs operator review. The view keeps the advisory protocol-toned (quiet,
   * never alarm) regardless; this flag only refines the eyebrow copy.
   */
  needsReview: boolean;
}

/**
 * Project the raw version-stats rows into the quiet Sources advisory, or null
 * when there is nothing to surface.
 *
 * Mirrors the prior page's filter exactly: only non-`normal` risk rows are
 * advisory-worthy (every non-normal row already crossed the route's risk
 * threshold). The disposition-honest headline then comes straight from
 * `summarizeVersionChurn` — this function adds the Sources-specific filter and
 * the null-when-empty contract, and re-derives no disposition itself.
 */
export function buildSourcesChurnAdvisory(rows: readonly RefRecordVersionStatsRow[]): SourcesChurnAdvisory | null {
  const advisoryRows = rows.filter((row) => row.risk_level !== "normal");
  const summary = summarizeVersionChurn(advisoryRows);
  if (!summary) {
    return null;
  }
  return {
    headline: summary.headline,
    highestSignal: summary.highestSignal,
    needsReview: summary.needsReview,
  };
}
