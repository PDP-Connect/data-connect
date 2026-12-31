// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countForm, countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { TechnicalDisclosure } from "../../components/page-kinds.tsx";
import { UNKNOWN_GAP_SENTENCE } from "../../lib/gap-reason-sentence.ts";
import { TRY_AGAIN_AT_NEXT_CHECK } from "../../lib/sync-cause.ts";
import { IcTimestamp } from "@pdpp/brand-react";
import { CopyButton } from "@pdpp/operator-ui/components/copy-button";
import { DataList, Section, StatusBadge } from "@pdpp/operator-ui/components/primitives";
import { CONNECTION_HEALTH_VOCABULARY, type StatusVocabulary } from "@pdpp/operator-ui/components/status-vocabularies";
import { formatRelative } from "@pdpp/display";
import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import type { PersonDateSettings } from "../../history/person-date-context.tsx";
import Link from "next/link";
import {
  pdppLocalCollectorDoctorCommand,
  pdppLocalCollectorRetryDeadLettersCommand,
  substituteCommandTemplate,
} from "@/lib/pdpp-cli-command.ts";
import {
  coverageIsReportedCollected,
  formatCollectionRateReadout,
  formatDominantCondition,
  formatForwardDisposition,
  formatProjectionFreshness,
  formatSourceHeartbeat,
  formatSourceOutboxState,
  formatSupportingCondition,
  summarizeAxisChips,
  summarizeOutboxStallRemediation,
  summarizeSchedule,
} from "../../lib/connection-evidence.ts";
import { dispositionForInstallState } from "../../lib/connector-implementation.ts";
import { UnknownValueCode } from "../../activity/enum-value.tsx";
import { enumReading } from "../../lib/enum-labels.ts";
import type {
  DeviceSourceInstance,
  RefActionRemediation,
  RefConnectionHealthSnapshot,
  RefCoverageAsOf,
  RefLocalDeviceProgress,
  RefRenderedVerdict,
  RefSchedule,
  RefSuppressedSignal,
} from "../../lib/ref-client.ts";
import {
  deriveRenderedSourceStatus,
  hasPrimaryOwnerLocalDeviceRemediation,
  primaryOwnerActionRemediation,
  primaryRequiredAction,
} from "../../lib/source-actionability.ts";
import {
  buildRecoveryPanelViewModel,
  hasRecoverableWork,
  RECOVERY_STALL_CADENCE_MS,
  type RecoveryPanelViewModel,
} from "../../lib/source-recovery-state.ts";

/**
 * Server-rendered diagnostics block for the connector detail page.
 *
 * The honest-by-default rules the row applies for 6.5 (no false zeroes,
 * no false greens, unknown reasons explicit) also apply here. Anything
 * we don't have evidence for renders as "—" / "Unknown" with a tooltip
 * — never as a polished zero.
 */
export interface ConnectionDiagnosticsProps {
  language?: string;
  connectionHealth: RefConnectionHealthSnapshot | null;
  /**
   * Owner-facing connection identity for this route. Local collector recovery
   * commands do NOT use this directly; they resolve the device-binding
   * source_instance_id from `sourceInstances` and fail closed when ambiguous.
   */
  connectionId: string | null;
  /** Connector type id (e.g. "chase"), used to resolve `<connector-id>` in the
   *  remediation command template. */
  connectorId: string | null;
  /**
   * The reference reports no implementation to run this connector. The
   * forward disposition then reads as blocked on the install instead of the
   * coverage-derived value, matching the per-stream lines.
   */
  connectorNotInstalled?: boolean;
  /** The run the local coverage describes; the coverage chip reads "as of" its commit time. */
  coverageAsOf?: RefCoverageAsOf | null;
  /**
   * Connection-summary local-device progress, including the count-backed
   * `outbox_counts` rollup. Used to show the scale of stuck work in the
   * stalled-outbox remediation. `null` for scheduler-managed connections.
   */
  localDeviceProgress: RefLocalDeviceProgress | null;
  /**
   * The server-side observation instant (ISO-8601), captured when the page was
   * rendered. It arms the recovery stall watchdog: eligible/queued work with no
   * attempt beyond {@link RECOVERY_STALL_CADENCE_MS} reads as a system condition
   * rather than indefinite "catching up". `null` disables the watchdog (the
   * panel then renders the time-free recovery step).
   */
  now: string | null;
  /** Public reference origin, used to resolve `<provider-url>` in the
   *  remediation command template. `null` when unavailable → the command fails
   *  closed to a non-copyable "unavailable" state rather than a broken command. */
  providerOrigin: string | null;
  /** Server-owned owner-surface verdict. Current references send it; older references omit it. */
  renderedVerdict: RefRenderedVerdict | null;
  schedule: RefSchedule | null;
  /** Optional load-error message for the schedule fetch. */
  scheduleError: string | null;
  /** Per-connector source instances exposed by `/_ref/device-exporters/source-instances`. */
  sourceInstances: readonly DeviceSourceInstance[];
  /** Optional per-source-instance load failure, surfaced honestly. */
  sourceInstancesError: string | null;
  /** Recovery summaries can live beside the status sentence while diagnostics stay folded. */
  showRecoverySummary?: boolean;
  /** The language and zone the page is written in: recovery times are said in them. */
  person: PersonDateSettings;
}

export function ConnectionDiagnostics({
  connectionHealth,
  connectionId,
  connectorId,
  connectorNotInstalled = false,
  coverageAsOf = null,
  localDeviceProgress,
  language = "en-US",
  now,
  providerOrigin,
  renderedVerdict,
  schedule,
  scheduleError,
  sourceInstances,
  sourceInstancesError,
  showRecoverySummary = true,
  person,
}: ConnectionDiagnosticsProps) {
  const hasDeviceLocalRemediation = hasPrimaryOwnerLocalDeviceRemediation(renderedVerdict);
  return (
    <div className="rr-g-group-gap">
    <Section
      description="Technical detail for troubleshooting."
      title="Diagnostics"
    >
      {renderedVerdict ? <RenderedVerdictSummary verdict={renderedVerdict} /> : null}
      {showRecoverySummary ? (
        <ConnectionRecoverySummary
          connectionHealth={connectionHealth}
          localDeviceProgress={localDeviceProgress}
          language={language}
          now={now}
          person={person}
          renderedVerdict={renderedVerdict}
          sourceInstances={sourceInstances}
        />
      ) : null}
      <details
        className={`group border-border/70 border-b ${renderedVerdict && !showRecoverySummary ? "" : "border-t"}`}
        data-testid="diagnostics-details"
        open={hasDeviceLocalRemediation || undefined}
      >
        <summary className="pdpp-body flex cursor-pointer items-center justify-between px-3 py-3 hover:bg-muted/40">
          <span className="font-medium">More detail</span>
          <span className="pdpp-caption text-muted-foreground group-open:hidden">Expand</span>
          <span className="pdpp-caption hidden text-muted-foreground group-open:inline">Collapse</span>
        </summary>

        <div className="flex flex-col gap-5 px-3 py-4">
          <DiagnosticsBlock title="Current state">
            <ProjectedStateDiagnostics
              connectionHealth={connectionHealth}
              connectionId={connectionId}
              connectorId={connectorId}
              connectorNotInstalled={connectorNotInstalled}
              coverageAsOf={coverageAsOf}
              localDeviceProgress={localDeviceProgress}
              language={language}
              providerOrigin={providerOrigin}
              renderedVerdict={renderedVerdict}
              sourceInstances={sourceInstances}
            />
          </DiagnosticsBlock>

          <SuppressedEvidenceDiagnostics renderedVerdict={renderedVerdict} />

          <DiagnosticsBlock title="Collection rate">
            <CollectionRateDiagnostics connectionHealth={connectionHealth} />
          </DiagnosticsBlock>

          <DiagnosticsBlock title="Schedule">
            <ScheduleDiagnostics schedule={schedule} scheduleError={scheduleError} />
          </DiagnosticsBlock>

          <DiagnosticsBlock title="Devices">
            <SourceInstancesDiagnostics language={language} sourceInstances={sourceInstances} sourceInstancesError={sourceInstancesError} />
          </DiagnosticsBlock>
        </div>
      </details>
    </Section>
    </div>
  );
}

type ConnectionRecoverySummaryProps = Pick<
  ConnectionDiagnosticsProps,
  "connectionHealth" | "language" | "localDeviceProgress" | "now" | "person" | "renderedVerdict" | "sourceInstances"
>;

export function ConnectionRecoverySummary(props: ConnectionRecoverySummaryProps) {
  const { connectionHealth, language = "en-US", localDeviceProgress, now, person, renderedVerdict, sourceInstances } = props;
  const hasDeviceLocalRemediation = hasPrimaryOwnerLocalDeviceRemediation(renderedVerdict);
  const backgroundDrain = summarizeBackgroundLocalDeviceDrain({
    hasDeviceLocalRemediation,
    localDeviceProgress,
    sourceInstances,
  });
  // Progressive disclosure for detail-gap recovery: when durable recoverable
  // work exists, show the typed recovery step, progress floor counts, next
  // eligible attempt, and the blocker behind the source row (design D11). Pure
  // view-model; no credentials, payloads, provider URLs, or selectors.
  //
  // The server-supplied `now` arms the stall watchdog (design D8): eligible
  // recovery work whose latest attempt floor is older than the cadence window,
  // with no active run, reads as a system condition instead of endless "catching
  // up". A future floor is a live cooldown, never a stall, so a healthy queue is
  // unaffected.
  const recoveryPanel =
    connectionHealth && hasRecoverableWork(connectionHealth.detail_gap_backlog)
      ? buildRecoveryPanelViewModel(renderedVerdict, connectionHealth, {
          cadenceWindowMs: RECOVERY_STALL_CADENCE_MS,
          now,
        })
      : null;
  return (
    <>
      {recoveryPanel ? <RecoveryPanel model={recoveryPanel} person={person} /> : null}
      {backgroundDrain ? <BackgroundLocalDeviceDrainPanel language={language} person={person} summary={backgroundDrain} /> : null}
    </>
  );
}

export function ConnectionDeviceRecoverySteps({ connectionHealth, localDeviceProgress, renderedVerdict, sourceInstances, connectionId, connectorId, language, providerOrigin }: Pick<ConnectionDiagnosticsProps, "connectionHealth" | "language" | "localDeviceProgress" | "renderedVerdict" | "sourceInstances" | "connectionId" | "connectorId" | "providerOrigin">) {
  const verdictRemediation = primaryOwnerActionRemediation(renderedVerdict);
  const remediation = summarizeOutboxStallRemediation(connectionHealth, localDeviceProgress) ?? (verdictRemediation?.commands.length ? { label: verdictRemediation.label, reason: null, scale: null } : null);
  if (!remediation) return null;
  return <OutboxStallRemediationPanel
    connectionId={connectionId}
    connectorId={connectorId}
    hostLabels={boundHostLabels(sourceInstancesForRecovery(sourceInstances, connectionId))}
    plain
    language={language}
    providerOrigin={providerOrigin}
    remediation={remediation}
    sourceInstanceId={recoverySourceInstanceId(sourceInstances, connectionId)}
    verdictRemediation={primaryOwnerActionRemediation(renderedVerdict)}
  />;
}

function recoveryTimeLabel(value: string | null, person: PersonDateSettings): string | null {
  if (!value) return null;
  const words = formatRelative(value, Date.now(), person);
  return words === TIME_NOT_AVAILABLE ? null : words;
}

interface BackgroundLocalDeviceDrain {
  heartbeatAt: string | null;
  hostLabels: readonly string[];
  ingestAt: string | null;
  pending: number;
  total: number | null;
}

function summarizeBackgroundLocalDeviceDrain({
  hasDeviceLocalRemediation,
  localDeviceProgress,
  sourceInstances,
}: {
  hasDeviceLocalRemediation: boolean;
  localDeviceProgress: RefLocalDeviceProgress | null;
  sourceInstances: readonly DeviceSourceInstance[];
}): BackgroundLocalDeviceDrain | null {
  if (hasDeviceLocalRemediation || !localDeviceProgress) {
    return null;
  }
  const counts = localDeviceProgress.outbox_counts ?? null;
  const pending = localDeviceProgress.records_pending ?? counts?.pending ?? 0;
  if (pending <= 0) {
    return null;
  }
  // Failed uploads and stale leases are recovery states, not passive background
  // upload. Let the cause-specific remediation panel own those states.
  if ((counts?.dead_letter ?? 0) > 0 || (counts?.stale_leases ?? 0) > 0) {
    return null;
  }
  return {
    heartbeatAt: localDeviceProgress.last_heartbeat_at,
    hostLabels: boundHostLabels(sourceInstances),
    ingestAt: localDeviceProgress.last_ingest_at,
    pending,
    total: counts?.total ?? null,
  };
}

function computerHoldingData(labels: readonly string[], language: string): string {
  if (labels.length === 0) return "the computer that holds this data";
  const computer = countForm(Math.max(1, labels.length), { one: "computer that holds", other: "computers that hold" });
  return `the ${computer} this data (${joinList(labels, language)})`;
}

/**
 * What to say while a long history is still arriving, or null. The collector
 * stops each run at a limit and keeps an open `policy_budget` gap until a run
 * reaches the end. One that reports itself blocked on that gap may be an older
 * collector that does not continue, so it gets no promise of a next part.
 */
export function unfinishedHistorySentence(sourceInstances: readonly DeviceSourceInstance[], language: string): string | null {
  const unfinished = sourceInstances.filter(
    ({ local_collector_gaps: gaps }) => gaps && gaps.pending_count > 0 && gaps.reasons.includes("policy_budget")
  );
  if (unfinished.length === 0) return null;
  const collector = `DataConnect on ${computerHoldingData(boundHostLabels(unfinished), language)}`;
  return unfinished.some((instance) => instance.last_heartbeat_status === "blocked")
    ? `${collector} stopped before the end of a long history.`
    : `${collector} sends a long history in parts. Each run sends the next part.`;
}

/**
 * The same for a source DataConnect syncs itself, or null when no older history is on its way. `automatic`: the
 * schedule is on, so DataConnect starts the next part itself (the scheduler reads the same `history_import`).
 * `canStart`: the page offers "Sync now". `stopped` covers a saved position that did not move and one that moved while
 * nothing new was saved, so its words claim neither.
 */
export function historyImportSentence(
  history: { readonly state: "continuing" | "stopped"; readonly continuing_after_sync_now?: true } | null | undefined,
  automatic: boolean,
  canStart: boolean
): string | null {
  if (!history) return null;
  if (history.state === "stopped") {
    const next = automatic ? ` ${TRY_AGAIN_AT_NEXT_CHECK}` : canStart ? " To try again, choose Sync now." : "";
    return `There may be more history to copy, but the last syncs made too little progress.${next} The records copied so far are kept.`;
  }
  return automatic || history.continuing_after_sync_now
    ? "DataConnect is still importing your older history. It copies one part at a time and starts the next part on its own."
    : "Your older history comes in parts. Each sync copies the next part.";
}

function BackgroundLocalDeviceDrainPanel({ language, person, summary }: { language: string; person: PersonDateSettings; summary: BackgroundLocalDeviceDrain }) {
  const hostPhrase = computerHoldingData(summary.hostLabels, language);
  return (
    <div className="mb-3 flex flex-col gap-1.5 border-y border-border py-2" data-testid="diagnostics-background-drain">
      <p className="pdpp-caption font-medium text-foreground">Saved uploads waiting to send</p>
      <p className="pdpp-caption text-muted-foreground">
        DataConnect on {hostPhrase} has uploads waiting to send.
      </p>
      <p className="pdpp-caption text-muted-foreground tabular-nums" data-testid="diagnostics-background-drain-scale">
        Waiting to send: {formatCount(summary.pending, language)}
        {summary.total && summary.total > summary.pending ? ` of ${formatCount(summary.total, language)} total uploads` : ""}
      </p>
      <p
        className="pdpp-caption text-muted-foreground tabular-nums"
        data-testid="diagnostics-background-drain-progress"
      >
        {summary.ingestAt ? `Last upload ${recoveryTimeLabel(summary.ingestAt, person) ?? "time unavailable"}` : "No upload yet"}
        {summary.heartbeatAt ? ` · DataConnect there last checked in ${recoveryTimeLabel(summary.heartbeatAt, person) ?? "time unavailable"}` : null}
      </p>
    </div>
  );
}

/**
 * Source-detail recovery panel. Renders the typed recovery step, one product
 * sentence, progress floor counts, the retry-eligibility time, the blocker (why
 * work is not running now), and recent non-secret evidence. A stalled or
 * system-issue step reads as a system condition, never as an automatic retry promise.
 */
function RecoveryPanel({ model, person }: { model: RecoveryPanelViewModel; person: PersonDateSettings }) {
  return (
    <div className="mb-3 flex flex-col gap-1.5 border-y border-border py-2" data-recovery-step={model.step} data-testid="diagnostics-recovery-panel">
      <p className="pdpp-caption font-medium text-foreground" data-testid="diagnostics-recovery-sentence">
        {model.primarySentence}
      </p>
      {model.evidence.length > 0 ? (
        <p className="pdpp-caption text-muted-foreground tabular-nums" data-testid="diagnostics-recovery-progress">
          {model.evidence.join(" · ")}
        </p>
      ) : null}
      {model.nextEligibleAt ? (
        <p className="pdpp-caption text-muted-foreground tabular-nums" data-testid="diagnostics-recovery-next-attempt">
          {recoveryTimeLabel(model.nextEligibleAt, person) ? (
            <>
              Retry allowed {recoveryTimeLabel(model.nextEligibleAt, person)} · <IcTimestamp mode="absolute" value={model.nextEligibleAt} />
            </>
          ) : (
            "Retry timing is not known"
          )}
        </p>
      ) : null}
    </div>
  );
}

/** Owner-facing labels for the suppressed-signal kind enum. */
const SUPPRESSED_SIGNAL_KIND_LABELS: Readonly<Record<RefSuppressedSignal["kind"], string>> = Object.freeze({
  cooldown: "Waiting to retry",
  drain: "Uploading in the background",
  runtime_fault: "A system error",
  syncing: "Currently syncing",
});

function SuppressedEvidenceDiagnostics({ renderedVerdict }: { renderedVerdict: RefRenderedVerdict | null }) {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: the receiver here is a genuinely optional/nullable type per its declared interface; tsc rejects removing this guard.
  const suppressed = renderedVerdict?.detail.suppressed ?? [];
  if (suppressed.length === 0) {
    return null;
  }
  return (
    <DiagnosticsBlock title="Other things noticed, not shown above">
      <ul
        className="pdpp-caption flex flex-col gap-1 text-muted-foreground"
        data-testid="diagnostics-suppressed-evidence"
      >
        {suppressed.map((signal) => (
          <li
            data-detail-field={signal.detail_field}
            data-suppressed-kind={signal.kind}
            key={`${signal.kind}:${signal.detail_field}`}
          >
            <span className="text-foreground">{SUPPRESSED_SIGNAL_KIND_LABELS[signal.kind] ?? "Noted"}</span>
          </li>
        ))}
      </ul>
    </DiagnosticsBlock>
  );
}

type RenderedSourceStatus = ReturnType<typeof deriveRenderedSourceStatus>;

const SOURCE_STATUS_BADGE_TONES = {
  destructive: "danger",
  muted: "neutral",
  success: "success",
  warning: "warning",
} satisfies Record<RenderedSourceStatus["tone"], StatusVocabulary[string]["tone"]>;

/**
 * Badge vocabulary for a rendered status.
 *
 * The badge shows the server’s wording for the verdict.
 * `deriveRenderedSourceStatus` appends the freshness note to `status.label` for
 * the Sources list row, where that row is the only surface carrying the fact.
 * This page already states freshness in the annotations list, so repeating it
 * inside the badge says the same thing twice.
 */
function sourceBadgeVocabulary(status: RenderedSourceStatus, pill: RefRenderedVerdict["pill"]): StatusVocabulary {
  return {
    [status.kind]: {
      label: pill.label,
      tone: SOURCE_STATUS_BADGE_TONES[status.tone],
    },
  };
}

function RenderedVerdictSummary({ verdict }: { verdict: RefRenderedVerdict }) {
  const primaryAction = primaryRequiredAction(verdict);
  return (
    <div className="mb-3 flex flex-col gap-2 border-border/70 border-y px-3 py-3" data-testid="rendered-verdict">
      <p className="pdpp-caption text-muted-foreground" data-testid="rendered-verdict-forward">
        {verdict.forward_statement}
      </p>
      <p className="pdpp-caption text-muted-foreground" data-testid="rendered-verdict-progress">
        {verdict.progress.headline}
      </p>
      {verdict.annotations.length > 0 ? (
        <ul className="flex flex-col gap-1" data-testid="rendered-verdict-annotations">
          {verdict.annotations.map((annotation) => (
            <li className="pdpp-caption text-muted-foreground" key={`${annotation.kind}:${annotation.text}`}>
              <span className="text-foreground">{annotation.kind.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase())}:</span> {annotation.text}
            </li>
          ))}
        </ul>
      ) : null}
      {primaryAction ? (
        <p
          className="pdpp-caption text-muted-foreground"
          data-action-audience={primaryAction.audience}
          data-action-kind={primaryAction.kind}
          data-testid="rendered-verdict-primary-action"
        >
          Primary action: <span className="text-foreground">{primaryAction.cta}</span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * The bound device/host label(s) for a connection, derived from its source
 * instances. The stalled-outbox remediation tells the owner to "run this on
 * the host that holds the data" — but an owner who did not personally set up
 * the collector cannot act on that without knowing *which* host. We surface the
 * owner-meaningful label (display name, else the local binding) so the command
 * has a named target. Falls back to `[]` when no source instance carries a
 * usable label, so the panel degrades to the generic "the host that holds the
 * data" wording rather than printing an opaque device id.
 */
function boundHostLabels(sourceInstances: readonly DeviceSourceInstance[]): string[] {
  const labels: string[] = [];
  for (const source of sourceInstances) {
    const label = source.device_display_name ?? source.local_binding_name;
    if (typeof label === "string" && label.length > 0 && !labels.includes(label)) {
      labels.push(label);
    }
  }
  return labels;
}

function sourceInstancesForRecovery(
  sourceInstances: readonly DeviceSourceInstance[],
  connectionId: string | null
): readonly DeviceSourceInstance[] {
  if (!connectionId) {
    return sourceInstances;
  }
  const matching = sourceInstances.filter((source) => source.connector_instance_id === connectionId);
  return matching.length > 0 ? matching : sourceInstances;
}

function recoverySourceInstanceId(
  sourceInstances: readonly DeviceSourceInstance[],
  connectionId: string | null
): string | null {
  const candidates = sourceInstancesForRecovery(sourceInstances, connectionId)
    .map((source) => source.source_instance_id?.trim())
    .filter((sourceInstanceId): sourceInstanceId is string => Boolean(sourceInstanceId));
  const unique = [...new Set(candidates)];
  return unique.length === 1 ? (unique[0] ?? null) : null;
}

function ProjectedStateDiagnostics({
  connectionHealth,
  connectionId,
  connectorId,
  connectorNotInstalled,
  coverageAsOf,
  language,
  localDeviceProgress,
  providerOrigin,
  renderedVerdict,
  sourceInstances,
}: {
  connectionHealth: RefConnectionHealthSnapshot | null;
  connectionId: string | null;
  connectorId: string | null;
  connectorNotInstalled: boolean;
  coverageAsOf: RefCoverageAsOf | null;
  language: string;
  localDeviceProgress: RefLocalDeviceProgress | null;
  providerOrigin: string | null;
  renderedVerdict: RefRenderedVerdict | null;
  sourceInstances: readonly DeviceSourceInstance[];
}) {
  if (!connectionHealth) {
    return (
      <p
        className="pdpp-caption text-muted-foreground"
        data-testid="diagnostics-projection-missing"
        title="The reference did not return a connection_health snapshot for this connector."
      >
        Projection unavailable.
      </p>
    );
  }

  const projection = formatProjectionFreshness(connectionHealth);
  // Mirror the records-row gate: the outbox axis only renders for
  // local/device-backed connections (or when it carries a concrete verdict).
  // The diagnostics block already receives the connection's local-device
  // progress, so reuse it as the local-backing signal.
  const coverageReportedCollected = coverageIsReportedCollected(connectionHealth);
  const axisChips = summarizeAxisChips(connectionHealth.axes, {
    coverageAsOf,
    coverageReportedCollected,
    isLocalDeviceBacked: Boolean(localDeviceProgress),
  });
  const outboxRemediation = summarizeOutboxStallRemediation(connectionHealth, localDeviceProgress);
  // Prefer the server-owned, CAUSE-SPECIFIC remediation from the rendered verdict
  // (state_read_failed → run only; dead_letter_backlog → preview/apply/run;
  // stale_pending → run). This replaces the console's hard-coded queue-recovery
  // ritual that showed retry commands even when there were no failed uploads
  // (the owner-reported "matched: 0, nothing to do" dead end). Older references
  // that don't send `remediation` fall back to the legacy steps below.
  const verdictRemediation = primaryOwnerActionRemediation(renderedVerdict);
  const forwardDisposition = dispositionForInstallState(
    formatForwardDisposition(connectionHealth.forward_disposition, { coverageReportedCollected }),
    connectorNotInstalled
  );
  const dominantCondition = formatDominantCondition(connectionHealth);
  const conditionById = new Map((connectionHealth.conditions ?? []).map((condition) => [condition.id, condition]));
  const visibleConditions = (connectionHealth.supporting_condition_ids ?? [])
    .map((id) => conditionById.get(id))
    .filter((condition): condition is NonNullable<typeof condition> => Boolean(condition))
    // A reference that predates the `not_applicable` status still lists these in
    // `supporting_condition_ids`; drop them here too so an older backend does not
    // reintroduce the permanent "Unknown" rows this section exists to remove.
    .filter((condition) => condition.status !== "not_applicable")
    .map(formatSupportingCondition);
  const recoverySourceInstances = sourceInstancesForRecovery(sourceInstances, connectionId);
  const recoverySourceId = recoverySourceInstanceId(sourceInstances, connectionId);

  // Single-voice synthesis [SLVP §1.3, Frame 3 P11]: the detail header badge
  // uses the SAME effective state as the list row, so a source-pressure
  // cooldown reads "cooling off" on both surfaces with no vocabulary drift. The
  // synthesized forward statement is the badge tooltip. The raw `reason_code`
  // still shows beside it here — the detail page is the place for the
  // underlying evidence. There is no client-side legacy verdict fallback: a
  // connector summary with no `rendered_verdict` reads honest "unknown"
  // (Wave 10a/10b, 2026-07-09 state-model convergence — the server owns the
  // one verdict; the console never re-derives a second one from raw state).
  const renderedStatus = renderedVerdict ? deriveRenderedSourceStatus(renderedVerdict, false) : null;
  const badge =
    renderedStatus && renderedVerdict ? (
      <StatusBadge
        status={renderedStatus.kind}
        vocabulary={sourceBadgeVocabulary(renderedStatus, renderedVerdict.pill)}
      />
    ) : (
      <StatusBadge status="unknown" vocabulary={CONNECTION_HEALTH_VOCABULARY} />
    );
  // biome-ignore lint/suspicious/noUnnecessaryConditions: the receiver here is a genuinely optional/nullable type per its declared interface; tsc rejects removing this guard.
  const badgeTitle = renderedVerdict?.forward_statement ?? "Status unavailable.";
  return (
    <div className="flex flex-col gap-2">
      <p className="pdpp-caption flex flex-wrap items-center gap-1.5 text-muted-foreground">
        <span>Health:</span>
        <span title={badgeTitle}>{badge}</span>
        {connectionHealth.reason_code ? (
          <>
            {" · "}
            <span className="text-muted-foreground">Code: <code>{connectionHealth.reason_code}</code></span>
          </>
        ) : null}
      </p>
      {forwardDisposition ? (
        <p
          className="pdpp-caption text-muted-foreground"
          data-disposition={forwardDisposition.value}
          data-testid="diagnostics-forward-disposition"
          title={forwardDisposition.title}
        >
          Next run:{" "}
          <span className={forwardDispositionTextClass(forwardDisposition.tone)}>{forwardDisposition.label}</span>
          {forwardDisposition.ownerActionNeeded ? (
            <span className="ml-1 text-muted-foreground">({NEEDS_YOU})</span>
          ) : null}
        </p>
      ) : null}
      {dominantCondition ? (
        <p
          className="pdpp-caption text-muted-foreground"
          data-testid="diagnostics-dominant-condition"
          title={dominantCondition.title}
        >
          What’s happening: <span className="text-foreground">{dominantCondition.label}</span>
        </p>
      ) : null}
      {axisChips.length > 0 ? (
        <ul className="flex flex-wrap gap-x-4 gap-y-1" data-testid="diagnostics-axes">
          {axisChips.map((c) => (
            <li
              className={`pdpp-caption ${diagnosticsAxisTextClass(c.tone)}`}
              data-axis-tone={c.tone}
              key={c.label}
              title={c.title}
            >
              <span className="opacity-60">{c.dimension}:</span> {c.value}
            </li>
          ))}
        </ul>
      ) : null}
      {projection.unreliable ? (
        <p
          className="pdpp-caption text-muted-foreground"
          data-testid="diagnostics-projection-unreliable"
          title={projection.detail}
        >
          Can’t fully verify current state: {projection.reasons.join(", ")}.
        </p>
      ) : null}
      {outboxRemediation ? (
        <OutboxStallRemediationPanel
          connectionId={connectionId}
          connectorId={connectorId}
          hostLabels={boundHostLabels(recoverySourceInstances)}
          language={language}
          providerOrigin={providerOrigin}
          remediation={outboxRemediation}
          sourceInstanceId={recoverySourceId}
          verdictRemediation={verdictRemediation}
        />
      ) : null}
      {visibleConditions.length ? (
        <ul className="pdpp-caption flex flex-col gap-1 text-muted-foreground" data-testid="diagnostics-conditions">
          {visibleConditions.map((condition) => (
            <li data-condition-status={condition.status} key={condition.id} title={condition.title}>
              {condition.label}: <span className="text-foreground">{condition.statusLabel}</span>
              {condition.message ? (
                <>
                  {" · "}
                  {condition.message}
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {connectionHealth.last_success_at ? (
        <p className="pdpp-caption text-muted-foreground">
          Last success at <IcTimestamp value={connectionHealth.last_success_at} />.
        </p>
      ) : (
        <p className="pdpp-caption text-muted-foreground" data-testid="diagnostics-no-last-success">
          No durable success recorded.
        </p>
      )}
    </div>
  );
}

/**
 * The adaptive collection rate controller's live state — the way Stripe shows
 * rate-limit headroom. Shows the current effective rate, the ceiling the probe
 * never crosses, and the last back-off (when any). Honest-by-default: when the
 * reference does not surface controller state, this renders an explicit unknown,
 * never a false zero or a false green.
 */
function CollectionRateDiagnostics({ connectionHealth }: { connectionHealth: RefConnectionHealthSnapshot | null }) {
  const readout = formatCollectionRateReadout(connectionHealth?.collection_rate);
  if (!readout) {
    return (
      <p
        className="pdpp-caption text-muted-foreground"
        data-testid="diagnostics-collection-rate-unknown"
        title="The reference did not surface adaptive collection rate state for this connection (e.g. no recent run, or a reference predating the field)."
      >
        Collection rate unavailable.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1" data-testid="diagnostics-collection-rate">
      <p className="pdpp-caption text-muted-foreground tabular-nums">
        Current: <span className="text-foreground">{readout.currentLabel}</span>
      </p>
      <p className="pdpp-caption text-muted-foreground tabular-nums">{readout.ceilingLabel}</p>
      {readout.backoffLabel ? (
        <p
          className="pdpp-caption text-attention tabular-nums"
          data-testid="diagnostics-collection-rate-backoff"
        >
          {readout.backoffLabel}
          {readout.backoffCode ? <> Code: <code className="font-mono">{readout.backoffCode}</code></> : null}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Inline text colour for the forward-disposition word. It is one word in a muted
 * sentence (not a chip), so we tint only the value text by tone and leave the
 * surrounding "Next run:" / "(needs you)" muted. Mirrors the axis-chip tone
 * vocabulary so the disposition reads consistently with the rest of the block.
 */
function forwardDispositionTextClass(tone: "neutral" | "success" | "warning" | "danger"): string {
  if (tone === "success") {
    return "text-muted-foreground";
  }
  if (tone === "warning") {
    return "text-attention";
  }
  if (tone === "danger") {
    return "text-destructive";
  }
  return "text-foreground";
}

function diagnosticsAxisTextClass(tone: "neutral" | "success" | "warning" | "danger"): string {
  if (tone === "success") {
    return "text-muted-foreground";
  }
  if (tone === "warning") {
    return "text-attention";
  }
  if (tone === "danger") {
    return "text-destructive";
  }
  return "text-muted-foreground";
}

function ScheduleDiagnostics({
  schedule,
  scheduleError,
}: Pick<ConnectionDiagnosticsProps, "schedule" | "scheduleError">) {
  if (scheduleError) {
    return (
      <p className="pdpp-caption text-muted-foreground" data-testid="diagnostics-schedule-error" title={scheduleError}>
        Schedule unavailable: {scheduleError}
      </p>
    );
  }

  const scheduleSummary = summarizeSchedule(schedule);
  if (!scheduleSummary) {
    return <p className="pdpp-caption text-muted-foreground">No schedule configured.</p>;
  }

  return (
    <ul className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
      <li>
        Mode: <span className="text-foreground">{scheduleSummary.mode}</span>
        {scheduleSummary.enabled ? null : <span className="ml-1">(disabled)</span>}
      </li>
      {scheduleSummary.nextAttemptLabel ? <li>{scheduleSummary.nextAttemptLabel}</li> : null}
      {scheduleSummary.backoffLabel ? (
        <li className="text-attention" data-testid="diagnostics-backoff">
          {scheduleSummary.backoffLabel}
        </li>
      ) : null}
      {scheduleSummary.ineligibilityReason ? (
        <li className="text-attention" data-testid="diagnostics-ineligibility">
          Ineligible: {scheduleSummary.ineligibilityReason.replace(/[_-]+/g, " ")}
        </li>
      ) : null}
    </ul>
  );
}

function SourceInstancesDiagnostics({
  language,
  sourceInstances,
  sourceInstancesError,
}: Pick<ConnectionDiagnosticsProps, "sourceInstances" | "sourceInstancesError"> & { language: string }) {
  if (sourceInstancesError) {
    return (
      <p
        className="pdpp-caption text-muted-foreground"
        data-testid="diagnostics-sources-error"
        title={sourceInstancesError}
      >
        Device-exporter diagnostics unavailable: {sourceInstancesError}
      </p>
    );
  }
  if (sourceInstances.length === 0) {
    return <p className="pdpp-caption text-muted-foreground">No source instances bound to this connector.</p>;
  }
  return (
    <DataList ariaLabel="Source instances">
      {sourceInstances.map((source) => (
        <SourceInstanceDiagnostics language={language} key={`${source.device_id}:${source.source_instance_id}`} source={source} />
      ))}
    </DataList>
  );
}

function SourceInstanceDiagnostics({ language, source }: { language: string; source: DeviceSourceInstance }) {
  const accepted =
    typeof source.accepted_record_count === "number"
      ? `${formatCount(source.accepted_record_count, language)} accepted`
      : "accepted count unknown";
  const rejected =
    typeof source.rejected_record_count === "number"
      ? `${formatCount(source.rejected_record_count, language)} rejected`
      : null;
  const recordsPending =
    typeof source.records_pending === "number"
      ? `${formatCount(source.records_pending, language)} pending on device`
      : "pending count unknown";

  return (
    <li className="px-3 py-2">
      <div className="flex flex-col gap-0.5">
        <span className="pdpp-caption font-mono text-foreground">
          {source.device_display_name ?? source.local_binding_name}
        </span>
        <span className="pdpp-caption text-muted-foreground tabular-nums">
          Source {source.source_instance_id}
          {source.connector_instance_id ? ` · connection ${source.connector_instance_id}` : ""}
        </span>
        <span className="pdpp-caption text-muted-foreground tabular-nums">
          {accepted}
          {rejected ? (
            <>
              {" · "}
              <span
                className={
                  source.rejected_record_count && source.rejected_record_count > 0 ? "text-attention" : ""
                }
              >
                {rejected}
              </span>
            </>
          ) : null}
          {source.last_ingest_at ? (
            <>
              {" · last upload "}
              <IcTimestamp value={source.last_ingest_at} />
            </>
          ) : (
            <>
              {" · "}
              <span data-testid="diagnostics-source-no-ingest">nothing uploaded yet</span>
            </>
          )}
        </span>
        <SourceHeartbeat source={source} />
        <span className="pdpp-caption text-muted-foreground tabular-nums">{recordsPending}</span>
        <SourceOutboxState source={source} />
        <LocalCollectorGapDiagnostics language={language} source={source} />
        {source.last_error ? <SourceLastError error={source.last_error} /> : null}
        {/*
          The link text names the destination, not the device. It used to render
          `source.device_id` verbatim, which is an opaque identifier: a reader
          who has just learned from the heartbeat line above that this collector
          stopped checking in cannot tell that the identifier is the way to go
          look at it. The device id stays in the href fragment, which is what
          scrolls the target page to this row.
        */}
        <Link
          className="pdpp-caption text-muted-foreground underline-offset-2 hover:underline"
          data-testid="diagnostics-source-device-link"
          href={`/device-exporters#${encodeURIComponent(source.device_id)}`}
          title={`Device ${source.device_id}`}
        >
          View this device
        </Link>
      </div>
    </li>
  );
}

function deadLetterErrorClasses(error: Record<string, unknown>): { count: number; errorClass: string }[] {
  if (error.kind !== "dead_letter_backlog" || !Array.isArray(error.top_dead_letter_classes)) {
    return [];
  }
  return error.top_dead_letter_classes.slice(0, 5).flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return [];
    }
    const record = value as Record<string, unknown>;
    const count = record.count;
    const errorClass = typeof record.error_class === "string" ? record.error_class.trim() : "";
    if (!errorClass || typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) {
      return [];
    }
    return [{ count, errorClass: errorClass.slice(0, 160) }];
  });
}

function SourceLastError({ error }: { error: Record<string, unknown> }) {
  const pick = (key: string): string | null => {
    const value = error[key];
    const text = typeof value === "string" ? value.trim() : "";
    return text.length > 160 ? `${text.slice(0, 159)}…` : text || null;
  };
  const message = pick("message") ?? pick("reason") ?? pick("error") ?? pick("detail");
  const kind = pick("kind");
  const code = pick("code") ?? pick("type") ?? kind;
  const deadLetterClasses = deadLetterErrorClasses(error);
  const hasDeadLetterReport = error.kind === "dead_letter_backlog";
  return (
    <>
      <span className="pdpp-caption text-destructive" data-testid="diagnostics-source-error">
        {code ? enumReading(code).text : "This computer reported an error."}
        {code ? <> Code: <code className="break-words font-mono">{code}</code></> : null}
      </span>
      {message || hasDeadLetterReport ? (
        <TechnicalDisclosure label="Raw report">
          {hasDeadLetterReport ? (
            <>
              <p className="rr-g-second" data-testid="diagnostics-source-error-kind">
                <code>kind</code>: <code>dead_letter_backlog</code>
              </p>
              <p className="rr-g-second"><code>top_dead_letter_classes</code>:</p>
              {deadLetterClasses.length > 0 ? (
                <ul className="rr-g-second" data-testid="diagnostics-source-dead-letter-classes">
                  {deadLetterClasses.map(({ count, errorClass }, index) => (
                    <li key={index}>
                      <code>{errorClass}</code> ({count})
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="rr-g-second">No error classes were reported.</p>
              )}
            </>
          ) : null}
          {message ? <p className="rr-g-second break-words">{message}</p> : null}
        </TechnicalDisclosure>
      ) : (
        <p className="rr-g-second text-muted-foreground">The detailed report is not available on this page.</p>
      )}
    </>
  );
}

function LocalCollectorGapDiagnostics({ language, source }: { language: string; source: DeviceSourceInstance }) {
  const gaps = source.local_collector_gaps;
  if (!gaps) {
    return (
      <span className="pdpp-caption text-muted-foreground" data-testid="diagnostics-local-gaps-missing">
        Details about missing records on that computer are not available.
      </span>
    );
  }
  return (
    <span
      className={["pdpp-caption tabular-nums", localCollectorGapToneClass(gaps)].join(" ")}
      data-testid="diagnostics-local-gaps"
      title={
        gaps.reasons.length > 0 ? `Reasons: ${joinList(gaps.reasons.map(localCollectorGapReasonLabel), language)}` : undefined
      }
    >
      {formatLocalCollectorGaps(gaps, language)}
    </span>
  );
}

/**
 * Plain-English copy for the local-collector gap reasons.
 *
 * B9 (owner ledger 2026-08-22): these reason codes used to reach the owner
 * verbatim — the owner saw `connector_child_failure` and called it "an odd
 * stream". It is not a stream (that leak is fixed in `ref-control.ts`
 * `pendingDetailGapCountsByStream`), but this IS the channel that legitimately
 * carries it, so the wording has to mean something here. Both replacements stay
 * as bad as the codes they replace — a crash still reads as a crash.
 */
const LOCAL_COLLECTOR_GAP_REASON_COPY: Readonly<Record<string, string>> = Object.freeze({
  connector_child_failure: "DataConnect on that computer crashed while gathering this data",
  policy_budget: "DataConnect on that computer stopped before the end of a long history",
});

function localCollectorGapReasonLabel(reason: string): string {
  const knownReason = Object.hasOwn(LOCAL_COLLECTOR_GAP_REASON_COPY, reason)
    ? LOCAL_COLLECTOR_GAP_REASON_COPY[reason]
    : null;
  return knownReason ?? `${UNKNOWN_GAP_SENTENCE} Code: ${reason}`;
}

function formatLocalCollectorGaps(gaps: NonNullable<DeviceSourceInstance["local_collector_gaps"]>, language: string): string {
  if (gaps.unreliable) {
    return "Details about missing records on that computer cannot be trusted right now.";
  }
  if (gaps.pending_count > 0) {
    const reason = gaps.reasons.length > 0 ? ` · ${joinList(gaps.reasons.map(localCollectorGapReasonLabel), language)}` : "";
    return `${countWords(gaps.pending_count, { one: "detail", other: "details" }, language)} still to catch up on that computer${reason}.`;
  }
  return "No details waiting to catch up on that computer.";
}

function localCollectorGapToneClass(gaps: NonNullable<DeviceSourceInstance["local_collector_gaps"]>): string {
  if (gaps.unreliable || gaps.pending_count > 0) {
    return "text-attention";
  }
  return "text-muted-foreground";
}

/**
 * Heartbeat line for one source instance.
 *
 * Renders the server-derived `heartbeat_health`, never the raw
 * `last_heartbeat_status`. The collector is one-shot, so nothing rewrites that
 * column when the process dies: a collector killed mid-run left `starting`
 * there and this line reported a healthy, actively-starting collector for 38
 * hours. Past the lease the line says the check-in is stale and how old it is,
 * and keeps what the collector last said as clearly-labelled evidence.
 */
export function SourceHeartbeat({ source }: { source: DeviceSourceInstance }) {
  const heartbeat = formatSourceHeartbeat(source);
  const beyondLease = heartbeat.value === "stale";
  return (
    <span
      className={["pdpp-caption tabular-nums", sourceOutboxToneClass(heartbeat.tone)].join(" ")}
      data-testid="diagnostics-source-heartbeat"
      title={heartbeat.title}
    >
      {heartbeat.label}
      {beyondLease ? null : <UnknownValueCode value={heartbeat.value} />}
      {source.last_heartbeat_at ? (
        <>
          {" · "}
          <IcTimestamp value={source.last_heartbeat_at} />
        </>
      ) : (
        " · never seen"
      )}
      {beyondLease ? <LastReported status={source.last_heartbeat_status} /> : null}
    </span>
  );
}

/** What the collector last said, once its check-in is stale: its name, or for a value with no name a neutral phrase and the labelled code. */
function LastReported({ status }: { status: string | null | undefined }) {
  if (!status) return null;
  const { code, text } = enumReading(status);
  return code ? (
    <>
      {" · last reported something DataConnect has no name for."}
      <UnknownValueCode value={status} />
    </>
  ) : (
    ` · last reported “${text}”`
  );
}

function SourceOutboxState({ source }: { source: DeviceSourceInstance }) {
  const outbox = formatSourceOutboxState(source);
  return (
    <span
      className={["pdpp-caption tabular-nums", sourceOutboxToneClass(outbox.tone)].join(" ")}
      data-testid="diagnostics-outbox-state"
      title={outbox.title}
    >
      {outbox.label}
    </span>
  );
}

function sourceOutboxToneClass(tone: ReturnType<typeof formatSourceOutboxState>["tone"]): string {
  switch (tone) {
    case "danger":
      return "text-destructive";
    case "warning":
      return "text-attention";
    default:
      return "text-muted-foreground";
  }
}

function outboxCauseExplanation(cause: RefActionRemediation["cause"], hostPhrase: string, stepCount: number): string {
  const commandAdvice = stepCount === 0
    ? "The commands for this source aren’t available on this page."
    : countForm(stepCount, {
        one: `Run the command below on ${hostPhrase}.`,
        other: `Run the commands below on ${hostPhrase}, in order.`,
      });
  switch (cause) {
    case "dead_letter_backlog":
      return `Some records were saved on ${hostPhrase}, but they did not upload to this server. This page cannot fix that from here. ${commandAdvice}`;
    case "saved_place_refused":
      return `DataConnect cannot save how far it has read, so every run reads the same part again and may not reach the rest. The server, or a proxy in front of it, refused a message that was too large. Update DataConnect on ${hostPhrase}. If a proxy stands in front of this server, let it accept messages of up to 50 MB. ${commandAdvice}`;
    case "run_ended_without_records":
      return `The last run of DataConnect on ${hostPhrase} stopped before it read anything new. No records are waiting to be sent. DataConnect shows the reason on that computer when you run it. ${commandAdvice}`;
    case "state_read_failed":
      return `The server cannot read what DataConnect on ${hostPhrase} last saved. ${commandAdvice} You do not need to retry the failed uploads.`;
    case "stale_pending":
      return `DataConnect on ${hostPhrase} has saved records that stopped uploading. ${commandAdvice}`;
    // The server classified every failed upload as transient (see
    // `deadLetterStalledCause` / `isCompleteTransientDeadLetterSummary`,
    // runtime/connection-health.ts). Its own remediation is `action: "wait"`,
    // so telling the owner to go run recovery commands on another host would
    // overstate the problem — the retry is automatic.
    case "transient_upload_failure":
      return `DataConnect on ${hostPhrase} hit temporary server or network errors while uploading. It tries again on its own. You do not need to do anything yet.`;
    // Distinct from `stale_pending`: the QUEUE is not what stopped, the
    // collector itself stopped checking in after reporting a start or retry.
    case "stale_heartbeat":
      return `DataConnect on ${hostPhrase} said it was starting or trying again, then stopped checking in. ${commandAdvice}`;
    case "stalled_unknown":
      return `DataConnect on ${hostPhrase} is not making progress. ${commandAdvice}`;
    default:
      return `DataConnect on ${hostPhrase} needs attention. ${commandAdvice}`;
  }
}

function plainCommandCaption(kind: RefActionRemediation["commands"][number]["kind"]): string {
  switch (kind) {
    case "local_collector_recover_preview": return "Shows what recovering saved data would do and changes nothing.";
    case "local_collector_recover_apply": return "Recovers saved data and sends waiting records to DataConnect.";
    case "local_collector_retry_dead_letters_preview": return "Shows which saved records would be sent again and changes nothing.";
    case "local_collector_retry_dead_letters_apply": return "Backs up the saved data and marks failed uploads to be sent again; it does not send them yet.";
    case "local_collector_run": return "Copies data on the computer that holds this data and sends waiting records to DataConnect.";
    case "local_collector_doctor": return "Checks what is blocking the computer that holds this data and changes nothing.";
    default: return "Follow this step on the computer that holds the data.";
  }
}


/**
 * Visible operator remediation for a stalled local-device outbox.
 *
 * The dashboard cannot drain a device-local outbox remotely — the host that
 * owns the data has to run the local collector. So we surface a readable
 * remediation label (not hover-only) plus the exact commands the operator runs
 * on that host. No command carries a base URL, token, or filesystem path.
 *
 * NORMAL PATH (current references): the rendered verdict supplies a
 * CAUSE-SPECIFIC `remediation` payload, and we render its `commands[]` in order.
 * The runtime makes these correct per cause, so we never show the wrong steps:
 *   - `state_read_failed` (blocked heartbeat, no real backlog) → re-run only,
 *     NO failed-upload retry. This was the owner-reported dead end: the old code
 *     always showed `retry-dead-letters`, which returned "matched: 0, nothing to
 *     do" when there were no failed uploads.
 *   - `dead_letter_backlog` → preview recovery, then apply recovery.
 *   - `stale_pending` → apply recovery, which drains queued work until clear or bounded.
 * Each command is a template with non-secret placeholders the console late-binds
 * (`substituteCommandTemplate`); current recovery commands bind
 * `<source-instance-id>` from the device source-instance list, not the public
 * connection route id. An unresolved placeholder fails CLOSED to a non-copyable
 * "Command unavailable" line, never a broken command.
 *
 * LEGACY FALLBACK (references predating the `remediation` payload): we cannot
 * tell the cause apart, so we render the documented three-step failed-upload recovery
 * (diagnose → preview requeue → apply) plus a trailing note covering both the
 * failed-upload and the blocked-state-read cases. That note is rendered ONLY on
 * this fallback path — under a cause-specific remediation it would reintroduce
 * the very failed-upload confusion the cause-correct steps remove.
 */
function OutboxStallRemediationPanel({
  connectionId,
  connectorId,
  hostLabels,
  language = "en-US",
  plain = false,
  providerOrigin,
  remediation,
  sourceInstanceId,
  verdictRemediation,
}: {
  connectionId: string | null;
  connectorId: string | null;
  providerOrigin: string | null;
  sourceInstanceId: string | null;
  /**
   * Owner-meaningful label(s) for the host(s) bound to this connection. Names
   * the remediation target so an owner who did not set up the collector knows
   * which host to run the command on. Empty → generic "the host that holds
   * the data" wording.
   */
  hostLabels: readonly string[];
  language?: string;
  plain?: boolean;
  remediation: NonNullable<ReturnType<typeof summarizeOutboxStallRemediation>>;
  /**
   * Server-owned CAUSE-SPECIFIC remediation from the rendered verdict. When
   * present, its `commands[]` are the correct steps for the actual cause
   * (e.g. `state_read_failed` → re-run only, no failed-upload retry). Preferred
   * over the legacy hard-coded steps; `null` for references that predate it.
   */
  verdictRemediation: RefActionRemediation | null;
}) {
  let scope: { connectionId: string } | undefined;
  if (sourceInstanceId) {
    scope = { connectionId: sourceInstanceId };
  } else if (connectionId) {
    scope = { connectionId };
  }
  // Prefer the server-owned cause-specific steps. They already exclude the
  // failed-upload commands for causes (state_read_failed / stale_pending) that
  // have nothing to requeue — fixing the "matched: 0, nothing to do" dead end.
  // The runtime owns the command SHAPE (a template with non-secret placeholders);
  // the console late-binds the values it knows. A command that cannot be fully
  // resolved renders as a non-copyable "unavailable" line (fail-closed) rather
  // than a broken command with literal <…> in it — the agreed contract.
  // Fall back to the legacy three-step failed-upload recovery only when the
  // reference does not send a remediation payload (legacy commands are already
  // fully resolved by the safe CLI builders).
  const steps: { caption: string; command: string | null; label: string }[] = verdictRemediation
    ? verdictRemediation.commands.map((command) => ({
        caption: plainCommandCaption(command.kind),
        command: substituteCommandTemplate(command.command_template, {
          connectionId,
          connectorId,
          providerUrl: providerOrigin,
          sourceInstanceId,
        }),
        label: command.label,
      }))
    : [
        {
          caption: "Checks saved uploads on the computer that holds this data and changes nothing.",
          command: pdppLocalCollectorDoctorCommand(scope),
          label: "1. Diagnose",
        },
        {
          caption: "Shows which saved records would be sent again and changes nothing.",
          command: pdppLocalCollectorRetryDeadLettersCommand(scope),
          label: "2. Preview the retry",
        },
        {
          caption: "Backs up the saved data and marks failed uploads to be sent again; it does not send them yet.",
          command: pdppLocalCollectorRetryDeadLettersCommand({ ...scope, apply: true }),
          label: "3. Mark failed uploads for retry",
        },
      ];
  // Name the host when we know it; otherwise keep the honest generic phrasing.
  const hostPhrase = computerHoldingData(hostLabels, language);
  const copyableSteps = steps.filter((step) => step.command !== null);
  if (plain && copyableSteps.length === 0) return null;
  const explanation = verdictRemediation
    ? outboxCauseExplanation(verdictRemediation.cause, hostPhrase, copyableSteps.length)
    : `Some saved uploads on ${hostPhrase} are not going through. This page cannot clear them from here. Run these on ${hostPhrase}, in order:`;
  return (
    <div
      className={["flex w-full min-w-0 max-w-full flex-col gap-1.5 border-y border-border py-2", plain ? "rr-g-copy-body" : null].filter(Boolean).join(" ")}
      data-testid="diagnostics-outbox-remediation"
    >
      <p className="pdpp-caption font-medium text-foreground" data-testid="diagnostics-outbox-remediation-label">
        {/* biome-ignore lint/suspicious/noUnnecessaryConditions: verdictRemediation is RefActionRemediation | null; tsc rejects removing this guard. */}
        {plain ? "What to do on that computer" : verdictRemediation?.label ?? remediation.label}
      </p>
      {hostLabels.length > 0 ? (
        <p className="pdpp-caption text-muted-foreground" data-testid="diagnostics-outbox-remediation-host">
          {hostLabels.length > 1 && !plain ? "Computers" : "Computer"}:{" "}
          <span className="font-medium text-foreground">{joinList(hostLabels, language)}</span>
        </p>
      ) : null}
      <p className="pdpp-caption text-muted-foreground" title={plain ? undefined : remediation.reason ?? undefined}>
        {plain ? "Open a terminal on that computer and follow these steps." : explanation}
      </p>
      {!plain && remediation.scale ? (
        <p
          className="pdpp-caption text-muted-foreground tabular-nums"
          data-testid="diagnostics-outbox-remediation-scale"
        >
          Saved on that computer and not uploaded: {remediation.scale}.
        </p>
      ) : null}
      <ol className="flex min-w-0 max-w-full flex-col gap-2" data-testid="diagnostics-outbox-remediation-steps">
        {(plain ? copyableSteps : steps).map((step, index) => (
          <li className="flex min-w-0 max-w-full flex-col gap-0.5" key={step.label}>
            <span className="pdpp-caption font-medium text-foreground">{plain ? `Step ${index + 1}` : step.label}</span>
            {step.caption ? <span className="pdpp-caption text-muted-foreground">{step.caption}</span> : null}
            {step.command === null ? (
              // Fail-closed: a placeholder could not be resolved. Never render a
              // broken command with literal <…> that the owner would copy and run.
              <p
                className="pdpp-caption text-muted-foreground italic"
                data-testid="diagnostics-outbox-remediation-command-unavailable"
              >
                Command not available here. Open this source on the computer that holds this data to catch up.
              </p>
            ) : (
              <div className="flex w-full min-w-0 max-w-full items-center gap-2 py-1">
                <code
                  className={plain ? "pdpp-caption min-w-0 flex-1 overflow-x-auto whitespace-pre font-mono text-foreground !break-normal" : "pdpp-caption min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-foreground"}
                  data-testid="diagnostics-outbox-remediation-command"
                >
                  {step.command}
                </code>
                <CopyButton ariaLabel={plain ? `Copy step ${index + 1}` : `Copy command: ${step.label}`} value={step.command} />
              </div>
            )}
          </li>
        ))}
      </ol>
      {plain || verdictRemediation ? null : (
        // Legacy fallback only: when the reference does not send cause-specific
        // remediation, we can't tell failed-upload from state-read, so this note
        // covers both. With a verdict remediation present the steps are already
        // cause-correct (e.g. state_read_failed → re-run only), and this
        // failed-upload/doctor language would REINTRODUCE the very confusion the
        // cause-specific commands fix — so it is omitted.
        <p className="pdpp-caption text-muted-foreground" data-testid="diagnostics-outbox-remediation-run-note">
          Then run DataConnect again on {hostPhrase}, with the same{" "}
          <code className="font-mono">@pdpp/local-collector run</code> command that set it up, so the saved uploads go
          through. If the check (<code className="font-mono">doctor</code>) finds no failed uploads, the problem is
          reading the saved state, not a backlog. Running it again reads the state again and clears it.
        </p>
      )}
    </div>
  );
}

function DiagnosticsBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="pdpp-eyebrow mb-1.5 text-muted-foreground">{title}</h3>
      {children}
    </div>
  );
}
