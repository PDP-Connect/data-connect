// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { notFound, redirect, unstable_rethrow } from "next/navigation";
import { canonicalConnectorKey } from "pdpp-reference-implementation/connection-setup-plan";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { Row } from "../../../components/row.tsx";
import { existingSourcesForConnector } from "../../../components/existing-sources-by-connector.ts";
import { NO_NAME_FALLBACK } from "../../../lib/connection-display-name.ts";
import { readPersonLanguage, readPersonZone } from "../../../history/server-day.ts";
import {
  getConnectionSetupStatus,
  getConnectorSchedule,
  getRunStatus,
  getRunTimeline,
  listAppAccess,
  listConnectorSummaries,
  RefNotFoundError,
  type RefManualStartAdmission,
  RefRequestError,
} from "../../../lib/ref-client.ts";
import { listConnectorManifests } from "../../../lib/rs-client.ts";
import { getArrivedSoFar, getRunProgress } from "../../../lib/run-progress.ts";
import { getCurrentRunAssistance, hasResolvedBrowserSurfaceAssistance } from "../../../lib/run-assistance.ts";
import { extractKnownGapsFromEventData } from "../../../lib/run-gaps.ts";
import { isTotalRecordsAuthoritative } from "../../../lib/total-records-label.ts";
import { findFolderSource, loadOptionalExtra } from "../../../lib/saved-extra.ts";
import { readServerData } from "../../../lib/server-read.ts";
import { resumeConnectionAction } from "../../../sources/[connector]/actions.ts";
import { folderLinkWords } from "../../../sources/add/connect-copy.ts";
import { dataHome } from "../../../sources/add/data-home.ts";
import { type RunNowResult, runConnectorNowAction } from "../../../sources/actions.ts";
import { findManifestForConnectorId } from "../../../sources/lib/relationships.ts";
import { getCollectionTerminalEvent } from "../../../syncs/[runId]/collected-kinds.ts";
import { mapRunHandleStatusToDisplay } from "../../../syncs/[runId]/run-terminal-status.ts";
import { flowPreview, flowPreviewState, previewFacts, previewStatus } from "../../flow-preview.ts";
import { firstSyncWords as words } from "../../../lib/source-status-words.ts";
import { personMayChangeInstall } from "../../../settings/owner-sessions-data.ts";
import { LaunchAtLoginOffer } from "../../../settings/launch-at-login-offer.tsx";
import { hasValidDesktopWindowProofCookie } from "../../../lib/owner-credential-client.ts";
import { flatConnectorError } from "../../../lib/sync-cause.ts";
import { refErrorCode } from "../../../lib/static-secret-refusal.ts";
import { resultHref, sourceRecordsHref } from "./connect-status-links.ts";
import { isRetryableAttempt, resolveConnectionSetupPolling } from "./connect-status-poll.ts";
import { ConnectionStatusPoller } from "./connection-status-poller.tsx";
import { DeleteUnfinishedSetup } from "./delete-unfinished-setup.tsx";
import { FirstSyncBody } from "./first-sync-body.tsx";
import { type FirstSyncFacts, firstSyncOutcome, getCopiedKinds, mayOfferRetry, scheduleReadApplies, unavailableResult } from "./first-sync-outcome.ts";
import { appsThatRead } from "./no-app-connected.ts";
import { setupStatusName } from "./setup-status-name.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";

export const dynamic = "force-dynamic";

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function readResult<T>(read: Promise<T>, isUnavailable?: (error: RefRequestError) => boolean) {
  return readServerData(read, (error) => error instanceof RefRequestError &&
    (error.status >= 500 || isUnavailable?.(error) === true));
}

async function hasRetainedRecords(connectionId: string): Promise<boolean> {
  const read = await readResult(listConnectorSummaries({ connectionRouteId: connectionId, profile: "retained_count_summary" }));
  const row = read.available ? read.data.data.find((record) => record.connection_id === connectionId) : undefined;
  return Boolean(row && isTotalRecordsAuthoritative(row.total_records_state) && row.total_records > 0);
}

/**
 * The server's answer to "would a manual start be admitted now?" for this connection, from the same summary the source
 * page and the list read. `null` when it could not be read or the server gave none: unknown, and no retry is offered
 * on it. The caller passes `undefined` (not this) for an outcome that offers no retry.
 */
async function readManualStart(connectionId: string): Promise<RefManualStartAdmission | null> {
  const read = await readResult(listConnectorSummaries({ connectionRouteId: connectionId }));
  if (!read.available) return null;
  return read.data.data.find((record) => record.connection_id === connectionId)?.manual_start ?? null;
}

/** The registrations, or null when the server could not give them. */
async function readRegistrations() {
  const read = await readResult(listAppAccess());
  return read.available ? read.data.data : null;
}

async function readFacts(
  status: Awaited<ReturnType<typeof getConnectionSetupStatus>>,
  requestedRunId?: string,
): Promise<FirstSyncFacts & {
  scheduleUnavailable: boolean;
  pollEvidence: Parameters<typeof resolveConnectionSetupPolling>[0];
}> {
  const runId = status.run?.run_id;
  const selectedRunId = !requestedRunId || requestedRunId === runId ? runId : undefined;
  // The schedule endpoint only accepts active connections. A draft can already be syncing.
  const scheduleReadPromise = scheduleReadApplies(status)
    ? readResult(
      getConnectorSchedule(status.connector_id, { connectorInstanceId: status.connection_id }),
      // The connection can be paused or disconnected after the setup status was read.
      (error) => error.status === 400 &&
        refErrorCode(error.bodyText) === "connector_instance_inactive",
    )
    : Promise.resolve({ available: true as const, data: undefined });
  // Same read the data source's own page makes. A failed read stays unknown
  // (undefined); the server having no schedule is null, which the list calls "Manual".
  const [timelineRead, scheduleRead, runStatusRead] = await Promise.all([
    readResult(selectedRunId ? getRunTimeline(selectedRunId, { newest: true }) : Promise.resolve(null), (error) => error.status === 404),
    scheduleReadPromise,
    readResult(selectedRunId ? getRunStatus(selectedRunId) : Promise.resolve(null), (error) => error.status === 404),
  ]);
  const timeline = timelineRead.available ? timelineRead.data : null;
  const runStatus = runStatusRead.available ? runStatusRead.data : null;
  const events = timeline?.events ?? [];
  const timelineComplete = Boolean(timeline && !timeline.truncated && !timeline.next_cursor);
  const terminal = getCollectionTerminalEvent(events);
  const assistance = terminal || runStatus?.completed_at ? null : getCurrentRunAssistance(events);
  let pendingSignIn: FirstSyncFacts["pendingSignIn"];
  if (assistance?.kind === "credentials") {
    pendingSignIn = "credentials";
  } else if (assistance && assistance.ownerAction !== "none") {
    pendingSignIn = "browser";
  } else if (timelineComplete) {
    pendingSignIn = null;
  }
  const { gaps, summary } = extractKnownGapsFromEventData(runStatus?.known_gaps === undefined ? terminal?.data : runStatus);
  // A cancelled or timed-out request does not confirm that the person signed in.
  const signInEvents = events.filter((event) =>
    event.event_type !== "run.assistance_cancelled" &&
    event.event_type !== "run.assistance_timed_out" &&
    event.event_type !== "run.assistance_escalated" &&
    (event.event_type !== "run.interaction_completed" || event.status === "success")
  );
  return {
    kinds: getCopiedKinds(events, terminal),
    arrivedSoFar: terminal ? null : getArrivedSoFar(events, timelineComplete),
    runProgress: terminal ? null : getRunProgress(events, timelineComplete, Date.now()),
    onThisComputer: dataHome() === "desktop",
    startedAt: runStatus?.started_at ?? null,
    schedule: scheduleRead.available ? scheduleRead.data : undefined,
    scheduleUnavailable: !scheduleRead.available,
    gaps,
    gapsTruncated: summary?.truncated === true,
    failureReason: runStatus?.terminal_reason ?? runStatus?.failure?.reason,
    // The end of the timeline can be missing when its read failed; the run itself then still says why it stopped.
    connectorError: flatConnectorError(terminal?.data) ?? flatConnectorError(runStatus?.failure),
    runStatus: runStatus?.status,
    timelineTerminalStatus: typeof timeline?.terminal_status === "string" ? timeline.terminal_status : undefined,
    signedIn: hasResolvedBrowserSurfaceAssistance(signInEvents),
    pendingSignIn,
    recordOutcomes: runStatus?.record_outcomes,
    recordsEmitted: terminal?.event_type === "run.completed" && typeof terminal.data.records_emitted === "number"
      ? terminal.data.records_emitted
      : null,
    copyingStarted: events.some((event) => event.event_type === "run.batch_ingested"),
    pollEvidence: {
      setupRunId: runId,
      snapshotStatus: runStatus?.status ?? status.run?.status,
      snapshotFinished: Boolean(runStatus?.completed_at || status.run?.finished_at ||
        mapRunHandleStatusToDisplay(runStatus?.status ?? null)),
      timelineTerminalStatus: typeof timeline?.terminal_status === "string" ? timeline.terminal_status : undefined,
      hasTerminalEvent: Boolean(terminal),
      truncated: Boolean(timeline?.truncated || timeline?.next_cursor),
      runningStatusConfirmed: Boolean(runStatus?.started_at && !runStatus.completed_at &&
        !isRetryableAttempt(runStatus.status) && !mapRunHandleStatusToDisplay(runStatus.status)),
      runReadsUnavailable: !runStatusRead.available,
    },
    timelineComplete,
    // A timeline that could not be read says nothing.
    onlyNewestEvents: Boolean(timeline) && !timelineComplete,
    resultUnavailable: !(timelineRead.available && runStatusRead.available),
  };
}

export default async function ConnectionSetupStatusPage({
  params,
  searchParams,
}: {
  params: Promise<{ connectionId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { connectionId: rawConnectionId } = await params;
  const connectionId = decodeURIComponent(rawConnectionId);
  const query = await searchParams;
  const runId = firstValue(query.run_id);
  const preview = flowPreviewState("status", { _preview: firstValue(query._preview), _state: firstValue(query._state) });
  if (preview) {
    return (
      <RecordroomShellWithPalette>
        <FirstSyncBody
          connectionId={flowPreview.connectionId}
          connectorId={flowPreview.connector.connectorId}
          name={flowPreview.connector.displayName}
          outcome={firstSyncOutcome(previewStatus(preview), flowPreview.connector.displayName, previewFacts(preview))}
          preview
          resumeAction={resumeConnectionAction}
        />
      </RecordroomShellWithPalette>
    );
  }

  const statusRead = await readResult(getConnectionSetupStatus(connectionId, runId ?? null)).catch((err) => {
    if (err instanceof RefNotFoundError) {
      notFound();
    }
    throw err;
  });
  if (!statusRead.available) {
    const open = await hasRetainedRecords(connectionId)
      ? { href: sourceRecordsHref({ connection_id: connectionId }), label: words.openRecords }
      : undefined;
    return (
      <RecordroomShellWithPalette>
        <ConnectionStatusPoller key={runId ?? connectionId} decision={{ enabled: true, ended: false, unavailable: true }} />
        <FirstSyncBody
          connectionId={connectionId}
          name={NO_NAME_FALLBACK}
          outcome={unavailableResult(resultHref(connectionId, runId), open)}
          resumeAction={resumeConnectionAction}
        />
      </RecordroomShellWithPalette>
    );
  }

  const status = statusRead.data;
  const [manifestRead, facts] = await Promise.all([readResult(listConnectorManifests()), readFacts(status, runId)]);
  const manifest = manifestRead.available ? findManifestForConnectorId(manifestRead.data, status.connector_id) : undefined;
  const shouldCheckRetained = !(facts.kinds || status.running) &&
    (facts.resultUnavailable || ["active", "paused", "revoked"].includes(status.status));
  // Only an outcome that may offer a retry needs to know whether the server would admit one.
  const mayOfferRetryNow = mayOfferRetry(status);
  const [nameRead, retained, apps, manualStart, extra] = await Promise.all([
    readResult(setupStatusName(status, manifest?.display_name, existingSourcesForConnector)),
    shouldCheckRetained && (!runId || runId === status.run?.run_id) ? hasRetainedRecords(status.connection_id) : false,
    // Only an outcome that hands over records needs to know whether an app is waiting for them.
    facts.kinds?.length || facts.arrivedSoFar?.length ? appsThatRead(readRegistrations, status.connection_id) : null,
    mayOfferRetryNow ? readManualStart(status.connection_id) : undefined,
    // A first import stays on this page, so the folder that goes with it is linked from here too.
    findFolderSource(status.connection_id).then((source) => loadOptionalExtra(manifest, status.connector_id, status.connection_id, source)),
  ]);
  const name = nameRead.available ? nameRead.data : NO_NAME_FALLBACK;
  const serviceName = manifest?.display_name?.trim() || name;
  const mayChangeInstall = await personMayChangeInstall();
  const outcome = firstSyncOutcome(status, serviceName, {
    ...facts,
    manualStart,
    viewerMayUpdate: mayChangeInstall,
    now: new Date(),
    language: await readPersonLanguage(),
    zone: await readPersonZone(),
    hasRetainedRecords: retained,
    apps,
    streams: manifest?.streams as FirstSyncFacts["streams"],
  }, runId);
  // Only an admin in the desktop app's own window can change how this computer starts DataConnect.
  const asksLaunchAtLogin = outcome.syncsWhileRunning === true && mayChangeInstall && (await hasValidDesktopWindowProofCookie());
  const decision = resolveConnectionSetupPolling({ ...facts.pollEvidence, requestedRunId: runId }, outcome.kind, status);
  const { connection_id: accountId, connector_id: connectorId } = status;
  async function retryAction() {
    "use server";
    let result: RunNowResult | null = null;
    try {
      result = await runConnectorNowAction(connectorId, accountId);
    } catch (error) {
      unstable_rethrow(error);
    }
    if (result && (result.ok || result.reason === "already_running")) {
      redirect(resultHref(accountId, result.run_id));
    }
    redirect(resultHref(accountId, runId, { retryFailed: true }));
  }

  return (
    <RecordroomShellWithPalette>
      <ConnectionStatusPoller key={runId ?? connectionId} decision={decision} />
      {facts.scheduleUnavailable && !facts.resultUnavailable ? (
        <p role="alert">Couldn’t load all sync details. <TryAgain /></p>
      ) : null}
      <FirstSyncBody
        connectionId={accountId}
        connectorId={connectorId}
        icon={manifest?.icon}
        name={name}
        outcome={outcome}
        resumeAction={resumeConnectionAction}
        retryAction={retryAction}
        retryFailed={firstValue(query.retry) === "failed"}
        afterNote={asksLaunchAtLogin ? <LaunchAtLoginOffer /> : null}
        below={<>
          {extra?.folder ? <Row href={`/connect/static-secret/${encodeURIComponent(canonicalConnectorKey(connectorId))}?connection_id=${encodeURIComponent(accountId)}&import_step=folder`} name={extra.folder.label} second={folderLinkWords(extra.folder)} /> : null}
          <DeleteUnfinishedSetup holdsRecords={Boolean(outcome.collected?.length)} name={name} serviceName={serviceName} status={status} />
        </>}
      />
    </RecordroomShellWithPalette>
  );
}
