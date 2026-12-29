"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcTimestamp } from "@pdpp/brand-react";
import { Row } from "../components/row.tsx";
import { formatConnectorKeyForDisplay } from "@pdpp/display";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { SourceStatusText } from "../components/source-status-text.tsx";
import { connectionDisplayName } from "../lib/connection-display-name.ts";
import type { RefConnectorSummary, RefSchedule } from "../lib/ref-client.ts";
import { usePersonDate } from "../history/person-date-context.tsx";
import { MANUAL_SCHEDULE_WORDS, sourceAnswer } from "../lib/source-status-words.ts";
import { activeScheduleRunId, scheduleEnabled, scheduleIntervalSeconds } from "../lib/schedule-evidence.ts";
import { formatTotalRecordsLabel } from "../lib/total-records-label.ts";
import { mayAskForSignIn, pausedScheduleReason, scheduleChoices, scheduleRefusalReason, scheduleSentence, scheduleStateSentence } from "./schedule-presentation.ts";
import { formatIntervalWords } from "./schedule-cadence-words.ts";
import { deleteScheduleAction, pauseSyncingAction, resumeSyncingAction, upsertScheduleAction } from "./actions.ts";
import { recordsKept } from "@pdpp/display/standing-words";
import { lastSuccessfulSync, sourceLastSyncAge } from "../lib/schedule-words.ts";
import { withoutLastSync } from "../sources/source-row-status.tsx";
import { visibleTimeout } from "./visible-timeout.ts";
import { SourceCadenceControl } from "../components/source-cadence-control.tsx";
import { Button, buttonClass } from "../components/button.tsx";

interface ScheduleRowProps {
  noDevices?: boolean;
  waitRecommendation?: React.ReactNode | undefined;
  connectorIcon?: import("@pdpp/brand-react").ConnectorIconLike | null;
  runsHref: string;
  summary: RefConnectorSummary;
  deviceName?: string;
  presentation?: "plain" | "technical";
  practice?: boolean;
}

type EditState = "idle" | "editing";

function formatInterval(seconds: number | null): string {
  if (seconds === null) {
    return "—";
  }
  if (seconds < 60) {
    return `${seconds}s`;
  }
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)}m`;
  }
  if (seconds < 86_400) {
    return `${Math.round(seconds / 3600)}h`;
  }
  return `${Math.round(seconds / 86_400)}d`;
}

function formatIntervalForInput(seconds: number | null): string {
  if (seconds === null) {
    return "";
  }
  if (seconds < 60) {
    return `${seconds}s`;
  }
  if (seconds % 3600 === 0) {
    return `${seconds / 3600}h`;
  }
  if (seconds % 60 === 0) {
    return `${seconds / 60}m`;
  }
  return `${seconds}s`;
}

function recommendedIntervalLabel(policy: RefConnectorSummary["refresh_policy"]): string | null {
  const seconds = scheduleIntervalSeconds(policy?.recommended_interval_seconds);
  if (seconds === null) {
    return null;
  }
  return formatInterval(seconds);
}

/**
 * Records routing keys on `connection_id` / `connector_instance_id` when the
 * schedule belongs to a specific instance; bare `connector_id` is only a
 * legacy fallback used while a single-instance row still exists.
 */
function recordsHrefForSummary(summary: RefConnectorSummary): string {
  // connection_id is non-optional in the current RefConnectorSummary contract,
  // but connector_instance_id/connector_id are a real legacy-server fallback
  // (single-instance rows predating connection_id).
  const routeId = summary.connection_id ?? summary.connector_instance_id ?? summary.connector_id;
  return `/data-sources/${encodeURIComponent(routeId)}`;
}

function modeLabel(mode: RefSchedule["effective_mode"]): string {
  if (mode === "automatic") {
    return "automatic";
  }
  if (mode === "paused") {
    return "paused";
  }
  return "manual";
}

function automationModeLabel(mode: RefSchedule["automation_mode"]): string {
  if (mode === "unattended") {
    return "unattended";
  }
  if (mode === "assisted") {
    return "assisted";
  }
  if (mode === "ask_before_run") {
    return "ask before run";
  }
  return "manual only";
}

function remoteScheduleFor(summary: RefConnectorSummary): RefSchedule | null {
  return summary.source_kind === "local_device" ? null : summary.schedule;
}

function ScheduleEditButton({
  intervalSeconds,
  isPending,
  jitterSeconds,
  onEdit,
}: {
  intervalSeconds: number | null;
  isPending: boolean;
  jitterSeconds: number | null;
  onEdit: (every: string, jitter: string) => void;
}) {
  return (
    <Button tone="outlined"
      disabled={isPending || intervalSeconds === null}
      onClick={() => onEdit(formatIntervalForInput(intervalSeconds), formatIntervalForInput(jitterSeconds))}
    >
      Edit
    </Button>
  );
}

export function ScheduleRow({ noDevices = false, connectorIcon, summary, runsHref, deviceName, presentation = "technical", practice = false, waitRecommendation }: ScheduleRowProps) {
  const dates = usePersonDate();
  const router = useRouter();
  const [observedAt] = useState(() => Date.now());
  const [isPending, startTransition] = useTransition();
  const [editState, setEditState] = useState<EditState>("idle");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmedOff, setConfirmedOff] = useState(false);
  const sawRemovedSchedule = useRef(false);
  const serverSchedule = remoteScheduleFor(summary);
  const initialIntervalSeconds = scheduleIntervalSeconds(summary.schedule?.interval_seconds);
  const initialJitterSeconds = scheduleIntervalSeconds(summary.schedule?.jitter_seconds);
  const [every, setEvery] = useState(() => formatIntervalForInput(initialIntervalSeconds));
  const [jitter, setJitter] = useState(() => formatIntervalForInput(initialJitterSeconds));
  const [toast, setToast] = useState<{ kind: "error" | "warning"; message: string; turnsOn?: boolean; text?: string; unlessPaused?: boolean } | null>(null);

  const showToast = useCallback((kind: "error" | "warning", message: string, turnsOn = false) => {
    setToast({ kind, message, turnsOn });

  }, []);

  useEffect(() => {
    if (!toast) return;
    return visibleTimeout(document, () => setToast(null), 8000);
  }, [toast]);
  // Retain the acknowledged stop while the route refresh still carries the old schedule.
  // Once the server has removed it, a later reappearance belongs to newer server state.
  useEffect(() => {
    if (!confirmedOff) sawRemovedSchedule.current = false;
    else if (!serverSchedule) sawRemovedSchedule.current = true;
    else if (sawRemovedSchedule.current) setConfirmedOff(false);
  }, [confirmedOff, serverSchedule]);


  const handleSave = useCallback((choice?: string) => {
    startTransition(async () => {
      const res = await upsertScheduleAction(summary.connector_id, {
        // connection_id is non-optional in the current contract; connector_instance_id
        // is a real legacy-server fallback (see recordsHrefForSummary above).
        connectionId: summary.connection_id ?? summary.connector_instance_id ?? null,
        enabled: true,
        every: choice ?? every,
        jitter: jitter || undefined,
      });
      if (!res.ok) {
        showToast("error", res.message, true);
        return;
      }
      if (res.policy_warning) {
        showToast("warning", res.policy_warning);
      }
      setConfirmedOff(false);
      setEditState("idle");
      router.refresh();
    });
  }, [summary.connection_id, summary.connector_id, summary.connector_instance_id, every, jitter, router, showToast]);

  const changeSyncing = useCallback((action: typeof pauseSyncingAction, failed: string) => {
    startTransition(async () => {
      // connection_id is non-optional in the current contract; connector_instance_id
      // is a real legacy-server fallback (see recordsHrefForSummary above).
      const res = await action(summary.connection_id ?? summary.connector_instance_id ?? summary.connector_id);
      if (!res.ok) {
        // A Pause refused because the source was already paused somewhere else did what was asked.
        setToast({ kind: "error", message: res.message, text: failed, unlessPaused: action === pauseSyncingAction });
      }
      router.refresh();
    });
  }, [summary.connection_id, summary.connector_id, summary.connector_instance_id, router]);

  const handleDelete = useCallback(() => {
    startTransition(async () => {
      const res = await deleteScheduleAction(
        summary.connector_id,
        // connection_id is non-optional in the current contract; connector_instance_id
        // is a real legacy-server fallback (see recordsHrefForSummary above).
        summary.connection_id ?? summary.connector_instance_id ?? null
      );
      if (!res.ok) {
        showToast("error", res.message);
        return;
      }
      setConfirmedOff(true);
      setConfirmingDelete(false);
      setEditState("idle");
      setToast(null);
      router.refresh();
    });
  }, [summary.connection_id, summary.connector_id, summary.connector_instance_id, router, showToast]);

  const localDevice = summary.source_kind === "local_device";
  // A local-device source is not schedulable from the console. Treat any
  // legacy row as non-actionable so controls cannot reappear during cleanup.
  const schedule = confirmedOff ? null : serverSchedule;
  const policyPaused = summary.refresh_policy?.recommended_mode === "paused";
  const showScheduleSetup = !localDevice && !policyPaused && schedule === null;
  const policy = summary.refresh_policy;
  const displayName = connectionDisplayName(summary.display_name, summary.connector_display_name, summary.connector_id);
  const connectorKey = formatConnectorKeyForDisplay(summary.connector_id);
  const recordsHref = recordsHrefForSummary(summary);
  const activeRunId = activeScheduleRunId(schedule);
  const enabled = scheduleEnabled(schedule?.enabled);
  const intervalSeconds = scheduleIntervalSeconds(schedule?.interval_seconds);
  const jitterSeconds = scheduleIntervalSeconds(schedule?.jitter_seconds);
  // schedule is RefSchedule | null (remoteScheduleFor can return null); tsc
  // confirms schedule.human_attention_needed errors without the guard when
  // the fallback is removed. Biome's type-aware pass mis-resolves this one.
  const needsHuman = schedule?.human_attention_needed ?? false;
  const recInterval = recommendedIntervalLabel(policy);
  const recMode = policy?.recommended_mode;
  const rationale = policy?.rationale;
  // Stale unsafe schedule: row persists as operator intent (`enabled=true`),
  // but the connector's current manifest policy makes automatic refresh
  // ineligible, so the scheduler skips it. Surface the reason instead of
  // implying the row is running.
  const ineligibilityReason = schedule?.ineligibility_reason ?? null;
  const sourceStatus = sourceAnswer(confirmedOff ? { ...summary, schedule: null } : summary, { ...dates, now: new Date() });
  const frequency = localDevice
    ? "On this device"
    : schedule
      ? formatIntervalWords(schedule.interval_seconds)
      : confirmedOff ? MANUAL_SCHEDULE_WORDS : "Manual";
  let nextSync: string | null = null;
  if (localDevice) {
    nextSync = "Next sync not known";
  } else if (schedule?.enabled && schedule.ineligibility_reason) {
    nextSync = "Next sync not scheduled";
  } else if (schedule?.enabled) {
    nextSync = "Next sync not known";
  } else if (schedule) {
    nextSync = "Next sync not scheduled";
  }

  // A paused or sign-in-waiting source says so; the cadence menu alone would imply it runs.
  const scheduleState = scheduleStateSentence(summary);
  // Pause and Resume act on the connection, as on the source's page. A device source is paused at its device.
  const paused = summary.status === "paused";
  const shownToast = toast?.unlessPaused && paused ? null : toast;
  const syncingButton = localDevice || summary.status === "draft" || summary.status === "revoked" || !(paused || schedule)
    ? null
    : {
        label: paused ? "Resume" : "Pause",
        press: () => changeSyncing(paused ? resumeSyncingAction : pauseSyncingAction, `${displayName} could not be ${paused ? "resumed" : "paused"}. Try again.`),
      };
  // The same step the list and the source's page give: a recovered archive resumes by signing in, on its page.
  const resumesBySigningIn = paused && sourceStatus.action?.kind === "repair_credential";
  // A paused source's menu shows the frequency it goes back to. A schedule that is off or needs consent shows the manual choice.
  const chosenSeconds = !enabled || ineligibilityReason ? null : intervalSeconds;
  const expectedLimit = shownToast && !shownToast.text && scheduleRefusalReason(summary, displayName, shownToast.turnsOn === true);
  const assisted = mayAskForSignIn(summary) && !paused;
  const notificationOffer = assisted && noDevices && enabled && !ineligibilityReason
    ? <p className="rr-g-text-small">No device is set up for notifications. <Link className="underline" href="/notifications">Turn on notifications</Link></p> : null;
  // A source that cannot sync or waits for the person keeps its schedule, so the row gives the reason Data sources gives.
  const stopped = !paused && (sourceStatus.problem || sourceStatus.needsYou) ? withoutLastSync(sourceStatus.words) : "";
  const lastSync = paused ? null : sourceLastSyncAge(
    lastSuccessfulSync(summary) ?? (localDevice ? summary.local_device_progress?.last_ingest_at : null), observedAt, dates)?.text;
  const secondLine = () => {
    if (paused && !localDevice) return `Paused. It won’t sync until you resume it. ${recordsKept(dates.language)}`;
    const reason = pausedScheduleReason(summary, deviceName);
    if (scheduleState && !stopped) return [scheduleState, reason].filter(Boolean).join(". ");
    if (policyPaused) return "Automatic syncing is paused.";
    if (assisted && schedule?.hold?.start !== "person") return `${displayName} may ask you to sign in.`;
    if (!confirmedOff && localDevice) return scheduleSentence(summary, observedAt, deviceName);
    return undefined;
  };
  const scheduleLine = [secondLine(), lastSync].filter(Boolean).join(" · ");
  if (presentation === "plain") return (
    <li className="rr-g-rowitem">
      <Row
        className="rr-g-row--schedule"
        action={!localDevice ? (
          <div className="rr-g-buttons">
            {!policyPaused && <SourceCadenceControl
              choices={scheduleChoices(summary).flatMap(({ seconds }) => seconds === null ? [] : [{
                seconds,
                label: formatIntervalWords(seconds).replace(/^Every/u, "About every"),
              }])}
              disabled={isPending || practice || paused}
              name={displayName}
              seconds={chosenSeconds}
              onSelect={(seconds) => {
                if (seconds === null) handleDelete();
                else handleSave(`${seconds}s`);
              }}
            />}
            {resumesBySigningIn && syncingButton
              ? <Link aria-label={`Resume syncing ${displayName}`} className={buttonClass({ tone: "outlined" })} href={recordsHref}>Resume</Link>
              : syncingButton ? <Button tone="outlined" aria-label={`${syncingButton.label} syncing ${displayName}`} disabled={isPending || practice} onClick={syncingButton.press}>{syncingButton.label}</Button> : null}
          </div>
        ) : undefined}
        label="schedule"
        mark={connectorIcon !== undefined ? <ConnectorMark connectorId={summary.connector_id} icon={connectorIcon} name={displayName} /> : undefined}
        name={<Link href={recordsHref}>{displayName}</Link>}
        second={stopped
          ? <>{stopped}{scheduleLine ? <span className="rr-g-need-note">{scheduleLine}</span> : null}</>
          : scheduleLine || undefined}
      >
        {notificationOffer}
        {schedule?.enabled && !paused && !policyPaused ? waitRecommendation : null}
        {shownToast && (expectedLimit || shownToast.kind === "warning"
          ? <p role="status">{expectedLimit ?? shownToast.message}</p>
          : <div className="rr-g-stack" role="status">
              <p>{shownToast.text ?? "This change could not be saved. Try again."}</p>
              <div><Button tone="outlined" onClick={() => navigator.clipboard.writeText(shownToast.message)}>Copy details for support</Button></div>
            </div>)}
      </Row>
    </li>
  );

  return (
    <li className="border-border/70 border-b py-3 last:border-b-0" data-source-id={summary.connection_id} data-status-row={sourceStatus.row}>
      <div className="flex flex-col gap-2">
        {/* Top area: identity on its own line, then actions on a separate row on mobile */}
        {/* P0-1: at ≤640px these two sections stack vertically (flex-col) so
            the long source/account name never shares a line with the action buttons. */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          {/* Identity */}
          <div className="min-w-0 flex-1">
            {/* The row title is the row's primary navigation link but stays
                text-tight visually (it sits directly above the mono connector
                key, not in a padded button row); the hit area grows to the
                44px floor via an invisible inset ::before, same technique as
                .rr-s-link / .rr-x-facet-not. */}
            <Link
              className="pdpp-body relative min-h-11 font-medium text-foreground before:absolute before:-inset-3 before:content-[''] hover:underline"
              href={recordsHref}
            >
              <ConnectorMark spacing="after" connectorId={connectorKey} icon={connectorIcon} name={displayName} />
              {displayName}
            </Link>
            <div className="rr-g-text-body mt-1 flex flex-wrap gap-x-4 gap-y-1">
              <SourceStatusText status={sourceStatus} />
              <span className="text-muted-foreground">{frequency}</span>
              <span className="text-muted-foreground">
                {schedule?.enabled && schedule.next_due_at ? (
                  <>Next sync <IcTimestamp mode="relative" value={schedule.next_due_at} /></>
                ) : nextSync}
              </span>
            </div>
          </div>

          {/* Status + action buttons — full-width row on mobile, right-pinned on sm+ */}
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {syncingButton ? <Button tone="outlined" disabled={isPending} onClick={syncingButton.press}>{syncingButton.label}</Button> : null}
            {!policyPaused && schedule && enabled !== null && (
              <>
                <ScheduleEditButton
                  intervalSeconds={intervalSeconds}
                  isPending={isPending}
                  jitterSeconds={jitterSeconds}
                  onEdit={(nextEvery, nextJitter) => {
                    setEvery(nextEvery);
                    setJitter(nextJitter);
                    setEditState(editState === "editing" ? "idle" : "editing");
                  }}
                />
              </>
            )}
            {showScheduleSetup && (
              <Button tone="outlined" disabled={isPending} onClick={() => setEditState("editing")}>
                Set schedule
              </Button>
            )}
          </div>
        </div>

        {assisted && schedule?.hold?.start !== "person" && <p>{displayName} may ask you to sign in.</p>}
        {notificationOffer}
        {!policyPaused && editState === "editing" && (
          <ScheduleEditor
            every={every}
            isPending={isPending}
            jitter={jitter}
            onCancel={() => setEditState("idle")}
            onEveryChange={setEvery}
            onJitterChange={setJitter}
            onSave={() => handleSave()}
            policy={policy}
            rationale={rationale}
            recInterval={recInterval}
          />
        )}

        {shownToast && (
          <p
            aria-live="polite"
            className={shownToast.kind === "error" ? "pdpp-caption text-destructive" : "pdpp-caption text-attention"}
            role="status"
          >
            {shownToast.message}
          </p>
        )}

        <details className="rr-g-text-small text-muted-foreground">
        <summary className="min-h-11 cursor-pointer py-2">Details</summary>
        <div className="grid gap-2 pb-2">
        <p className="font-mono">{connectorKey}</p>
        {activeRunId ? (
          <Link className="text-primary underline" href={`${runsHref}/${encodeURIComponent(activeRunId)}`}>Active sync →</Link>
        ) : null}
        {needsHuman ? <p>Needs human input</p> : null}
        {/* Stats row */}
        <div className="pdpp-caption flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
          {schedule ? (
            <>
              <span>
                Mode: <span className="text-foreground">{modeLabel(schedule.effective_mode)}</span>
              </span>
              <span title={schedule.automation_summary}>
                Automation: <span className="text-foreground">{automationModeLabel(schedule.automation_mode)}</span>
              </span>
              <span>
                Every: <span className="text-foreground tabular-nums">{formatInterval(intervalSeconds)}</span>
              </span>
            </>
          ) : (
            <span>No schedule</span>
          )}
          {recMode && (
            <span>
              Recommended:{" "}
              <span className="text-foreground">
                {recMode}
                {recInterval ? ` · ${recInterval}` : ""}
              </span>
            </span>
          )}
          {summary.last_successful_run && (
            <span>
              Last success: <IcTimestamp value={summary.last_successful_run.last_at} />
            </span>
          )}
          {schedule?.last_started_at && !summary.last_successful_run && (
            <span>
              Last attempt: <IcTimestamp value={schedule.last_started_at} />
            </span>
          )}
          {/* Sol fourth-verdict P1.3: schedules is another direct
              RefConnectorSummary.total_records renderer — must route
              through the same centralized state-aware label. */}
          <span>{formatTotalRecordsLabel(summary.total_records, summary.total_records_state, "records")}</span>
        </div>

        {/* Ineligibility reason: stale enabled row + manifest policy changed */}
        {ineligibilityReason && (
          <p className="pdpp-caption text-attention">
            {policyPaused ? "Automatic syncing is paused." : "Choose a schedule to turn on automatic syncing."}
          </p>
        )}

        {/* Recommended rationale */}
        {rationale && <p className="pdpp-caption text-muted-foreground italic">{rationale}</p>}

        {/* Minimum-interval warning from last save */}
        {schedule?.minimum_interval_warning && (
          <p className="pdpp-caption text-attention">{schedule.minimum_interval_warning}</p>
        )}

        {schedule ? (
          <div className="grid gap-2">
            <Button tone="danger" disabled={isPending} onClick={() => setConfirmingDelete(true)} type="button">Delete</Button>
            {confirmingDelete ? (
              <div aria-labelledby={`delete-schedule-${summary.connection_id}`} className="grid gap-2 rounded-control border border-border-strong p-3" role="alertdialog">
                <p id={`delete-schedule-${summary.connection_id}`}>Delete the schedule for {displayName}? Automatic syncs will stop; your records will stay.</p>
                <div className="flex flex-wrap gap-2">
                  <Button tone="danger" disabled={isPending} onClick={handleDelete} type="button">Delete schedule</Button>
                  <Button tone="outlined" disabled={isPending} onClick={() => setConfirmingDelete(false)} type="button">Cancel</Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        </div>
        </details>
      </div>
    </li>
  );
}

function frictionWarning(policy: RefConnectorSummary["refresh_policy"]): string | null {
  if (!policy) {
    return null;
  }
  if (policy.background_safe === false || (policy.interaction_posture && policy.interaction_posture !== "none")) {
    if (policy.interaction_posture === "otp_likely") {
      return "This data source often needs a one-time code or manual sign-in. Frequent automatic syncs may ask for it again.";
    }
    if (policy.interaction_posture === "manual_action_likely") {
      return "This data source often needs you to use a browser. Automatic syncs will pause until you finish.";
    }
    return "This data source needs sign-in details. A longer interval can reduce sign-in prompts.";
  }
  return null;
}

function ScheduleEditor({
  every,
  isPending,
  jitter,
  onCancel,
  onEveryChange,
  onJitterChange,
  onSave,
  policy,
  rationale,
  recInterval,
}: {
  every: string;
  isPending: boolean;
  jitter: string;
  onCancel: () => void;
  onEveryChange: (v: string) => void;
  onJitterChange: (v: string) => void;
  onSave: () => void;
  policy: RefConnectorSummary["refresh_policy"];
  rationale: string | null | undefined;
  recInterval: string | null;
}) {
  const warning = frictionWarning(policy);
  return (
    <div className="mt-1 flex flex-col gap-3 rounded-md border border-border/80 bg-muted/30 px-3 py-3">
      {warning && (
        <div className="pdpp-caption rounded-control border border-border bg-muted px-3 py-2 text-attention">
          {warning}
          {rationale ? ` ${rationale}` : ""}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1">
          <span className="pdpp-eyebrow text-muted-foreground">
            Every
            {policy?.recommended_interval_seconds ? ` (recommended: ${recInterval})` : ""}
          </span>
          <input
            className="pdpp-caption w-24 rounded border border-border bg-background px-2 py-1 focus:outline-none focus:ring-1 focus:ring-primary"
            onChange={(e) => onEveryChange(e.target.value)}
            placeholder="e.g. 30m"
            type="text"
            value={every}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="pdpp-eyebrow text-muted-foreground">Jitter (optional)</span>
          <input
            className="pdpp-caption w-20 rounded border border-border bg-background px-2 py-1 focus:outline-none focus:ring-1 focus:ring-primary"
            onChange={(e) => onJitterChange(e.target.value)}
            placeholder="e.g. 5m"
            type="text"
            value={jitter}
          />
        </label>
        <div className="flex gap-2">
          <Button tone="filled" disabled={isPending} onClick={onSave}>
            Save
          </Button>
          <Button tone="outlined" disabled={isPending} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    </div>
  );
}
