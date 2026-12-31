import { countForm, countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import { formatBytes } from "../add/connect-copy.ts";
import { NEEDS_YOU, recordsKept } from "@pdpp/display/standing-words";
import { isActiveOrRawRunStatus, isDetailStoppedRunStatus, isFailedRunStatus, isFinishedRunStatus, isWaitingForPersonRunStatus } from "@pdpp/display/run-status";
import { selectNewestRecords } from "./newest-records.ts";
import { BROWSER_SESSION_CONNECTION_PARAM } from "../../connect/browser-session/browser-session-query.ts";
import { navTrail } from "../../components/navigation-trail.ts";
import { personDate, type PersonZone } from "../../history/day-cut.ts";
import { collectorDeviceName, extraCopy } from "../add/connect-copy.ts";
import { LAST_SYNCED_LABEL } from "../sources-copy.ts";
import { recordDateLabel, sourceDateLabel } from "./source-dates.ts";
import { PendingButton } from "../../components/pending-button.tsx";
import { streamFeedRole, type FeedStream } from "@pdpp/connector-protocol";

import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { readServerData } from "../../lib/server-read.ts";
import { StateMark } from "../../components/state-mark.tsx";
import { RecordRow, RecordRunRow, recordRunMemberIds } from "../../components/record-row.tsx";
import { RecordRunOpenScope } from "../../components/record-run-disclosure.tsx";
import { groupDateFallbackRuns, isMixedFeedRow } from "../../explore/explore-presentation.ts";
import { recordTimeValue } from "../../explore/record-calendar-day.ts";
import { readPersonDateSettings, readPersonOffset } from "../../history/server-day.ts";
import type { PersonDateSettings } from "../../history/person-date-context.tsx";
import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { buttonClass } from "../../components/button.tsx";
import { emptyKindsLine, kindPlacement, sourceHasNoRecords, sourceKindLine } from "../../lib/source-kind-line.ts";
import { sourceHoldsNoRecords, sourceRecordCount, sourceStaleRecordCountLabel } from "../../lib/source-record-count.ts";
import { sourceRecordLabel } from "../../lib/source-record-label.ts";
import { presentSourceApps, readSourceApps, SourceAppRows, SourceApps, sourceRemovalAppNames } from "./source-apps.tsx";
import { groupGrantAccessByApp } from "../../apps/app-access.ts";
import { buildAppPractice } from "../../apps/app-practice.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RunDetailPoller } from "../../syncs/[runId]/run-detail-poller.tsx";
import type { StreamManifestEntry } from "@pdpp/display";
import {
  formatConnectorKeyForDisplay,
  formatRelative,
  isArchivedSource,
  isFallbackConnectionLabel,
  isSetupFailedSource,
} from "@pdpp/display";
import { archivedSourceName, dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import { StopCopying } from "../../connect/status/[connectionId]/stop-copying.tsx";
import { lastSuccessfulSync, overdueScheduleSentence, sourceHasSynced } from "../../lib/schedule-words.ts";
import { connectionsThatAlwaysWait } from "../../schedules/owner-waits.ts";
import { WaitRecommendation } from "../../schedules/wait-recommendation.tsx";
import { scheduleSentence } from "../../connect/status/[connectionId]/first-sync-outcome.ts";
import { listConnectionsByConnector } from "../../lib/ref-client.ts";
import { CopyButton } from "@pdpp/operator-ui/components/copy-button";
import { Callout, DataList, Section } from "@pdpp/operator-ui/components/primitives";
import { ThingPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { buildBreakdownLabel } from "@pdpp/operator-ui/lib/source-storage";
import { formatTotalRecordsLabel, isTotalRecordsAuthoritative } from "../../lib/total-records-label.ts";
import { formatStorageBytes } from "@pdpp/operator-ui/lib/storage-footprint";
import Link from "next/link";
import { Suspense } from "react";
import type { ReactNode } from "react";
import { unstable_rethrow, notFound, redirect } from "next/navigation";
import {
  canonicalConnectorKey,
  manualUploadSetupFromManifest,
  staticSecretCredentialCaptureFromManifest,
} from "pdpp-reference-implementation/connection-setup-plan";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ServerUnreachable } from "../../components/server-unreachable.tsx";
import {
  formatStreamCollectionFacts,
  indexCollectionReportByStream,
  runStatusWithCollectionReportGaps,
  type StreamCollectionFacts,
} from "../../lib/collection-report.ts";
import { ConnectionConfigHttpError, getConnectionConfig, listConnectionConfigRevisions } from "../../lib/connection-config-client.ts";
import {
  type AutoPausedBanner,
  deriveAutoPausedBanner,
  derivePrimaryRowAction,
  type PrimaryRowAction,
} from "../../lib/connection-evidence.ts";
import { isBrowserSessionBoundConnection } from "../../lib/connection-modality.ts";
import { CONNECTOR_INSTALL_INVALID_CODE, connectorInstallKey, isConnectorNotInstalled } from "../../lib/connector-implementation.ts";
import { connectorRunSummaryId, isActiveConnectorRunSummaryStatus } from "../../lib/connector-run-summary-status.ts";
import { getReferencePublicOrigin, ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { isRevokedConnection } from "../../lib/records-list-classification.ts";
import {
  type DeviceSourceInstance,
  getConnectorSchedule,
  listDeviceExporterSourceInstances,
  listDeviceExporters,
  type RefAcquisitionBatchSummary,
  type RefAcquisitionCoverageSummary,
  type RefCollectionReportEntry,
  type RefConnectionHealthSnapshot,
  type RefConnectorRunSummary,
  type RefConnectorSummary,
  type RefCoverageAsOf,
  type RefCoverageHorizon,
  type RefRenderedVerdict,
  type RefRequiredAction,
  type RefSchedule,
  type RunSummary,
} from "../../lib/ref-client.ts";
import {
  type ConnectorManifest,
  type ConnectorOverview,
  listConnectorManifests,
  type StreamSummary,
} from "../../lib/rs-client.ts";
import {
  isSetupInProgressConnector,
  projectSourceActionability,
  type SourceStreamOwnerActionAvailability,
} from "../../lib/source-actionability.ts";
import { gapReasonSentence, gapSentence } from "../../lib/gap-reason-sentence.ts";
import { gapDetailSentences, leftOutLine, shareKindsSaid } from "../../lib/not-copied-words.ts";
import { setAsideGaps } from "../../lib/run-gaps.ts";
import { DEVICE_STEPS_LABEL, FINISH_THE_STEP, UNMEASURED_CAVEAT, type SourceStatusAction, activePendingCodeRunId, canOfferSyncNow, canStartSync as sourceCanStartSync, manifestCredentialKind, scheduleArmed, sourceAnswer, sourceStateSentence, sourceStatusWords, sourceNeverConnected, stopNeedsUpdate, unrecognisedStopReason } from "../../lib/source-status-words.ts";
import { PendingRunCode } from "../../syncs/[runId]/pending-run-code.tsx";
import { resolveSyncCause } from "../../lib/sync-cause.ts";
import { connectorInstanceIdForConnection } from "../connection-id.ts";
import { resolveConnectionForRecordsRoute } from "../connection-route.ts";
import { findManifestForConnectorId } from "../lib/relationships.ts";
import { readConnectorUpdates } from "../connector-updates-read.ts";
import { readAddSourceCatalog } from "../add/add-source-catalog-read.ts";
import { earlyConnectorNotice } from "../../lib/source-setup-development.ts";
import { readUpdateReadyFor } from "../update-ready-for.ts";
import { readSourceDefinition } from "./source-definition.ts";
import { definitionOriginNote } from "../../lib/connector-definition.ts";
import {
  pauseConnectionAction,
  reactivateConnectionAction,
  resumeConnectionAction,
  resumeSetupConnectionAction,
} from "./actions.ts";
import { acknowledgeConnectionLossAction, confirmCoverageHorizonAction } from "./confirmation-actions.ts";
import { RequestedDeletionsAnswer } from "./requested-deletions-answer.tsx";
import type { ConfigRevisionWire, ConnectionConfigWire } from "./connection-config-view-model.ts";
import { ConnectionConfiguration, ConnectionSettingsHistory } from "./connection-configuration.tsx";
import { proposedBy } from "./connection-config-view-model.ts";
import { hasOutdatedCollector, keptKinds, keptKindsProposal, leftOutBy } from "./kept-kinds.ts";
import { WhatToKeep } from "./what-to-keep.tsx";
import { FolderExportHelp } from "../add/folder-export-help.tsx";
import { folderExportHelpFromManifest } from "../../lib/connection-catalog.ts";
import { ConnectionConfirmation } from "./connection-confirmation.tsx";
import { DeviceSteps } from "./device-steps.tsx";
import { ConnectionDangerZone } from "./connection-danger-zone.tsx";
import { ConnectionDeviceRecoverySteps, ConnectionDiagnostics, ConnectionRecoverySummary, historyImportSentence, unfinishedHistorySentence } from "./connection-diagnostics.tsx";
import { ConnectorInstallPrompt } from "./connector-install-prompt.tsx";
import { AddAnotherAccount } from "./add-another-account.tsx";
import { RenameConnection } from "./rename-connection.tsx";
import { updateMayFixLastSync } from "../../lib/source-update-offer.ts";
import { sourceHeaderLines, sourceOwnName } from "./source-header-lines.ts";
import { SourceStateSentenceText } from "./source-state-sentence.tsx";
import { StreamCollectionFactsLine } from "./stream-collection-facts.tsx";
import { extraActionWords } from "../../lib/credential-setup-kind.ts";
import { savedSecretNoun, savedSecretUpdateLabel } from "../../lib/saved-secret-words.ts";
import { loadOptionalExtra } from "../../lib/saved-extra.ts";
import { SyncAgain } from "./sync-again-button.tsx";
import { SyncNowButton } from "./sync-now-button.tsx";
import { SourceUpdateSlot, type SourceUpdateModel } from "./source-update-section.tsx";
import { personMayChangeInstall } from "../../settings/owner-sessions-data.ts";
import { buildSourceUpdateModel } from "./source-update-view-model.ts";
import { buildDemoSourceUpdate } from "./source-detail-demo-data.ts";
import { connectionDisplayName, connectionPresentationNames, sourceAccountLabels } from "../../lib/connection-display-name.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
import { BoundedLoading } from "../../components/bounded-loading.tsx";



function addSourceHrefForConnector(connectorId: string): string {
  return `/data-sources/add?source_q=${encodeURIComponent(connectorId)}`;
}

/**
 * Build the "Update credential" / "Repair" href for an existing static-secret
 * connection. Reuses the same setup form in replace-credential mode, preserving
 * connection_id, records, history, and schedule.
 */
function updateCredentialHref(connectorId: string, connectionId: string): string {
  const key = canonicalConnectorKey(connectorId);
  const params = new URLSearchParams({ connection_id: connectionId });
  return `/connect/static-secret/${encodeURIComponent(key)}?${params.toString()}`;
}

/**
 * Build the "Reconnect" href for a browser-bound connection that needs
 * re-authentication. Uses the browser-session connect page in repair mode
 * (?connection_id=<existing>), so the owner's records, history, and schedule
 * are preserved (Plaid update-mode equivalent).
 */
function browserSessionReconnectHref(connectorId: string, connectionId: string): string {
  const key = canonicalConnectorKey(connectorId);
  const params = new URLSearchParams({ [BROWSER_SESSION_CONNECTION_PARAM]: connectionId });
  return `/connect/browser-session/${encodeURIComponent(key)}?${params.toString()}`;
}

function manualUploadHrefForConnection(
  connectorId: string,
  connectionId: string,
  manifest: ConnectorManifest
): string | null {
  const setup = manualUploadSetupFromManifest(manifest);
  if (!setup?.importDirEnvVar) {
    return null;
  }
  const connectorKey = canonicalConnectorKey(connectorId);
  const params = new URLSearchParams({ connection_id: connectionId });
  return `/connect/manual-upload/${encodeURIComponent(connectorKey)}?${params.toString()}`;
}

const NEWEST_RECORDS_SAMPLE = 12;
const NEWEST_RECORDS_SHOWN = 3;

export interface ConnectorPageModel {
  newestRecords?: ExplorerFeedEntry[];
  newestRecordsFailed?: boolean;
  configurationUnavailable?: boolean;
  activeRunId: string | null;
  initialDialog?: "reset" | "disconnect" | "delete";
  otherAccounts?: { connectionId: string; displayName: string }[];
  /** Present only when the model can prove the full live account count. */
  completeAccountCount?: number;
  /**
   * Per-stream collection facts derived from the connection summary's
   * `collection_report`, keyed by stream name. Empty when the reference did not
   * return a report (a reference predating
   * `define-connector-progress-evidence-contract`), so the Streams section
   * renders exactly as before in that case.
   */
  collectionFactsByStream: Map<string, StreamCollectionFacts>;
  collectionOwnerActionByStream: SourceStreamOwnerActionAvailability;
  /** The attributed revision ledger, for the history timeline. */
  configRevisions: ConfigRevisionWire[];
  /**
   * The connection's live configuration read (active revision, options schema,
   * and the base a later propose must echo). `null` when the read failed — the
   * configuration panel then says so instead of the page failing.
   */
  configuration: ConnectionConfigWire | null;
  connectionHealth: RefConnectionHealthSnapshot | null;
  connectionId: string;
  /**
   * The owner-set `display_name` to seed the rename field, or "" when the
   * current label is a fallback (bare connector type / registry URL) so the
   * operator starts blank instead of re-typing a meaningless default.
   */
  connectionLabelSeed: string;
  connectionPrimaryAction: RefRequiredAction | null;
  connectionRenderedVerdict: RefRenderedVerdict | null;
  connectorId: string;
  /** Bare key the owner install route accepts for this source's connector. */
  connectorInstallKey: string;
  connectorInstanceId: string | null;
  /**
   * True when the reference reports no implementation to run this connector
   * (`connector_implementation.state: "not_installed"`). The page then says so
   * up front and offers Install, instead of letting Sync fail.
   */
  connectorNotInstalled: boolean;
  /** The run the connection's local coverage describes; `null` when none backs it. */
  coverageAsOf: RefCoverageAsOf | null;
  /** Current durable horizon disclosures from the reference owner projection. */
  coverageHorizons: readonly RefCoverageHorizon[];
  accountDeviceLabels: string[];
  deviceLabels: string[];
  displayName: string;
  headerCount: string;
  /** Latest-run structured gap evidence; never derived from rendered copy. */
  latestKnownGaps: readonly unknown[] | null | undefined;
  manifest: ConnectorManifest;
  registeredKeys?: readonly string[];
  manualUploadHref: string | null;
  /** An optional extra this source can save (never a sign-in), and whether it has. */
  optionalExtra?: Awaited<ReturnType<typeof loadOptionalExtra>>;
  overview: ConnectorOverview;
  /** Public reference origin, for resolving `<provider-url>` in remediation
   *  command templates. `null` when unavailable → command fails closed. */
  providerOrigin: string | null;
  recentRuns: RunSummary[];
  /**
   * Retained payload for this connection, already computed onto `overview`
   * (`retainedBytes` / `totalRetainedBytes`) and previously discarded. `null`
   * when the retained-bytes evidence is unobserved/stale/failed — the header
   * then omits the size rather than fabricating a `0 B`.
   */
  retainedStorage: { breakdown: string | null; total: string } | null;
  schedule: RefSchedule | null;
  scheduleError: string | null;
  setupFailed: boolean;
  /** Connection-scoped source-binding kind for binding-first repair routing. */
  sourceBindingKind: string | null;
  sourceInstances: DeviceSourceInstance[];
  sourceInstancesError: string | null;
  source: RefConnectorSummary;
  streams: StreamSummary[];
  totalRecords: number;
}

function toConnectorRunRef(summary: RefConnectorRunSummary | null) {
  const runId = connectorRunSummaryId(summary?.run_id);
  if (!(summary && runId)) {
    return null;
  }
  return {
    event_count: summary.event_count,
    failure_reason: summary.failure_reason,
    first_at: summary.first_at,
    known_gaps: summary.known_gaps ?? [],
    last_at: summary.last_at,
    run_id: runId,
    status: summary.status,
  };
}

function toRunSummaryForConnection(
  connectorId: string,
  connectionId: string,
  summary: RefConnectorRunSummary | null,
  collectionReport: readonly RefCollectionReportEntry[] | null | undefined
): RunSummary | null {
  if (!summary) {
    return null;
  }
  const runId = connectorRunSummaryId(summary.run_id);
  if (!runId) {
    return null;
  }
  const status = runStatusWithCollectionReportGaps(summary.status, collectionReport, summary.known_gaps);
  return {
    connection_id: connectionId,
    connector_id: connectorId,
    connector_instance_id: connectionId,
    event_count: summary.event_count,
    failure_reason: summary.failure_reason,
    first_at: summary.first_at,
    grant_id: null,
    kinds: [],
    last_at: summary.last_at,
    needs_input: false,
    object: "run_summary",
    run_id: runId,
    status,
  };
}

/** Exported for the test that gives the last run and the last successful run different ids. */
export { connectionRecentRuns as connectionRecentRunsForTest };
function connectionRecentRuns(summary: RefConnectorSummary): RunSummary[] {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: the receiver here is a genuinely optional/nullable type per its declared interface; tsc rejects removing this guard.
  const reportRunId = summary.last_run?.run_id ?? null;
  const collectionReport = summary.collection_report ?? null;
  const byId = new Map<string, RunSummary>();
  for (const run of [
    toRunSummaryForConnection(summary.connector_id, summary.connection_id, summary.last_run, collectionReport),
    toRunSummaryForConnection(
      summary.connector_id,
      summary.connection_id,
      summary.last_successful_run,
      summary.last_successful_run?.run_id === reportRunId ? collectionReport : null
    ),
  ]) {
    if (run) {
      byId.set(run.run_id, run);
    }
  }
  return Array.from(byId.values()).sort((a, b) => Date.parse(b.last_at) - Date.parse(a.last_at));
}

function toConnectorOverview(summary: RefConnectorSummary, streams: StreamSummary[]): ConnectorOverview {
  const recordsState = sourceRecordCount(summary).state;
  const lastRun = toConnectorRunRef(summary.last_run);
  const lastSuccessfulRun = toConnectorRunRef(summary.last_successful_run);
  return {
    acquisitionCoverage: summary.acquisition_coverage ?? null,
    collectionReport: summary.collection_report ?? null,
    connectionHealth: summary.connection_health,
    connectionId: summary.connection_id,
    connectionStatus: summary.status ?? null,
    connector: {
      connector_id: summary.connector_id,
      display_name: summary.display_name,
      name: summary.connector_display_name ?? summary.display_name,
      streams: summary.streams.map((name) => ({ name })),
    },
    connectorDisplayName: summary.connector_display_name,
    connectorInstanceId: summary.connector_instance_id ?? summary.connection_id,
    // biome-ignore lint/suspicious/noEqualsToNull: The source-shape regression test requires a nullish guard before reading the durable run status.
    isRunning: lastRun != null && isActiveConnectorRunSummaryStatus(lastRun.status),
    lastRun,
    lastSuccessfulRun,
    localDeviceProgress: summary.local_device_progress ?? null,
    retainedBytes: summary.retained_bytes ?? null,
    revokedAt: summary.revoked_at ?? null,
    streamCount: summary.stream_count,
    streams,
    totalRecords: summary.total_records,
    totalRecordsState: isTotalRecordsAuthoritative(recordsState) ? summary.total_records_state : recordsState,
    totalRetainedBytes: summary.total_retained_bytes,
  };
}

function gapStreamNames(gap: unknown): string[] {
  if (typeof gap === "string") {
    return [gap];
  }
  if (!gap || typeof gap !== "object" || Array.isArray(gap)) {
    return [];
  }
  const row = gap as Record<string, unknown>;
  const scope = row.scope && typeof row.scope === "object" && !Array.isArray(row.scope) ? row.scope : null;
  return [row.stream, row.stream_id, row.parent_stream, scope && (scope as Record<string, unknown>).stream].filter(
    (candidate): candidate is string => typeof candidate === "string"
  );
}

function streamsFromConnectorSummary(summary: RefConnectorSummary): StreamSummary[] {
  const recordsByStream = new Map((summary.stream_records ?? []).map((record) => [record.stream, record]));
  const orderedNames = new Set<string>();
  const streams: StreamSummary[] = [];

  const pushStream = (name: string) => {
    if (orderedNames.has(name)) {
      return;
    }
    orderedNames.add(name);
    const record = recordsByStream.get(name);
    streams.push({
      count_state: record?.count_state,
      declaration_state: record?.declaration_state,
      last_updated: record?.last_updated ?? null,
      name,
      object: "stream",
      // An absent retained-size row is NOT zero: the server synthesizes
      // exact-zero rows whenever the retained-size projection is proven
      // fresh/clean, so absence means the count is currently unreliable.
      // A present row's own `record_count` can ALSO genuinely be `null`
      // (count_state: "unobserved"/"stale"/"unknown") — never coerced to a
      // fabricated 0 either.
      record_count: record ? record.record_count : null,
      retained_record_count: record?.retained_record_count,
    });
  };

  const pushGapStreams = (gaps: readonly unknown[] | null | undefined) => {
    for (const gap of gaps ?? []) {
      for (const name of gapStreamNames(gap)) {
        pushStream(name);
      }
    }
  };

  // Preserve manifest/source order for known streams, then append live-only
  // streams from the retained-size projection. Local collectors can retain
  // streams before the committed manifest catches up; hiding those rows makes
  // the owner think records disappeared.
  for (const name of summary.streams) {
    pushStream(name);
  }
  for (const record of summary.stream_records ?? []) {
    pushStream(record.stream);
  }
  // Collection facts include streams that were observed without a retained row;
  // the rendered verdict includes server-classified gap streams even when the
  // latest run did not retain a count row. Keep both evidence paths visible.
  for (const entry of summary.collection_report ?? []) {
    pushStream(entry.stream);
  }
  for (const entry of summary.rendered_verdict?.streams ?? []) {
    pushStream(entry.stream_id);
  }
  pushGapStreams(summary.last_run?.known_gaps);
  return streams;
}

export default async function ConnectorPage({
  params,
  searchParams,
}: {
  params: Promise<{ connector: string }>;
  searchParams: Promise<{
    active_run_id?: string;
    connection_id?: string;
    demo?: string;
    error?: string;
    message?: string;
  }>;
}) {
  const { connector } = await params;
  const routeId = decodeURIComponent(connector);
  const sp = await searchParams;

  let model: ConnectorPageModel;
  let addAnotherAccountAction: ReactNode;
  let otherAccounts: ReactNode;
  let newestRecordsSlot: ReactNode;
  const practiceModel = process.env.NODE_ENV !== "production" && sp.demo ? (await import("./source-page-practice.ts")).buildSourcePracticeModel(sp.demo) : null;
  const updateDemo = practiceModel && (sp.demo === "update-ready" || sp.demo === "update-ready-shared") ? buildDemoSourceUpdate(sp.demo === "update-ready-shared") : null;
  if (practiceModel) {
    model = practiceModel;
    if (model.otherAccounts) otherAccounts = <OtherAccountsLine accounts={model.otherAccounts.filter((account) => account.connectionId !== model.connectionId && account.connectionId !== model.connectorInstanceId)} />;
  } else {
    try {
      model = await loadSourcePageModel(routeId, sp.connection_id ?? null);
    } catch (err) {
      if (err instanceof ReferenceServerUnreachableError) {
        return (
          <RecordroomShellWithPalette>
            <ThingPage title="Sources">
              <ServerUnreachable />
            </ThingPage>
          </RecordroomShellWithPalette>
        );
      }
      throw err;
    }
  }

  // Capture the server render instant so the diagnostics recovery panel can arm
  // its stall watchdog against real time. This page is `force-dynamic`, so the
  // instant is fresh on every request.
  const now = new Date().toISOString();
  const [{ language, zone: personZone }, offset] = await Promise.all([readPersonDateSettings(), practiceModel ? 0 : readPersonOffset()]);
  const zone = practiceModel ? 0 : personZone;
  if (!practiceModel) {
    otherAccounts = <Suspense fallback={null}><OtherAccounts formatDate={(date) => personDate(date, zone, language, Date.parse(now))} connectionId={model.connectionId} connectorInstanceId={model.connectorInstanceId} connectorId={model.connectorId} /></Suspense>;
    addAnotherAccountAction = <Suspense fallback={null}><AddAnotherAccount connectorKey={model.connectorId} /></Suspense>;
    const newest = readNewestRecords(model, (date) => personDate(date, zone, language, Date.parse(now)));
    if (hasStoredRecords(model.source)) {
      // This read is the slowest of the page and nothing else here needs it: the rest is drawn first.
      void Promise.allSettled([newest]); // A page that ends before it draws the slot leaves nobody to hear a rejection.
      newestRecordsSlot = (
        <Suspense fallback={<NewestRecordsPending />}>
          <NewestRecordsSlot connectionId={model.connectionId} language={language} now={Date.parse(now)} read={newest} zone={zone} />
        </Suspense>
      );
    } else {
      // Without a stored count, what was read decides whether the page offers the records or says that there are none.
      Object.assign(model, await newest);
    }
  }
  // Updating a data source changes it for everyone on the install, so only a person who may do that sees the control.
  const archived = isArchivedSource(model.source);
  const [viewerCanUpdateConnectors, registration] = practiceModel ? [true, undefined] : await Promise.all([
    personMayChangeInstall(),
    archived ? undefined : readSourceDefinition(model.connectorId, model.registeredKeys),
  ]);
  const updates = practiceModel || archived || !viewerCanUpdateConnectors
    ? undefined
    : buildSourceUpdateModel(
        model.connectorId,
        connectionDisplayName(model.source.display_name, model.source.connector_display_name, model.source.connector_id),
        () => readConnectorUpdates({
          connectorId: model.connectorId,
          exactFamilies: registration?.exactFamilies,
          registrationUnavailable: registration?.registrationUnavailable,
        })
      );
  // Read only when the newest stop needs an update, or the last sync left changed records unsaved:
  // the row's words, its one control, and that notice's link depend on whether one is ready.
  const updateRead = updates && (stopNeedsUpdate(model.source) || (model.source.last_run?.records_not_updated ?? 0) > 0) ? await updates : undefined;
  // A person who may not update is still told when one is ready, by the same rule Home and the list read, so they can ask an admin.
  const updateReady = updates
    ? updateRead === undefined || updateRead === "unavailable" ? undefined : updateRead !== null
    : practiceModel || archived ? undefined : (await readUpdateReadyFor([model.source], () => readAddSourceCatalog({ withAccounts: false, withAutoUpdate: true })))?.(model.connectorId);
  // Said on this page, where the choice to keep the data source is made, and not on every row of a list.
  const originNote = definitionOriginNote(registration?.definition);
  const appsConnectionId = model.connectorInstanceId ?? model.connectionId;
  const practiceApps = practiceModel ? practiceSourceApps(sp.demo, model) : null;
  const sourceApps = practiceApps !== null
    ? Promise.resolve({ scoped: practiceApps, full: [], fullUnknown: false })
    : sourceNeverConnected(model.source) ? Promise.resolve(null) : readSourceApps(appsConnectionId, offset);
  return (
    <ConnectorPageView
      addAnotherAccountAction={addAnotherAccountAction}
      newestRecordsSlot={newestRecordsSlot}
      dangerActiveRunId={sp.active_run_id}
      dangerError={sp.error}
      dangerMessage={sp.message}
      model={model}
      apps={practiceApps !== null ? (
        <SourceAppRows allowed={practiceApps} archived={archived} connectionId={model.connectionId} offset={offset} language={language} />
      ) : (
        <Suspense fallback={null}>
          <SourceApps archived={archived} connectionId={appsConnectionId} rows={sourceApps} offset={offset} language={language} />
        </Suspense>
      )}
      removalAppNames={sourceApps.then(sourceRemovalAppNames)}
      otherAccounts={otherAccounts}
      now={now}
      offset={offset}
      zone={zone}
      language={language}
      updateDemo={updateDemo}
      updates={updates}
      updateReady={updateReady}
      viewerCanUpdateConnectors={viewerCanUpdateConnectors}
      originNote={originNote}
      practiceState={practiceModel ? sp.demo : undefined}
    />
  );
}

function practiceSourceApps(demo: string | undefined, { connectionId, connectorId }: ConnectorPageModel) {
  const registrations = demo === "apps-some" ? buildAppPractice("one").registrations.map((app) => ({
    ...app,
    sources: app.sources.map((row) => ({
      ...row,
      source: { ...row.source, connection_id: connectionId, connector_id: connectorId, id: connectorId },
    })),
  })) : [];
  return presentSourceApps(groupGrantAccessByApp(registrations), connectionId);
}

function isSourceSettingsUnavailable(error: unknown): boolean {
  return error instanceof ConnectionConfigHttpError && error.status === 400 &&
    (error.code === "connector_instance_inactive" || error.code === "connector_invalid");
}

/** The page's data with the optional extra, which the technical page does not show and so does not read. */
export async function loadSourcePageModel(routeId: string, explicitConnectionId?: string | null): Promise<ConnectorPageModel> {
  const model = await loadConnectorPageModel(routeId, explicitConnectionId);
  return { ...model, optionalExtra: await loadOptionalExtra(model.manifest, model.connectorId, model.connectorInstanceId ?? model.connectionId, model.sourceBindingKind) };
}

export async function loadConnectorPageModel(
  routeId: string,
  explicitConnectionId?: string | null
): Promise<ConnectorPageModel> {
  const [summary, manifests] = await Promise.all([
    resolveConnectionForRecordsRoute(routeId, explicitConnectionId),
    listConnectorManifests(),
  ]);
  if (!summary) {
    notFound();
  }
  // A draft connection has no health/coverage/schedule evidence to render on
  // this detail page yet — its one durable status surface is
  // `/connect/status/:id`, which already resolves `draft` for both
  // static-secret and browser-enrollment-shell setup. Redirect here rather
  // than rendering a half-populated page, so direct/bookmarked navigation to
  // a fresh connection's `/sources/:id` lands the owner on the correct
  // "Continue setup" surface instead of a misleading empty detail view. Use
  // the resolved `connection_id`, not the raw route segment: `routeId` may be
  // a connector-key fallback (e.g. `/sources/gmail`), which setup-status does
  // not accept. See fix-pending-connection-discovery design.
  if (isSetupInProgressConnector(summary)) {
    redirect(`/connect/status/${encodeURIComponent(summary.connection_id)}`);
  }

  const connectorId = summary.connector_id;
  const connectionId = summary.connection_id;
  const connectorInstanceId = connectorInstanceIdForConnection(summary);
  const manifest =
    findManifestForConnectorId(manifests, connectorId) ??
    ({
      connector_id: connectorId,
      ...(summary.connector_display_name ? { display_name: summary.connector_display_name } : {}),
      streams: summary.streams.map((name) => ({ name })),
    } satisfies ConnectorManifest);
  // The scoped connector summary already carries the retained-size read-model
  // stream projection. Do not call `/v1/streams` here: for high-volume local
  // sources that endpoint re-aggregates current records and has been measured
  // at ~4.5s on the owner detail route. The detail page is an owner/control
  // surface, so using the owner-only summary read-model is the SLVP construction
  // boundary: one cheap projection read, no duplicate expensive RS metadata read.
  const streams = streamsFromConnectorSummary(summary);
  // `connectorInstanceIdForConnection` already falls back to `connection_id`,
  // so this is the concrete instance selector the config routes resolve.
  const configConnectionId = connectorInstanceId;
  // Settings reads require an active connection. Older summaries may omit the status.
  const canReadConfiguration = (summary.status ?? "active") === "active";
  const [diagnostics, originRead, configRead, revisionsRead] = await Promise.all([
    loadConnectorDiagnostics(connectorId, connectorInstanceId),
    // Resolve the public origin to late-bind `<provider-url>` in remediation
    // command templates. Failure → null → the command fails closed (no broken
    // copy-paste command), never throws and breaks the page.
    readServerData(getReferencePublicOrigin()),
    // Configuration reads join this existing phase rather than adding a serial
    // await — `page-performance.test.ts` pins that shape. Both degrade to null
    // on failure: a connector whose manifest declares a malformed
    // `options_schema` answers 400, and that must cost the owner the
    // configuration panel only, never the health and streams they opened this
    // page for.
    readServerData(canReadConfiguration ? getConnectionConfig(configConnectionId) : Promise.resolve(null), isSourceSettingsUnavailable),
    readServerData(canReadConfiguration ? listConnectionConfigRevisions(configConnectionId) : Promise.resolve([]), isSourceSettingsUnavailable),
  ]);
  const providerOrigin = originRead.available ? originRead.data : null;
  const configurationUnavailable = !configRead.available || !revisionsRead.available;
  const configuration = configRead.available && revisionsRead.available ? configRead.data : null;
  const configRevisions = revisionsRead.available ? revisionsRead.data : [];
  const { schedule } = diagnostics;
  const overview = toConnectorOverview(summary, streams);
  const recentRuns = connectionRecentRuns(summary);
  const latestKnownGaps = summary.last_run?.known_gaps;
  const { totalRecords, totalRecordsState } = overview;
  // Per-stream collection facts from the reference's derived `collection_report`
  // (absent on references predating the field → empty map → Streams section
  // renders unchanged). Indexed by stream name to join with the resource-server
  // stream list below.
  const connectorNotInstalled = isConnectorNotInstalled(summary);
  const collectionFactsByStream = new Map<string, StreamCollectionFacts>();
  for (const [stream, entry] of indexCollectionReportByStream(summary.collection_report)) {
    collectionFactsByStream.set(
      stream,
      formatStreamCollectionFacts(entry, {
        connectorNotInstalled,
        coverageAsOf: summary.coverage_as_of ?? null,
      })
    );
  }
  const actionability = projectSourceActionability(summary);
  const collectionOwnerActionByStream = actionability.ownerActionByStream;
  const displayName = dataSourceServiceName(manifest, connectorId);
  // Source instances surface the device(s) that fed this connection. For
  // filesystem-class collectors (claude-code, codex), the same connector
  // type can be active on multiple devices; without these labels, two
  // claude-code instances are visually indistinguishable.
  const { accountDeviceLabels, deviceLabels } = summarizeSourceInstancesForHeader(diagnostics.sourceInstances);
  const headerCount = formatTotalRecordsLabel(totalRecords, totalRecordsState, "records");
  // The retained payload for this connection was already projected onto the
  // overview and then discarded by every renderer. Surface it in the header.
  // `total_retained_bytes` is `null` whenever the retained-bytes evidence is
  // unobserved/stale/failed, so absence hides the line rather than rendering
  // a fabricated `0 B`. This is a LOGICAL payload size — it is deliberately
  // not compared here against any physical on-disk figure.
  const retainedTotal = overview.totalRetainedBytes;
  const retainedStorage =
    typeof retainedTotal === "number" && Number.isFinite(retainedTotal) && retainedTotal >= 0
      ? { breakdown: buildBreakdownLabel(overview.retainedBytes), total: formatStorageBytes(retainedTotal) }
      : null;
  // Seed the rename field with the owner-set label only. A fallback label
  // (bare connector type / registry URL) seeds blank so the operator names
  // the connection from scratch rather than editing a meaningless default.
  const connectionLabelSeed = isFallbackConnectionLabel({
    connectorId,
    displayName: summary.display_name,
    name: summary.connector_display_name,
  })
    ? ""
    : (summary.display_name ?? "");

  return {
    // A half set-up source has no schedule to name its run, and it can be waiting for a sign-in.
    activeRunId: schedule?.active_run_id ?? (overview.isRunning ? (overview.lastRun?.run_id ?? null) : null),
    configRevisions,
    configurationUnavailable,
    configuration,
    collectionFactsByStream,
    collectionOwnerActionByStream,
    connectionHealth: summary.connection_health ?? null,
    connectionId,
    connectionLabelSeed,
    connectionPrimaryAction: actionability.primaryAction,
    connectionRenderedVerdict: summary.rendered_verdict ?? null,
    connectorId,
    connectorInstallKey: connectorInstallKey(summary),
    connectorInstanceId,
    connectorNotInstalled,
    coverageAsOf: summary.coverage_as_of ?? null,
    coverageHorizons: summary.coverage_horizons ?? [],
    accountDeviceLabels,
    deviceLabels,
    displayName,
    headerCount,
    latestKnownGaps,
    manifest,
    registeredKeys: manifests.map((entry) => entry.connector_key ?? entry.connector_id),
    manualUploadHref: manualUploadHrefForConnection(connectorId, connectionId, manifest),
    overview,
    providerOrigin,
    recentRuns,
    retainedStorage,
    // Connection-scoped binding kind, so repair routing is binding-first (a
    // browser-session connection reconnects its session, not a static secret).
    sourceBindingKind: summary.source_binding_kind ?? null,
    source: summary,
    setupFailed: isSetupFailedSource(summary),
    streams,
    totalRecords,
    ...diagnostics,
  };
}

async function loadConnectorDiagnostics(
  connectorId: string,
  connectorInstanceId: string | null
): Promise<{
  schedule: RefSchedule | null;
  scheduleError: string | null;
  sourceInstances: DeviceSourceInstance[];
  sourceInstancesError: string | null;
}> {
  let schedule: RefSchedule | null = null;
  let scheduleError: string | null = null;
  let sourceInstances: DeviceSourceInstance[] = [];
  let sourceInstancesError: string | null = null;

  // Diagnostics evidence. Each branch is independently failable so a
  // device-exporter outage cannot suppress schedule data, and vice versa.
  const [scheduleResult, sourcesResult, devicesResult] = await Promise.allSettled([
    getConnectorSchedule(connectorId, { connectorInstanceId: connectorInstanceId ?? undefined }),
    listDeviceExporterSourceInstances({ connector_instance_id: connectorInstanceId ?? undefined }),
    listDeviceExporters(),
  ]);
  if (scheduleResult.status === "fulfilled") {
    schedule = scheduleResult.value;
  } else {
    scheduleError = errorMessage(scheduleResult.reason);
  }
  if (sourcesResult.status === "fulfilled") {
    const devices = devicesResult.status === "fulfilled" ? devicesResult.value.data : [];
    sourceInstances = sourcesResult.value.data.filter((s) => s.connector_id === connectorId).map((source) => ({ ...source, device_display_name: devices.find((device) => device.device_id === source.device_id)?.display_name ?? null }));
  } else {
    sourceInstancesError = errorMessage(sourcesResult.reason);
  }

  return { schedule, scheduleError, sourceInstances, sourceInstancesError };
}

function resolveCredentialUpdateHref({
  browserSessionRepairHref,
  sessionBound,
  storedCredentialUpdateHref,
}: {
  browserSessionRepairHref: string | null;
  sessionBound: boolean;
  storedCredentialUpdateHref: string | null;
}): string | null {
  if (sessionBound) {
    return browserSessionRepairHref;
  }
  if (storedCredentialUpdateHref !== null) {
    return storedCredentialUpdateHref;
  }
  return browserSessionRepairHref;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this server view intentionally composes the detail evidence panels and their binding-aware actions in one owner-visible route.
export function ConnectorPageView({
  addAnotherAccountAction,
  newestRecordsSlot,
  model,
  otherAccounts,
  apps,
  removalAppNames,
  dangerActiveRunId,
  dangerMessage,
  dangerError,
  now,
  updateDemo,
  updates,
  updateReady,
  viewerCanUpdateConnectors = false,
  originNote = null,
  practiceState,
  offset=0,
  zone=0,
  language,
}: {
  addAnotherAccountAction?: ReactNode;
  /** The newest records while they are still read. Absent when the model already holds them. */
  newestRecordsSlot?: ReactNode;
  model: ConnectorPageModel;
  otherAccounts?: ReactNode;
  apps?: ReactNode;
  removalAppNames?: Promise<readonly string[] | null>;
  /** The run that blocked a delete, forwarded from the delete action redirect. */
  dangerActiveRunId?: string;
  dangerMessage?: string;
  dangerError?: string;
  /** Server render instant (ISO-8601) for the diagnostics recovery stall watchdog. */
  now: string;
  updateDemo: SourceUpdateModel | null;
  updates?: Promise<SourceUpdateModel | null | "unavailable">;
  /** An update is ready for this source's connector, when its newest stop needs one. Absent when not read. */
  updateReady?: boolean;
  /** Whether the person reading may update connectors for everyone (`personMayChangeInstall`). Absent means no. */
  viewerCanUpdateConnectors?: boolean;
  /** What is told of a definition DataConnect did not check (`definitionOriginNote`); said here once, never per list row. */
  originNote?: string | null;
  practiceState?: string;
  offset?:number;
  /** The person's own zone (named when the browser reported one); dates on this page are on that day. */
  zone?: PersonZone;
  /** The person's language, for every date on this page. */
  language: string;
}) {
  const {
    activeRunId: scheduleActiveRunId,
    configRevisions,
    configuration,
    connectionHealth,
    connectionRenderedVerdict,
    connectionId,
    connectionPrimaryAction,
    connectorId,
    connectorInstallKey: installKey,
    connectorInstanceId,
    connectorNotInstalled,
    connectionLabelSeed,
    manifest,
    manualUploadHref,
    optionalExtra,
    overview,
    recentRuns,
    schedule,
    setupFailed,
    sourceBindingKind,
    sourceInstances,
    source,
  } = model;
  const archived = isArchivedSource(source);
  const serviceName = archived ? archivedSourceName(manifest) : dataSourceServiceName(manifest, connectorId);
  const deviceSource = source.source_kind === "local_device";
  const displayName = sourceOwnName(source, serviceName);
  const earlyNotice = archived ? undefined : earlyConnectorNotice(serviceName, manifest.capabilities?.public_listing?.tier);
  const running = overview.isRunning;
  const revoked = isRevokedConnection(overview);
  const paused = !revoked && overview.connectionStatus === "paused";
  // A revoked or never-set-up source has no sync to unblock, so the install
  // prompt only shows where installing lets the next run start.
  const installPromptShown = connectorNotInstalled && !revoked && !setupFailed;
  // Installed files DataConnect could not check: the source's own page says so in its main body and offers the
  // same reinstall action the Data sources list offers, not only a line under Technical details.
  const installedFilesInvalid = source.manual_start?.admitted === false && source.manual_start.reason === CONNECTOR_INSTALL_INVALID_CODE && !archived && !revoked && !setupFailed;
  // Pause is offered only on a connection that is actually collecting. A
  // draft/revoked/already-paused row has nothing to pause, and the route would
  // answer `connector_instance_not_active` anyway.
  const neverConnected = sourceNeverConnected(source);
  // A source that never finished setup and holds nothing can only be deleted. One that holds records offers to keep them.
  const nothingToErase = (neverConnected || overview.connectionStatus === "draft") && sourceHoldsNoRecords(source);
  const hasSynced = sourceHasSynced(source);
  const pill = source.rendered_verdict?.pill;
  const oneTime = source.source_kind === "manual" ||
    (pill?.code === undefined ? pill?.label === "Import complete" : pill.code === "import_complete");
  const pausable = !(revoked || paused || archived || oneTime || connectorNotInstalled) && Boolean(model.schedule) && model.schedule?.effective_mode !== "manual" && overview.connectionStatus === "active";
  // Stable rename selector: prefer the explicit instance id, fall back to the
  // connection id. Both address the same connection on the backend route.
  const renameSelector = connectorInstanceId ?? connectionId;
  // Connection-binding-first repair routing. A connection BOUND as a browser
  // session (`browser_collector`/`browser_enrollment_shell`) authenticates by
  // owner-authenticated browser session, so its repair is browser/session
  // repair — even when the connector ALSO supports a static-secret credential
  // (e.g. a ChatGPT connection that logs in via SSO through the browser). Only a
  // connection that is NOT browser-session-bound routes to static-secret capture.
  // The connection binding wins over the connector-level static-secret capability
  // and the manifest's browser-binding fact.
  const sessionBound = isBrowserSessionBoundConnection(sourceBindingKind);
  const staticSecretCapture = staticSecretCredentialCaptureFromManifest(manifest);
  const repairConnectionId = connectorInstanceId ?? connectionId;
  const storedCredentialUpdateHref =
    staticSecretCapture === null ? null : updateCredentialHref(connectorId, repairConnectionId);
  const manifestBrowserBound = Object.hasOwn(manifest?.runtime_requirements?.bindings ?? {}, "browser");
  const browserSessionRepairHref =
    sessionBound || manifestBrowserBound
      ? browserSessionReconnectHref(connectorId, repairConnectionId)
      : null;
  const credentialUpdateHref = resolveCredentialUpdateHref({
    browserSessionRepairHref,
    sessionBound,
    storedCredentialUpdateHref,
  });
  const extraLink = optionalExtra && storedCredentialUpdateHref ? {
    href: storedCredentialUpdateHref,
    words: extraActionWords(optionalExtra.label, optionalExtra.saved),
    second: [
      !optionalExtra.saved && optionalExtra.reason,
      optionalExtra.currentFile && `In use: ${optionalExtra.currentFile}.`,
      !optionalExtra.folder?.unfinished && optionalExtra.unfinishedFile && `Unfinished upload: ${optionalExtra.unfinishedFile}.`,
    ].filter(Boolean).join(" ") || extraCopy.storage,
  } : null;
  // An extra is a setting, always under Manage. One nobody added yet is offered beside the records it would add to as well.
  const addImportFolder = !archived && !revoked && optionalExtra?.folder && storedCredentialUpdateHref
    ? { href: storedCredentialUpdateHref + "&import_step=folder", ...optionalExtra.folder }
    : null;
  const offerExtraEarly = optionalExtra?.saved === false && !neverConnected && !archived && !revoked && !setupFailed;
  // biome-ignore lint/suspicious/noUnnecessaryConditions: the receiver here is a genuinely optional/nullable type per its declared interface; tsc rejects removing this guard.
  const primaryActionSurface = connectionPrimaryAction?.surface?.kind ?? null;
  // The detail-page primary action is modality-aware for the same reason the
  // records row is (`derivePrimaryRowAction`): existing owner-runnable
  // connections get Sync now, while push-mode local-collector connections render
  // non-clickable guidance because the dashboard cannot remotely pull from the
  // operator's device. Same shared classifier as the row: one source of truth,
  // no scattered string checks.
  const primaryAction = derivePrimaryRowAction({
    connectorId,
    hasLocalDeviceProgress: Boolean(overview.localDeviceProgress),
    manualStart: source.manual_start,
    now: new Date(now),
    displayName: serviceName,
    language,
    zone,
  });
  const restoring = source.connector_implementation?.state === "restoring";
  const renderedAt = new Date(now);
  const lastSynced = installedFilesInvalid ? sourceDateLabel(lastSuccessfulSync(source), zone, language, renderedAt.getTime()) : null;
  const signInRepairAvailable = credentialUpdateHref !== null;
  // The Schedule section reads this page's own schedule; do not promise cadence when that read failed.
  const answerSource = model.scheduleError ? source : { ...source, schedule: model.schedule };
  // One input for the status words and the sentence above the sections, so both read the same schedule fact.
  const statusOptions = { language, now: renderedAt, offset, zone, serviceName, updateReady, viewerCanUpdateConnectors, scheduleConfirmed: model.scheduleError === null, signInRepairAvailable, streams: manifest.streams as StreamManifestEntry[] };
  const sourceStatus = sourceStatusWords(answerSource, statusOptions);
  const stateSentence = sourceStateSentence(answerSource, { ...statusOptions, name: serviceName });
  // What did not copy and is not a main-line fact: one sentence per cause, with counts, in the Details fold below.
  // Each kind is worded once: Details leaves out a count the main line above already said.
  const gapWords = { serviceName, streams: statusOptions.streams };
  const gapDetails = gapDetailSentences(source, { ...gapWords, language, now: renderedAt, said: shareKindsSaid(source, gapWords, [sourceStatus.words, stateSentence.text]), zone });
  const pageStatusAction = sourceStatus.action;
  const uploadLabel = source.acquisition_coverage?.latest_batch || source.last_successful_run ? "Add another export" : "Add an export";
  const lastRun = source.last_run;
  // A file export cannot sync on its own; move its existing upload link to
  // the interrupted run's notice instead of repeating it below the records.
  const interruptedExportHref =
    source.source_kind === "manual" && !archived && !revoked && !paused && !restoring && !running &&
    sourceStatus.row === 16 && pageStatusAction === null && lastRun?.status === "abandoned" &&
    (lastRun.failure_reason ?? lastRun.terminal_reason) === "controller_terminated_before_run_finished"
      ? manualUploadHref
      : null;
  const hasDeviceLocalRemediation = !archived && sourceStatus.action?.label === DEVICE_STEPS_LABEL;
  const deviceStepsAvailable = hasDeviceLocalRemediation;
  const unfinishedHistory = archived || revoked ? null : unfinishedHistorySentence(sourceInstances, language) ?? historyImportSentence(source.history_import, scheduleArmed(answerSource, renderedAt), sourceCanStartSync(source));
  const recordTotal = sourceRecordCount(source);
  const hasBrowseableRecords = hasStoredRecords(source) || Boolean(model.newestRecords?.length);
  const browseRecords = hasBrowseableRecords ? <Link className="text-primary hover:underline" href={`/explore?connection=${encodeURIComponent(connectionId)}`}>Browse {serviceName} records</Link> : undefined;
  // Sync history lists its sources by instance id, so its filter needs that id to show this source by name.
  const syncHistoryHref = `/sync-history?connection_id=${encodeURIComponent(connectorInstanceId ?? connectionId)}`;
  // A count waiting for its recount keeps its last number and is worded by the same writer the lists use.
  const visibleTotal = recordTotal.count !== null && isTotalRecordsAuthoritative(recordTotal.state)
    ? countWords(recordTotal.count, { one: "record", other: "records" }, language)
    : sourceStaleRecordCountLabel(source);

  const runningSyncs = recentRuns.filter(isRunningSync);
  const noRecordsAnywhere = !hasBrowseableRecords && sourceHasNoRecords(source, model.streams.map((stream) => stream.name));
  // A ready update has its own control (SourceUpdateSlot). The status action beside it still uses the server's answer.
  const runningRunId = running ? overview.lastRun?.run_id ?? null : null;
  const codeRunId = activePendingCodeRunId(answerSource);
  const ordinaryHeaderAction = interruptedExportHref ? (
    <Link className={buttonClass({ tone: "outlined" })} href={interruptedExportHref}>Add the export again to finish</Link>
  ) : (
          hasDeviceLocalRemediation ? deviceStepsAvailable ? <DeviceSteps panelTargetId="source-device-steps">
            <ConnectionDeviceRecoverySteps language={language} connectionHealth={connectionHealth} localDeviceProgress={overview.localDeviceProgress ?? null} renderedVerdict={connectionRenderedVerdict} sourceInstances={sourceInstances} connectionId={connectorInstanceId ?? connectionId} connectorId={connectorId} providerOrigin={model.providerOrigin} />
          </DeviceSteps> : null : running && pageStatusAction?.kind !== "sync_again" && !(sourceStatus.row === 8 && pageStatusAction?.kind === "server_cta") ? null : renderConnectorHeaderAction({
            browserSessionRepairHref,
            canStartSync: !archived && canOfferSyncNow(source),
            connectionId: connectorInstanceId,
            connectorId,
            credentialUpdateHref,
            displayName: serviceName,
            installPromptShown,
            primaryAction,
            renderedAction: connectionPrimaryAction,
            running,
            installKey,
            routeConnectionId: connectionId,
            sourceInstances,
            storedCredentialUpdateHref,
            statusAction: pageStatusAction,
            sourceKind: source.source_kind,
            totalRecords: source.total_records,
            totalRecordsState: source.total_records_state,
          })
  );
  const fallbackHeaderAction = installedFilesInvalid && !running && !hasDeviceLocalRemediation ? null : ordinaryHeaderAction;
  const headerAction = codeRunId ? <Suspense fallback={fallbackHeaderAction}>
    <PendingRunCode connectionId={connectorInstanceId ?? connectionId} fallback={fallbackHeaderAction} runId={codeRunId} />
  </Suspense> : fallbackHeaderAction;

  // A source that is fine says so first; what is early about it can wait a line.
  const healthy = !installedFilesInvalid && !sourceAnswer(answerSource, statusOptions).problem;

  // A page with a problem still says when the source last synced, unless its sentence already does.
  const problemSyncedAt = healthy || installedFilesInvalid || archived || revoked || neverConnected || running || /last synced|not synced/i.test(stateSentence.text)
    ? null
    : sourceDateLabel(lastSuccessfulSync(source), zone, language, renderedAt.getTime());

  // Words that name a problem and no step lead to the sync that explains it.
  const lastSyncHref = sourceStatus.seeLastSync && !archived && lastRun?.run_id ? `/sync-history/${encodeURIComponent(lastRun.run_id)}` : null;

  // A device membership list does not prove how many accounts exist. Keep the saved account under the service title.
  const header = archived
    ? { account: sourceAccountLabels([source]).get(source.connection_id) || null, title: serviceName }
    : sourceHeaderLines({ displayName, serviceName, sameSourceConnections: model.completeAccountCount });
  // Two accounts without a name of their own are told apart as the list does it: "added Dec 12".
  header.account ??= deviceSource || archived || model.completeAccountCount === 1 ? null
    : connectionPresentationNames([source], (date) => personDate(date, zone, language, renderedAt.getTime())).get(source.connection_id)?.under ?? null;
  const page = (
      <ThingPage
        count={neverConnected ? undefined : visibleTotal}
        sourceHeading={{ under: header.account }}
        mark={<ConnectorMark connectorId={connectorId} icon={manifest.icon} name={displayName} tileSize="subject" />}
        state={
          <>
            {installedFilesInvalid ? (
              <>
                <ConnectorInstallPrompt connectorKey={installKey} displayName={serviceName} routeId={connectionId} variant="notice" />
                {lastSynced && lastSynced !== TIME_NOT_AVAILABLE ? <p className="rr-g-second">{LAST_SYNCED_LABEL} {lastSynced}.</p> : null}
                {sourceStatus.row === 8 && running ? <SourceStateSentenceText connectionId={connectionId} sentence={stateSentence} status={sourceStatus} /> : null}
              </>
            ) : <SourceStateSentenceText connectionId={connectionId} sentence={stateSentence} status={sourceStatus} />}
            {problemSyncedAt && problemSyncedAt !== TIME_NOT_AVAILABLE ? <p className="rr-g-second">{LAST_SYNCED_LABEL} {problemSyncedAt}.</p> : null}
            {headerAction || lastSyncHref || (running && runningRunId) ? <div className="rr-g-buttons rr-source-recovery" data-testid="source-actions">{lastSyncHref ? <Link className={buttonClass({ tone: "outlined" })} href={lastSyncHref}>See the last sync</Link> : null}{headerAction}{running && runningRunId ? <StopCopying name={serviceName} preview={Boolean(practiceState)} runId={runningRunId} /> : null}</div> : null}
            {!archived ? <div className="empty:hidden" id="source-update"><Suspense fallback={null}>
              <SourceUpdateSlot demoModel={updateDemo} displayName={serviceName} mayFix={updateMayFixLastSync(answerSource)} updates={updates} version={null} />
            </Suspense></div> : null}
            {/* What is early about a source comes after what it says and what the person can do. */}
            {earlyNotice ? <p className="rr-g-page__intro">{earlyNotice}</p> : null}
          </>
        }
        technicalFold={gapDetails.length > 0 ? <ul data-testid="gap-details">{gapDetails.map((sentence) => <li key={sentence}>{sentence}</li>)}</ul> : undefined}
        technicalFoldLabel="What went wrong"
        technical={`/data-sources/${encodeURIComponent(connectionId)}/technical${practiceState ? `?demo=${encodeURIComponent(practiceState)}` : ""}`}
        title={header.title}
        trail={navTrail("/data-sources", { label: header.title })}
      >
      {!neverConnected ? otherAccounts : null}

      <div className="min-w-0 max-w-full" id="source-device-steps" />

      {!archived ? <RecordsNotUpdatedNotice count={lastRun?.records_not_updated} language={language} updateAvailable={updateReady === true && viewerCanUpdateConnectors} /> : null}
      {!archived && lastRun?.records_before_start_date ? <RowGroup label="Older records left out"><p>
        {countWords(lastRun.records_before_start_date, {
          one: "record from before this source’s start date was not saved in the last sync.",
          other: "records from before this source’s start date were not saved in the last sync.",
        }, language)}
      </p></RowGroup> : null}
      {unfinishedHistory ? <RowGroup label="More history is still to come"><p>{unfinishedHistory}</p></RowGroup> : null}
      {!archived ? <RequestedDeletionsNotice connectionId={connectorInstanceId ?? connectionId} language={language} manifest={manifest} requested={source.requested_deletions} running={running} serviceName={serviceName} /> : null}
      {!archived ? <RenamedRecordsNotice language={language} renamed={source.records_renamed} /> : null}
      {!neverConnected ? <SourceRecords action={browseRecords} language={language} model={model} now={renderedAt.getTime()} zone={zone}>
        {manualUploadHref && !installedFilesInvalid ? <div className="rr-g-buttons">
          {!interruptedExportHref ? <Link className={buttonClass({ tone: "outlined" })} href={manualUploadHref}>{uploadLabel}</Link> : null}
          {!restoring ? <SyncNowButton connectionId={connectorInstanceId ?? connectionId} connectorId={connectorId} displayName={displayName} installPromptShown={installPromptShown} idleLabel="Read the files again" initialRunning={running} runningLabel="Reading the files" title="Reads the files already uploaded for this data source again." variant="outline" /> : null}
        </div> : null}
        {addImportFolder ? <Row href={addImportFolder.href} name={addImportFolder.label} second={addImportFolder.unfinished
          ? "Unfinished upload: " + formatBytes(addImportFolder.unfinished.received) + " of " + formatBytes(addImportFolder.unfinished.total) + " saved"
          : undefined} /> : null}
        {offerExtraEarly && extraLink ? <Row href={extraLink.href} label="add-extra" name={extraLink.words} second={extraLink.second} /> : null}
      </SourceRecords> : null}
      {neverConnected ? null : newestRecordsSlot ?? <NewestRecords connectionId={connectionId} failed={model.newestRecordsFailed} language={language} now={renderedAt.getTime()} records={model.newestRecords} saysNone={noRecordsAnywhere} zone={zone} />}
      {!neverConnected ? apps : null}

      {!archived && !neverConnected ? <RecentRunsSection historyHref={syncHistoryHref} language={language} name={serviceName} now={renderedAt.getTime()} recentRuns={runningSyncs} zone={zone} /> : null}
          {archived || neverConnected ? null : <FolderExportHelp help={folderExportHelpFromManifest(manifest)} />}
          {model.configurationUnavailable && !neverConnected ? <p role="alert"><StateMark tone="attention">Could not load source settings.</StateMark> <TryAgain /></p> : null}
          {configuration && !neverConnected && !archived && !oneTime ? (
            <SourceKeeps configuration={configuration} connectionId={connectorInstanceId ?? connectionId} model={model} />
          ) : null}
          {configuration && !neverConnected ? (
            <ConnectionConfiguration
              config={configuration}
              connectionId={connectorInstanceId ?? connectionId}
              connectorId={connectorId}
              revisions={configRevisions}
            />
          ) : null}
          <SourceManage neverConnected={neverConnected}>
      {!neverConnected && !archived && !oneTime ? <ScheduleSummary asLink displayName={serviceName} lastSuccessfulAt={lastSuccessfulSync(source)} overdueStatedAbove={stateSentence.overdueScheduleStated === true} connectorImplementation={source.connector_implementation} schedule={schedule} scheduleError={model.scheduleError} sourceInstances={sourceInstances} now={renderedAt} disconnected={revoked} paused={paused} showDeviceLink={sourceStatus.action?.kind !== "view_device"} person={{ language, zone }} /> : null}
      {!practiceState && !neverConnected && !archived && !oneTime && schedule?.enabled && connectorInstanceId ? <Suspense fallback={null}>
        <SourceWaitRecommendation connectorId={connectorId} connectionId={connectorInstanceId} displayName={displayName} />
      </Suspense> : null}
            {!archived && !neverConnected && recentRuns.length > 0 && runningSyncs.length === 0 ? <Row name={`All syncs of ${serviceName}`} href={syncHistoryHref} /> : null}
            {!neverConnected ? <RenameConnection
              connectionId={renameSelector}
              currentLabel={deviceSource ? collectorDeviceName(connectionLabelSeed, serviceName) ?? "" : connectionLabelSeed}
              typeName={serviceName}
            /> : null}
            {pausable ? <PauseConnectionSection connectionId={renameSelector} language={language} /> : null}
            <CredentialRepairLinks
              revoked={revoked}
              setupFailed={setupFailed || archived}
              storedCredentialUpdateHref={credentialUpdateHref}
              hasStaticSecretCredentialUpdate={credentialUpdateHref !== null && primaryActionSurface !== "stored_credential" && primaryActionSurface !== "browser_session"}
              topButtonShown={sourceStatus.action?.kind === "repair_sign_in"}
              label={sourceStatus.action?.kind === "repair_sign_in" ? sourceStatus.action.label : savedSecretUpdateLabel(manifestCredentialKind(manifest))}
              noun={savedSecretNoun(manifestCredentialKind(manifest))}
              extra={extraLink}
            />
            {!neverConnected && !revoked && !archived ? addAnotherAccountAction : null}
            {!restoring && (hasSynced || (deviceSource && !running)) ? <ConnectionDangerZone
              section="manage"
              appNames={removalAppNames}
              connectorNotInstalled={connectorNotInstalled || installedFilesInvalid}
              activeRunId={dangerActiveRunId ?? scheduleActiveRunId}
              connectionId={connectorInstanceId ?? connectionId}
              displayName={displayName}
              firstCopy={!hasSynced}
              serviceName={serviceName}
              credentialKind={source.credential_kind}
              initialDialog={model.initialDialog}
              error={dangerError}
              message={dangerMessage ? "Done." : undefined}
              setupFailed={setupFailed}
              inactive={revoked || archived || oneTime}
              neverConnected={neverConnected}
            /> : null}
          </SourceManage>
          {<ConnectionDangerZone
            section="remove"
            appNames={removalAppNames}
            removeName={deviceSource ? serviceName : displayName}
            connectorNotInstalled={connectorNotInstalled}
            activeRunId={dangerActiveRunId ?? scheduleActiveRunId}
            connectionId={connectionId}
            displayName={displayName}
            serviceName={serviceName}
            credentialKind={source.credential_kind}
            initialDialog={model.initialDialog}
            error={dangerError}
            message={dangerMessage ? "Done." : undefined}
            setupFailed={setupFailed}
            inactive={revoked || archived || oneTime || nothingToErase}
            neverConnected={nothingToErase}
            uploaded={source.source_kind === "manual"}
          />}

      {!archived && originNote ? <RowGroup label="About">
        {originNote ? <p className="rr-g-second" data-testid="definition-origin" role="note">{originNote}</p> : null}
      </RowGroup> : null}

      </ThingPage>
  );

  return (
    <RecordroomShellWithPalette>
      {practiceState ? page : <RunDetailPoller enabled={running} readAt={renderedAt.getTime()}>{page}</RunDetailPoller>}
    </RecordroomShellWithPalette>
  );
}


function SourceManage({ neverConnected, children }: { neverConnected: boolean; children: ReactNode }) {
  return neverConnected ? children : <RowGroup label="Manage">{children}</RowGroup>;
}

/** The stored count, or its last known value, says that this source holds records. */
function hasStoredRecords(source: ConnectorPageModel["source"]): boolean {
  const total = sourceRecordCount(source);
  return (total.count ?? total.countHint ?? 0) > 0;
}

type NewestRecordsRead = Pick<ConnectorPageModel, "newestRecords" | "newestRecordsFailed">;

/** Resolves for a failed read too; it rejects only with a redirect or another signal of the framework. */
async function readNewestRecords(model: ConnectorPageModel, formatDate: (date: string) => string): Promise<NewestRecordsRead> {
  try {
    // Defer the shared assembler until the real route loads; renderer tests
    // and practice models keep their own data boundary.
    const [{ assembleExplorerData }, { liveDashboardDataSource }] = await Promise.all([
      import("@pdpp/operator-ui/explore/explore-data-assembler"),
      import("../../lib/data-source.ts"),
    ]);
    const records = await assembleExplorerData({ connection: model.connectionId }, liveDashboardDataSource, model.providerOrigin ?? "", formatDate);
    return { newestRecords: selectNewestRecords(records.feed.filter(entry => isMixedFeedRow(entry)), model.manifest.streams ?? [], NEWEST_RECORDS_SAMPLE) };
  } catch (error) {
    unstable_rethrow(error);
    return { newestRecordsFailed: true };
  }
}

/** Keeps the height of the rows to come, so what stands below does not move. The rest of the page is there, so this read may take a minute. */
export function NewestRecordsPending() {
  return <BoundedLoading delayMs={60_000}><div aria-busy="true" style={{ minHeight: `calc(${NEWEST_RECORDS_SHOWN} * var(--row-min) + 2 * var(--row-mark) + var(--row-gap))` }}>
    <RowGroup label="Newest records"><p className="rr-g-second" role="status">Loading recent records…</p></RowGroup>
  </div></BoundedLoading>;
}

export async function NewestRecordsSlot({ read, ...props }: { connectionId: string; language: string; now: number; read: Promise<NewestRecordsRead>; zone: PersonZone }) {
  const { newestRecords, newestRecordsFailed } = await read;
  return <NewestRecords {...props} failed={newestRecordsFailed} records={newestRecords} saysNone={false} />;
}

function NewestRecords({ connectionId, failed, language, now, records, saysNone, zone }: {
  connectionId: string;
  failed?: boolean;
  language: string;
  now: number;
  records?: ExplorerFeedEntry[];
  /** Every kind is a measured zero, so an empty list says so. Otherwise it is not drawn. */
  saysNone: boolean;
  zone: PersonZone;
}) {
  if (failed) {
    return <RowGroup label="Newest records"><p role="alert"><StateMark tone="attention">Could not load the newest records.</StateMark> <TryAgain /></p></RowGroup>;
  }
  if (!records || (records.length === 0 && !saysNone)) return null;
  if (records.length === 0) return <RowGroup label="Newest records"><p>No records yet.</p></RowGroup>;
  const row = (entry: ExplorerFeedEntry, key: string) => <RecordRow key={key} language={language} entry={entry} now={now} zone={zone} hideMark hideSource sourceList />;
  return <RowGroup label="Newest records"><RecordRunOpenScope key={connectionId}>
    {groupDateFallbackRuns(records, undefined, language, () => null).slice(0, NEWEST_RECORDS_SHOWN).map((item) => "run" in item
      ? <RecordRunRow memberIds={recordRunMemberIds(item.run)} language={language} key={item.run[0]?.recordId} at={recordTimeValue(item.run[0] as ExplorerFeedEntry)} connectorId={item.run[0]?.connectorId ?? ""} label={item.label} now={now} source={item.run[0]?.sourceName ?? "Data source"} zone={zone} hideMark>{item.run.map((member) => row(member, member.recordId))}</RecordRunRow>
      : row(item.entry, `${item.entry.stream}/${item.entry.recordId}`))}
  </RecordRunOpenScope></RowGroup>;
}

/** The choice of what to keep does not hold yet: the collector on the person's computer copies everything. */
const choiceWaitsForCollector = ({ source, sourceInstances }: ConnectorPageModel) =>
  source.source_kind === "local_device" && hasOutdatedCollector(sourceInstances);

/** A source with one kind has nothing to choose: without that kind it would copy nothing. */
function SourceKeeps({ configuration, connectionId, model }: { configuration: ConnectionConfigWire; connectionId: string; model: ConnectorPageModel }) {
  const streams = (model.manifest.streams ?? []) as StreamManifestEntry[];
  const kinds = keptKinds(streams, model.source.left_out_streams ?? []);
  if (kinds.length < 2) return null;
  const pending = keptKindsProposal(model.configRevisions, configuration.active_revision);
  return <WhatToKeep
    base={{ epoch: configuration.base_epoch, revision: configuration.base_revision }}
    connectionId={connectionId}
    connectorId={model.connectorId}
    kinds={kinds}
    outdatedCollector={choiceWaitsForCollector(model)}
    proposal={pending ? {
      by: proposedBy(pending),
      leftOut: keptKinds(streams, leftOutBy(pending)).filter((kind) => !kind.kept).map((kind) => kind.inSentence),
      revision: pending.revision,
    } : null}
  />;
}

function SourceRecords({ action, children, language, model, now, zone }: { action?: ReactNode; children?: ReactNode; language: string; model: ConnectorPageModel; now: number; zone: PersonZone }) {
  const { connectionId, source, manifest } = model;
  const uniqueStreams = model.streams.filter((stream,index,all) => all.findIndex(candidate=>candidate.name===stream.name)===index);
  const declarations = manifest.streams as FeedStream[];
  const account = (name: string) => {
    const declaration = declarations.find(stream => stream.name === name);
    return declaration ? streamFeedRole(declaration, declarations) === "account" : false;
  };
  const label = (name: string) => sourceRecordLabel(name, manifest.streams as StreamManifestEntry[]);
  const lines = uniqueStreams.map(stream => ({ stream, kind: sourceKindLine(source, stream.name) }));
  const leftOut = source.left_out_streams ?? [];
  const isEmpty = ({ kind, stream }: (typeof lines)[number]) => kindPlacement(kind) === "empty" && !leftOut.includes(stream.name);
  const rows = (streams: typeof uniqueStreams) => lines.filter(line => streams.includes(line.stream) && kindPlacement(line.kind) === "row").map(({ stream, kind }) => {
    const newest = kind.count !== null && kind.count > 0 ? recordDateLabel(stream.last_updated, zone, language, now) : null;
    return <Row href={`/explore?connection=${encodeURIComponent(connectionId)}&stream=${encodeURIComponent(stream.name)}`} key={stream.name} label="kind" name={label(stream.name)} second={`${kind.line}${newest ? ` · newest ${newest}` : ""}`} />;
  });
  const emptyLine = emptyKindsLine(lines.filter(isEmpty).map(({ stream }) => label(stream.name)));
  const own = rows(uniqueStreams.filter(stream => !account(stream.name)));
  const aboutAccount = rows(uniqueStreams.filter(stream => account(stream.name)));
  const notKept = choiceWaitsForCollector(model) ? [] : keptKinds(manifest.streams as StreamManifestEntry[], leftOut).filter((kind) => !kind.kept).map((kind) => kind.inSentence);
  if (!(own.length || aboutAccount.length || emptyLine || notKept.length || action || children)) return null;
  return <RowGroup action={action} label="What is here">
    {own}
    {aboutAccount.length ? <RowGroup label="About this account">{aboutAccount}</RowGroup> : null}
    {emptyLine ? <p className="rr-g-second" data-testid="empty-kinds">{emptyLine}</p> : null}
    {notKept.length ? <p className="rr-g-second" data-testid="left-out-kinds">{leftOutLine(notKept)}</p> : null}
    {children}
  </RowGroup>;
}

async function SourceWaitRecommendation(props: { connectorId: string; connectionId: string; displayName: string }) {
  const waits = await connectionsThatAlwaysWait([props.connectionId]);
  return waits.has(props.connectionId) ? <WaitRecommendation {...props} /> : null;
}

async function OtherAccounts({ connectionId, connectorInstanceId, connectorId, formatDate }: { connectionId: string; connectorInstanceId: string | null; connectorId: string; formatDate: (date: string) => string }) {
  const accounts = await listConnectionsByConnector(connectorId);
  const others = accounts.filter((account) => account.connector_instance_id !== connectionId && account.connector_instance_id !== connectorInstanceId && account.status !== "revoked" && Boolean(account.display_name?.trim()) && account.display_name !== "this data source");
  if (others.length === 0) return null;
  const nameOf = (account: (typeof accounts)[number]) => connectionDisplayName(account.display_name, null, connectorId);
  // A name that is only the service's says nothing beside another account of it, so it gets the list's date.
  const service = connectionDisplayName(null, null, connectorId);
  return <OtherAccountsLine accounts={others.map((account) => ({
    connectionId: account.connector_instance_id,
    displayName: nameOf(account) === service
      ? connectionPresentationNames([{ connection_added_at: account.created_at, connection_has_sibling: true, connection_id: account.connector_instance_id, connector_id: connectorId, display_name: account.display_name }], formatDate).get(account.connector_instance_id)?.line ?? service
      : nameOf(account),
  }))} />;
}

function OtherAccountsLine({ accounts }: { accounts: readonly { connectionId: string; displayName: string }[] }) {
  accounts = accounts.filter((account) => account.displayName.trim() && account.displayName !== "this data source");
  if (accounts.length === 0) return null;
  return <p className="mb-6 text-sm text-muted-foreground">Also connected: {accounts.map((account, index) => <span key={account.connectionId}>
    {index ? ", " : ""}<Link className="underline underline-offset-4 hover:text-foreground" href={`/data-sources/${encodeURIComponent(account.connectionId)}`}>{account.displayName}</Link>
  </span>)}</p>;
}

export function RecordsNotUpdatedNotice({ count, language, updateAvailable }: { count?: number; language: string; updateAvailable: boolean }) {
  if (!count || count <= 0) {
    return null;
  }
  return (
    <Callout tone="warning">
      <p>
        {countWords(count, {
          one: "record changed, but the changes were not saved.",
          other: "records changed, but the changes were not saved.",
        }, language)}{" "}
        The version of the connector that ran the last sync said that these records never change.
        {updateAvailable ? <>{" "}<Link className="underline underline-offset-4 hover:text-foreground" href="#source-update">An update of the connector</Link> may change that.</> : null}
      </p>
    </Callout>
  );
}

function RequestedDeletionsNotice({ connectionId, language, manifest, requested, running, serviceName }: {
  connectionId: string;
  language: string;
  manifest: ConnectorPageModel["manifest"];
  requested?: RefConnectorSummary["requested_deletions"];
  running: boolean;
  serviceName: string;
}) {
  const held = requested?.held ?? [];
  if (held.length === 0) {
    return requested?.waiting && !running ? <p className="rr-g-second" data-testid="waiting-deletions">
      {countWords(requested.waiting, {
        one: `record is no longer on ${serviceName}. The next complete sync decides whether it is removed here.`,
        other: `records are no longer on ${serviceName}. The next complete sync decides whether they are removed here.`,
      }, language)}
    </p> : null;
  }
  return (
    <RowGroup label={`Review removals from ${serviceName}`}>
      <div data-testid="held-deletions">
        <p>
          We compare totals for each kind of record. We use the highest total seen before a removal request today or in
          the previous 29 days (UTC). We ask if more than five records would be gone and fewer than half would remain.
          A temporary increase can make us ask about a later removal.
        </p>
        {held.map(({ count, peak, stored, stream }) => <p key={stream}>
          <strong>{sourceRecordLabel(stream, manifest.streams as StreamManifestEntry[])}</strong>{" "}
          {peak == null ? "The earlier total is unavailable. You have" : "You had"} {countWords(peak ?? stored, { one: "record", other: "records" }, language)}.{" "}
          Removing {formatCount(count, language)} now would leave {formatCount(stored - count, language)}.
        </p>)}
        <p><strong>Keep them</strong> leaves these copies here. We won’t ask again about them unless the source sends them again.</p>
        <p><strong>Remove them</strong> removes these copies here and starts a new count for each kind shown.</p>
        {requested?.decision_id
          ? <RequestedDeletionsAnswer connectionId={connectionId} decisionId={requested.decision_id} />
          : <p>Update the server before answering this question.</p>}
      </div>
    </RowGroup>
  );
}

function RenamedRecordsNotice({ renamed, language }: { renamed?: RefConnectorSummary["records_renamed"]; language: string }) {
  if (!renamed) {
    return null;
  }
  return (
    <RowGroup label="Records from before an update">
      <p>
        An update changed how this source names its records. The records imported before it keep their old names, so importing the same data again adds a second copy.
        {renamed.deleted_record_count > 0 ? ` ${countWords(renamed.deleted_record_count, { one: "record you deleted may come back.", other: "records you deleted may come back." }, language)}` : null}
      </p>
    </RowGroup>
  );
}

function OlderSourceRecords({ kinds = [], language }: { kinds?: RefConnectorSummary["older_record_kinds"]; language: string }) {
  const count = kinds.reduce((total, kind) => total + kind.record_count, 0);
  if (count === 0) {
    return null;
  }
  return (
    <RowGroup label="Older records">
      <p>{countWords(count, {
        one: "older record of a type this source no longer provides is kept and is not shown.",
        other: "older records of types this source no longer provides are kept and are not shown.",
      }, language)}</p>
      <p className="mt-2 text-sm text-muted-foreground">
        {countForm(kinds.length, { one: "Record type", other: "Record types" })}:{" "}
        {kinds.map(({ stream }, index) => <span key={stream}>{index > 0 ? ", " : null}<code>{stream}</code></span>)}
      </p>
    </RowGroup>
  );
}

export function SourceTechnicalDetails({ model, now, dangerError, dangerMessage, language, zone = 0 }: {
  model: ConnectorPageModel;
  now: string;
  dangerError?: string;
  dangerMessage?: string;
  /** The person's own zone; dates here are on that day. */
  zone?: PersonZone;
  language: string;
}) {
  const { connectionId, connectorId, connectorInstanceId, deviceLabels, manifest, retainedStorage,
    recentRuns, schedule, connectionHealth, overview, connectionRenderedVerdict, sourceInstances,
    coverageHorizons, latestKnownGaps, streams, collectionFactsByStream, collectionOwnerActionByStream,
    connectorNotInstalled, coverageAsOf, providerOrigin, scheduleError, sourceInstancesError,
    configRevisions, configuration, displayName } = model;
  const primaryAction = derivePrimaryRowAction({ connectorId, hasLocalDeviceProgress: Boolean(overview.localDeviceProgress), manualStart: model.source.manual_start, now: new Date(now), displayName, language, zone });
  const running = overview.isRunning;
  const installPromptShown = connectorNotInstalled && !isRevokedConnection(overview) && !model.setupFailed;
  const autoPausedBanner = deriveAutoPausedBanner(schedule);
  // The source-page sentence follows open set-aside rows. Here, when there are
  // other gaps, show their original reports and keep set-aside details on the sync.
  const recordedGaps = latestKnownGaps ?? [];
  const setAside = setAsideGaps(recordedGaps.filter(
    (gap): gap is { reason?: string } => gap !== null && typeof gap === "object" && !Array.isArray(gap)
  ));
  const otherKnownGaps = recordedGaps.filter((gap) => !setAside.some((item) => item === gap));
  const rawKnownGaps = otherKnownGaps.length ? otherKnownGaps : setAside;
  const unrecognisedReason = unrecognisedStopReason(model.source);
  return <>
    <OlderSourceRecords language={language} kinds={model.source.older_record_kinds} />
    {rawKnownGaps.length ? <div className="mb-4 min-w-0 max-w-full" data-testid="raw-source-errors">
      {otherKnownGaps.length ? <ul className="flex flex-col gap-1 text-sm text-muted-foreground">
        {otherKnownGaps.map((gap, index) => {
          const record =
            gap && typeof gap === "object" && !Array.isArray(gap) ? (gap as Record<string, unknown>) : null;
          const reason = typeof record?.reason === "string" ? record.reason : undefined;
          const severity = record?.severity === "informational" ? "informational" : undefined;
          return (
            <li key={index}>
              {gapSentence(reason, displayName, severity)}
              {reason ? <> Code: <code className="break-words font-mono text-xs">{reason}</code></> : null}
            </li>
          );
        })}
      </ul> : null}
      <details>
        <summary className="cursor-pointer text-sm text-muted-foreground">{otherKnownGaps.length ? "Raw report" : "Items set aside"}</summary>
        <pre className="overflow-x-auto whitespace-pre-wrap break-words">{JSON.stringify(rawKnownGaps, null, 2)}</pre>
      </details>
    </div> : null}
    {autoPausedBanner ? <div data-testid="auto-paused-banner"><AutoPausedBannerRow banner={autoPausedBanner} connectorId={connectorId} person={{ language, zone }} /></div> : null}
            <div className="pt-4">
              <RowGroup label="IDs and versions">
                <ConnectionIdentityLine
                  connectionId={connectionId}
                  connectorId={connectorId}
                  deviceLabels={deviceLabels}
                  language={language}
                  providerId={manifest.provider_id ?? null}
                />
                {retainedStorage ? <p className="mt-2 text-sm text-muted-foreground">{retainedStorage.total} retained</p> : null}
                {sourceRecordCount(model.source).conflicting || model.source.owner_state?.posture === "frozen-since-last-run" ? <p className="rr-g-second" data-testid="unmeasured-caveat">{UNMEASURED_CAVEAT}</p> : null}
                <p className="mt-2 text-sm text-muted-foreground">Connector: {formatConnectorKeyForDisplay(connectorId)}</p>
                {model.source.manifest_version ? <p className="mt-2 text-sm text-muted-foreground">Version {model.source.manifest_version}</p> : null}
              </RowGroup>
              {unrecognisedReason || recentRuns.some((sync) => sync.failure_reason || typeof sync.event_count === "number") ? (
                <details className="mt-4 border-t border-border pt-3" data-testid="sync-details">
                  <summary className="cursor-pointer text-sm text-muted-foreground">Sync details</summary>
                  {unrecognisedReason ? <p className="rr-g-second" data-testid="unrecognized-reason">Reason this data source gave: <code className="break-words font-mono">{unrecognisedReason}</code></p> : null}
                  {recentRuns.some((sync) => sync.failure_reason || typeof sync.event_count === "number") ? <ul className="mt-2 flex flex-col gap-2">
                    {recentRuns.filter((sync) => sync.failure_reason || typeof sync.event_count === "number").map((sync) => (
                      <li className="text-sm" key={sync.run_id}>
                        <span>{sourceDateLabel(sync.first_at, zone, language, Date.parse(now)) ?? "Time unavailable"}: </span>
                        {typeof sync.event_count === "number" ? <span>{formatCount(sync.event_count, language)} events. </span> : null}
                        {sync.failure_reason ? <>{resolveSyncCause({ reason: sync.failure_reason }, displayName, { credentialKind: model.source.credential_kind }).sentence} Code: <code className="break-words font-mono text-xs">{sync.failure_reason}</code></> : null}
                      </li>
                    ))}
                  </ul> : null}
                </details>
              ) : null}
              {schedule?.scheduler_backoff?.reason_class ? (
                <p className="mt-3 text-sm text-muted-foreground" data-testid="auto-pause-reason">
                  {schedule.scheduler_backoff.reason_class === "source_pressure"
                    ? "The last sync slowed down after the source pushed back."
                    : "The last sync did not finish."} Open More detail under Diagnostics to see the schedule. Code: <code className="break-words font-mono text-xs">{schedule.scheduler_backoff.reason_class}</code>
                </p>
              ) : null}
              <ConnectionRecoverySummary
                language={language}
                connectionHealth={connectionHealth}
                localDeviceProgress={overview.localDeviceProgress ?? null}
                now={now}
                person={{ language, zone }}
                renderedVerdict={connectionRenderedVerdict}
                sourceInstances={sourceInstances}
              />
              <AcquisitionCoverageSection
                connectionId={connectorInstanceId ?? connectionId}
                coverage={overview.acquisitionCoverage ?? null}
                language={language}
                now={Date.parse(now)}
                zone={zone}
              />
              <ConnectionConfirmation
                language={language}
                zone={zone}
                acknowledgeConnectionLossAction={acknowledgeConnectionLossAction}
                acknowledgedLoss={connectionRenderedVerdict?.detail.acknowledged_loss ?? null}
                confirmCoverageHorizonAction={confirmCoverageHorizonAction}
                connectionId={connectorInstanceId ?? connectionId}
                error={dangerError}
                latestKnownGaps={latestKnownGaps}
                message={dangerMessage ? "Done." : undefined}
                pendingHorizons={coverageHorizons}
              />
              {primaryAction.kind === "reinstall_needed" && !installPromptShown ? (
                <Section title="Sync options">
                  <p className="rr-g-second" data-testid="reinstall-detail">{primaryAction.detail}</p>
                </Section>
              ) : null}
              {primaryAction.kind === "cooldown_wait" ? (
                <Section title="Sync options">
                  <p className="mb-2 text-sm text-muted-foreground" data-testid="cooldown-detail">{primaryAction.detail}</p>
                  <CooldownPrimaryAction
                    action={primaryAction}
                    connectionId={connectorInstanceId ?? connectionId}
                    connectorId={connectorId}
                    displayName={displayName}
                    installPromptShown={installPromptShown}
                    running={running}
                  />
                </Section>
              ) : null}
              {streams.map((stream) => {
                const facts = collectionFactsByStream.get(stream.name) ?? null;
                return facts ? (
                  <StreamCollectionFactsLine
                    facts={facts}
                    label={sourceRecordLabel(stream.name, manifest.streams as StreamManifestEntry[])}
                    gapReason={gapReasonSentence(connectionRenderedVerdict?.streams.find((row) => row.stream_id === stream.name)?.gap_reason, displayName)}
                    key={stream.name}
                    ownerActionAvailable={collectionOwnerActionByStream[stream.name] ?? true}
                  />
                ) : null;
              })}
              <ConnectionDiagnostics
                language={language}
                connectionHealth={connectionHealth}
                connectionId={connectorInstanceId ?? connectionId}
                connectorId={connectorId}
                connectorNotInstalled={connectorNotInstalled}
                coverageAsOf={coverageAsOf}
                localDeviceProgress={overview.localDeviceProgress ?? null}
                now={now}
                providerOrigin={providerOrigin}
                renderedVerdict={connectionRenderedVerdict}
                schedule={schedule}
                scheduleError={scheduleError}
                showRecoverySummary={false}
                sourceInstances={sourceInstances}
                sourceInstancesError={sourceInstancesError}
                person={{ language, zone }}
              />
            </div>

    {configuration ? <ConnectionSettingsHistory config={configuration} revisions={configRevisions} /> : null}
  </>;
}

/**
 * The row's own step, and beside it a plain "Sync now" when a start is on offer and that step is not one. The list's
 * row menu follows the same rule, so a source never loses every way to sync because of what its row says.
 */
function renderConnectorHeaderAction(props: Parameters<typeof renderStatusStep>[0] & { canStartSync: boolean; primaryAction: PrimaryRowAction }) {
  const step = renderStatusStep(props);
  const { canStartSync, connectionId, connectorId, displayName, installPromptShown, primaryAction, renderedAction, running, statusAction } = props;
  // During a source-pressure cooldown the ordinary sync waits; the page keeps
  // only the named "Force run anyway" override in Sync options.
  if (!canStartSync || primaryAction.kind !== "sync" || statusStepStartsSync(statusAction, renderedAction)) return step;
  const plain = <SyncNowButton connectionId={connectionId} connectorId={connectorId} displayName={displayName} installPromptShown={installPromptShown} idleLabel="Sync now" initialRunning={running} variant="outline" />;
  return step ? <>{step}{plain}</> : plain;
}

/** Whether what `renderStatusStep` draws for this step is a button that starts a sync, not a link or a repair. */
function statusStepStartsSync(statusAction: SourceStatusAction | null, renderedAction: RefRequiredAction | null): boolean {
  if (statusAction?.kind === "sync_now") return true;
  if (statusAction?.kind !== "server_cta" && statusAction?.kind !== "retry_first_sync" && statusAction?.kind !== "review_setup" && statusAction?.kind !== "review_result") return false;
  const owned = renderedAction && renderedAction.audience === "owner" && renderedAction.satisfied_when.kind !== "none" ? renderedAction : null;
  if (!owned) return statusAction.kind === "retry_first_sync";
  return owned.kind !== "reauth" && owned.kind !== "add_info";
}

function renderStatusStep({
  browserSessionRepairHref,
  connectionId,
  connectorId,
  credentialUpdateHref,
  displayName,
  installPromptShown,
  installKey,
  renderedAction,
  running,
  storedCredentialUpdateHref,
  sourceInstances,
  routeConnectionId,
  statusAction,
  sourceKind,
  totalRecords,
  totalRecordsState,
}: {
  sourceKind: RefConnectorSummary["source_kind"];
  totalRecords: number;
  totalRecordsState?: RefConnectorSummary["total_records_state"] | undefined;
  browserSessionRepairHref: string | null;
  /** The route's connection id; `resumeSetupConnectionAction` matches on `connection_id`. */
  routeConnectionId: string;
  connectionId: string | null;
  connectorId: string;
  credentialUpdateHref: string | null;
  displayName: string;
  installPromptShown: boolean;
  installKey: string;
  renderedAction: RefRequiredAction | null;
  running: boolean;
  storedCredentialUpdateHref: string | null;
  sourceInstances: DeviceSourceInstance[];
  statusAction: SourceStatusAction | null;
}) {
  const renderedOwnerAction =
    renderedAction && renderedAction.audience === "owner" && renderedAction.satisfied_when.kind !== "none"
      ? renderedAction
      : null;

  if (statusAction?.kind === "server_cta" && renderedOwnerAction) {
    return (
      <RenderedVerdictHeaderAction
        action={renderedOwnerAction}
        label={statusAction.label}
        browserSessionRepairHref={browserSessionRepairHref}
        connectionId={connectionId}
        connectorId={connectorId}
        credentialUpdateHref={credentialUpdateHref}
        displayName={displayName}
        filled={statusAction.filled}
        installPromptShown={installPromptShown}
        running={running}
        storedCredentialUpdateHref={storedCredentialUpdateHref}
      />
    );
  }
  if (statusAction?.kind === "sync_now") {
    return (
      <SyncNowButton
        connectionId={connectionId}
        connectorId={connectorId}
        displayName={displayName}
        installPromptShown={installPromptShown}
        idleLabel={statusAction.label}
        retryOlderItems={statusAction.retryOlderItems}
        initialRunning={running}
        variant={statusAction.filled ? "default" : "outline"}
      />
    );
  }
  if (statusAction?.kind === "set_up_again") {
    return <Link className={buttonClass({ tone: "filled" })} href={addSourceHrefForConnector(connectorId)}>Set up again</Link>;
  }
  if (statusAction?.kind === "sync_again") {
    return <SyncAgain action={reactivateConnectionAction} connectionId={connectionId ?? routeConnectionId} sourceKind={sourceKind} totalRecords={totalRecords} totalRecordsState={totalRecordsState} />;
  }
  if (statusAction?.kind === "resume") {
    return <ResumeConnectionButton connectionId={connectionId} filled={statusAction.filled} label={statusAction.label} />;
  }
  if (statusAction?.kind === "repair_sign_in") {
    return <Link className={buttonClass({ tone: statusAction.filled ? "filled" : "outlined" })} href={browserSessionRepairHref ?? storedCredentialUpdateHref ?? credentialUpdateHref ?? addSourceHrefForConnector(connectorId)}>{statusAction.label}</Link>;
  }
  if (statusAction?.kind === "repair_credential" && credentialUpdateHref) {
    return <Link className={buttonClass({ tone: statusAction.filled ? "filled" : "outlined" })} href={credentialUpdateHref}>{statusAction.label}</Link>;
  }
  if (statusAction?.kind === "continue_setup") {
    return <form action={resumeSetupConnectionAction}><input name="connection_id" type="hidden" value={routeConnectionId} /><PendingButton type="submit" tone={statusAction.filled ? "filled" : "outlined"} pendingLabel="Working…">{statusAction.label}</PendingButton></form>;
  }
  if (statusAction?.kind === "install") {
    return <ConnectorInstallPrompt actionLabel={statusAction.label} actionTone={statusAction.filled ? "filled" : "outlined"} connectorKey={installKey} displayName={displayName} routeId={connectionId ?? connectorId} variant="inline" />;
  }
  if (statusAction?.kind === "view_device") {
    const device = sourceInstances[0];
    return device ? <Link className="text-sm text-primary hover:underline" href={`/device-exporters#${encodeURIComponent(device.device_id)}`}>View this device</Link> : null;
  }
  if (statusAction?.kind === "review_setup" || statusAction?.kind === "retry_first_sync" || statusAction?.kind === "review_result") {
    return renderedOwnerAction ? (
      <RenderedVerdictHeaderAction action={renderedOwnerAction} browserSessionRepairHref={browserSessionRepairHref} connectionId={connectionId} connectorId={connectorId} credentialUpdateHref={credentialUpdateHref} displayName={displayName} filled={statusAction.filled} installPromptShown={installPromptShown} label={statusAction.label} running={running} storedCredentialUpdateHref={storedCredentialUpdateHref} />
    ) : statusAction.kind === "retry_first_sync" ? (
      <SyncNowButton
        connectionId={connectionId}
        connectorId={connectorId}
        displayName={displayName}
        installPromptShown={installPromptShown}
        idleLabel={statusAction.label}
        initialRunning={running}
        variant={statusAction.filled ? "default" : "outline"}
      />
    ) : null;
  }
  return null;
}

function ResumeConnectionButton({ connectionId, filled, label }: { connectionId: string | null; filled: boolean; label: string }) {
  return <form action={resumeConnectionAction}><input name="connection_id" type="hidden" value={connectionId ?? ""} /><PendingButton type="submit" tone={filled ? "filled" : "outlined"} pendingLabel="Working…">{label}</PendingButton></form>;
}

function reauthActionPresentation({
  action,
  browserSessionRepairHref,
  connectorId,
  credentialUpdateHref,
  storedCredentialUpdateHref,
}: {
  action: RefRequiredAction;
  browserSessionRepairHref: string | null;
  connectorId: string;
  credentialUpdateHref: string | null;
  storedCredentialUpdateHref: string | null;
}): { href: string; label: string; title: string } {
  const fallbackHref = credentialUpdateHref ?? addSourceHrefForConnector(connectorId);
  switch (action.surface?.kind) {
    case "stored_credential":
      return {
        href: storedCredentialUpdateHref ?? fallbackHref,
        label: "Update credential",
        title: `Replace this data source’s sign-in details. ${recordsKept("en-US")} Your sync history and schedule are kept.`,
      };
    case "browser_session":
      return {
        href: browserSessionRepairHref ?? fallbackHref,
        label: action.cta,
        title: `Open the secure sign-in session for this data source. ${recordsKept("en-US")} Your sync history and schedule are kept.`,
      };
    case "provider_interaction":
      // The interaction dock lives on the RUN, not the connection: a provider
      // interaction (OTP, CAPTCHA, device approval, manual sign-in) can only be
      // completed while that run is still waiting, and the run's assistance
      // window expires. Without this case the chip fell to `default` and sent
      // the owner to the add-source page — a live "Complete the requested
      // action" prompt that led away from the only surface that could satisfy
      // it, while the run timed out. `target.run_id` is already on the action
      // (`exactSyncTargetFromAttention`), so the destination needs no new data.
      return {
        href:
          action.target?.kind === "sync" && action.target.run_id
            ? `/sync-history/${encodeURIComponent(action.target.run_id)}/stream`
            : fallbackHref,
        label: action.cta,
        title: "Open the active sync and complete the step this provider is waiting on.",
      };
    default:
      return {
        href: fallbackHref,
        label: action.cta,
        title: "Repair this data source while keeping its records, sync history, and schedule when supported.",
      };
  }
}

function RenderedVerdictHeaderAction({
  action,
  browserSessionRepairHref,
  connectionId,
  connectorId,
  credentialUpdateHref,
  displayName,
  filled,
  installPromptShown,
  label,
  running,
  storedCredentialUpdateHref,
}: {
  action: RefRequiredAction;
  browserSessionRepairHref: string | null;
  connectionId: string | null;
  connectorId: string;
  credentialUpdateHref: string | null;
  displayName: string;
  filled: boolean;
  installPromptShown: boolean;
  label?: string;
  running: boolean;
  storedCredentialUpdateHref: string | null;
}) {
  if (action.audience !== "owner" || action.satisfied_when.kind === "none") {
    return null;
  }
  if (action.kind === "reauth") {
    const repair = reauthActionPresentation({
      action,
      browserSessionRepairHref,
      connectorId,
      credentialUpdateHref,
      storedCredentialUpdateHref,
    });
    return (
      <Link
        className={buttonClass({ tone: filled ? "filled" : "outlined" })}
        data-testid="detail-action-rendered-verdict"
        href={repair.href}
        title={repair.title}
      >
        {label ?? repair.label}
      </Link>
    );
  }
  if (action.kind === "add_info") {
    // A device-local recovery (stalled outbox: the owner runs commands on the
    // host that holds the data) is NOT navigable — there is nothing to click in
    // the dashboard, because the dashboard cannot run a command on the owner's
    // device. Linking it to /runs sends the owner in a circle (detail → runs →
    // detail) chasing a button that can't act. Render it as non-clickable
    // guidance that points to the recovery commands in the diagnostics panel
    // below, the only place the owner can actually act.
    // biome-ignore lint/suspicious/noUnnecessaryConditions: the receiver here is a genuinely optional/nullable type per its declared interface; tsc rejects removing this guard.
    if (action.remediation?.target.kind === "local_device") {
      return <p className="pdpp-body text-muted-foreground">Check DataConnect on the computer that holds this data for a message about what stopped this data source.</p>;
    }
    // A non-device add_info is only clickable when the server attached a
    // validated exact sync target from structured attention. Otherwise the
    // action remains plain text; the console must not invent a generic
    // /syncs fallback for a connection-scoped owner prompt.
    if (action.target?.kind !== "sync") {
      return (
        <span
          className="pdpp-caption max-w-[18rem] text-right text-muted-foreground"
          data-testid="detail-action-rendered-verdict"
        >
          {label ?? action.cta}
        </span>
      );
    }
    // A validated sync target is NOT enough on its own: the run must still be
    // waiting. `exactSyncTargetFromAttention` reads `run_id` off the attention
    // record with no liveness check, and an `expired` record keeps its `run_id`
    // forever — so a concluded run still produced a `/syncs/<id>` link. The
    // owner clicked "Complete the requested action" and nothing happened,
    // because the run that owned the interaction had already ended and taken
    // the interaction with it (production, ChatGPT alex.roe@example.com: three
    // consecutive `expired` attention records, each still carrying a run id).
    //
    // With no live run there is nothing to complete. The honest destination is
    // the surface that can re-establish the session so a NEW run can ask again.
    if (!running) {
      return browserSessionRepairHref === null ? (
        <span
          className="pdpp-caption max-w-[18rem] text-right text-muted-foreground"
          data-action-stale-target="true"
          data-testid="detail-action-rendered-verdict"
        >
          {label ?? action.cta} — no sync is waiting right now
        </span>
      ) : (
        <Link
          className={buttonClass({ tone: filled ? "filled" : "outlined" })}
          data-action-stale-target="true"
          data-testid="detail-action-rendered-verdict"
          href={browserSessionRepairHref}
          title="No sync is waiting right now. Open the secure browser session to sign in again; the next sync will pick up from there."
        >
          {label ?? action.cta}
        </Link>
      );
    }
    return (
      <Link
        className={buttonClass({ tone: filled ? "filled" : "outlined" })}
        data-testid="detail-action-rendered-verdict"
        href={`/sync-history/${encodeURIComponent(action.target.run_id)}${label === FINISH_THE_STEP ? "/stream" : ""}`}
      >
        {label ?? action.cta}
      </Link>
    );
  }
  return (
    <SyncNowButton
      connectionId={connectionId}
      connectorId={connectorId}
      displayName={displayName}
      installPromptShown={installPromptShown}
      idleLabel={label ?? action.cta}
      initialRunning={running}
      runningLabel="Repair running"
      title="Starts a sync for this data source to satisfy the server’s required action."
      variant={filled ? "default" : "outline"}
    />
  );
}

function AcquisitionCoverageSection({
  connectionId,
  coverage,
  language,
  now,
  zone,
}: {
  connectionId: string;
  coverage: RefAcquisitionCoverageSummary | null;
  language: string;
  now: number;
  zone: PersonZone;
}) {
  const batches = coverage?.recent_batches ?? [];
  if (batches.length === 0) {
    return null;
  }
  return (
    <RowGroup
      label="What was collected"
      note="Recent imports and device transfers, including repeated files, older exports, and missing media."
    >
      <DataList ariaLabel="Collected batches">
        {batches.map((batch, index) => (
          <AcquisitionBatchRow batch={batch} connectionId={connectionId} key={batch.batch_id} latest={index === 0} language={language} now={now} zone={zone} />
        ))}
      </DataList>
    </RowGroup>
  );
}

function AcquisitionBatchRow({
  batch,
  connectionId,
  latest,
  language,
  now,
  zone,
}: {
  batch: RefAcquisitionBatchSummary;
  connectionId: string;
  latest: boolean;
  language: string;
  now: number;
  zone: PersonZone;
}) {
  const lane = acquisitionMethodLabel(batch.acquisition_method);
  const countLabel = acquisitionBatchCountLabel(batch, language);
  const rangeLabel = acquisitionBatchRangeLabel(batch, zone, language, now);
  const mediaLabel = acquisitionMediaCoverageLabel(batch.media_coverage);
  return (
    <li className="px-3 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <p className="pdpp-body font-medium text-foreground">
            {lane}
            {latest ? <span className="pdpp-caption ml-2 text-muted-foreground">Latest</span> : null}
          </p>
          <p className="pdpp-caption mt-0.5 break-words text-muted-foreground">
            {[batch.uploaded_file_name, batch.detected_format, rangeLabel].filter(Boolean).join(" · ")}
          </p>
          <p className="pdpp-caption mt-1 text-muted-foreground">
            {[batch.status, countLabel, mediaLabel].filter(Boolean).join(" · ")}
          </p>
          {batch.warnings.length > 0 ? (
            <ul className="pdpp-caption mt-2 list-disc space-y-1 pl-4 text-attention">
              {batch.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}
        </div>
        <Link
          className={buttonClass({ tone: "outlined" })}
          href={`/connect/status/${encodeURIComponent(connectionId)}`}
        >
          Open receipt
        </Link>
      </div>
    </li>
  );
}

function acquisitionMethodLabel(method: string | null): string {
  switch (method) {
    case "owner_artifact":
      return "Imported export";
    case "device_sync":
      return "Device sync";
    case "device_backup":
      return "Device backup import";
    case "browser_polyfill":
      return "Browser sync";
    case "provider_api":
      return "Service API window";
    default:
      return method ? method.replaceAll("_", " ") : "Acquisition batch";
  }
}

function acquisitionBatchCountLabel(batch: RefAcquisitionBatchSummary, language: string): string | null {
  const parts = [
    countPart(batch.accepted_count, "accepted", language),
    countPart(batch.duplicate_count, "duplicate", language),
    countPart(batch.skipped_count, "skipped", language),
    countPart(batch.failed_count, "failed", language),
  ].filter((part): part is string => part !== null);
  if (parts.length > 0) {
    return parts.join(" · ");
  }
  return countPart(batch.parsed_count, "parsed", language);
}

function countPart(count: number | null, label: string, language: string): string | null {
  if (typeof count !== "number" || count <= 0) {
    return null;
  }
  return `${formatCount(count, language)} ${label}`;
}

function sourceTimeLabel(value: string | null | undefined, person: PersonDateSettings): string | null {
  if (!value) return null;
  const words = formatRelative(value, Date.now(), person);
  return words === TIME_NOT_AVAILABLE ? null : words;
}

function acquisitionBatchRangeLabel(batch: RefAcquisitionBatchSummary, zone: PersonZone, language: string, now: number): string | null {
  if (!(batch.date_range.start || batch.date_range.end)) {
    return null;
  }
  return `${sourceDateLabel(batch.date_range.start, zone, language, now) ?? "unknown"} to ${sourceDateLabel(batch.date_range.end, zone, language, now) ?? "unknown"}`;
}

function acquisitionMediaCoverageLabel(mediaCoverage: unknown): string | null {
  if (!mediaCoverage || typeof mediaCoverage !== "object") {
    return null;
  }
  const { status } = mediaCoverage as { status?: unknown };
  return typeof status === "string" && status.length > 0 ? `media ${status.replaceAll("_", " ")}` : null;
}

/**
 * Latest syncs section with optional auto-paused banner. Extracted to keep
 * `ConnectorPageView` under the cognitive complexity budget while containing
 * the conditional branches needed for the banner and run rows.
 */
function RecentRunsSection({ historyHref, language, name, now, recentRuns, zone }: { historyHref: string; language: string; name: string; now: number; recentRuns: RunSummary[]; zone: PersonZone }) {
  if (recentRuns.length === 0) return null;
  return (
    <RowGroup action={<Link className="text-primary hover:underline" href={historyHref}>All syncs of {name}</Link>} label="Sync history">
      {recentRuns.slice(0, 3).map((r) => (
        <Row
          href={`/sync-history/${encodeURIComponent(r.run_id)}`}
          key={r.run_id}
          label="sync"
          name={syncOutcome(r)}
          time={sourceDateLabel(r.first_at, zone, language, now) ?? "Time unavailable"}
        />
      ))}
    </RowGroup>
  );
}

function isRunningSync(sync: RunSummary): boolean {
  return isActiveOrRawRunStatus(sync.status);
}

function syncOutcome(sync: RunSummary): string {
  if (isFinishedRunStatus(sync.status)) return "Finished";
  if (isDetailStoppedRunStatus(sync.status)) return "Stopped";
  if (isFailedRunStatus(sync.status)) return "Failed";
  // A sync that is waiting for the person is not "In progress": the run is still open, but nothing moves until they act.
  if (sync.needs_input || isWaitingForPersonRunStatus(sync.status)) return NEEDS_YOU;
  if (isRunningSync(sync)) return "In progress";
  return "Stopped";
}

/**
 * Source-pressure cooldown is intentionally not the default sync path: the
 * source has asked PDPP to slow down, so an ordinary run should wait. The owner
 * still gets a separate, named override on the detail page because the backend
 * supports `force: true`; keeping it separate prevents an accidental click from
 * bypassing provider safety.
 */
function CooldownPrimaryAction({
  action,
  connectionId,
  connectorId,
  displayName,
  installPromptShown,
  running,
}: {
  action: Extract<PrimaryRowAction, { kind: "cooldown_wait" }>;
  connectionId: string | null;
  connectorId: string;
  displayName: string;
  installPromptShown: boolean;
  running: boolean;
}) {
  return (
    <div className="flex flex-col items-end gap-1">
      <span
        className="pdpp-caption max-w-[18rem] text-right text-muted-foreground"
        data-testid="detail-action-cooldown-wait"
      >
        {action.label}
      </span>
      <SyncNowButton
        connectionId={connectionId}
        connectorId={connectorId}
        displayName={displayName}
        installPromptShown={installPromptShown}
        force
        idleLabel="Force run anyway"
        initialRunning={running}
        title="Bypasses the provider-pressure cooldown. It may fail or cause more throttling."
        variant="outline"
      />
    </div>
  );
}

/**
 * Identity line under the connector title. Surfaces:
 * - the durable `connection_id` (also the records-route key);
 * - the connector type when it differs from the connection id (legacy single-instance rows);
 * - the manifest's `provider_id` when present;
 * - the bound device label(s) so two filesystem-class instances of the
 *   same connector type are visually distinguishable.
 *
 * Kept as a small helper to keep `ConnectorPage` under the cognitive
 * complexity budget while still rendering JSX inline.
 */
function ConnectionIdentityLine({
  connectionId,
  connectorId,
  deviceLabels,
  language,
  providerId,
}: {
  connectionId: string;
  connectorId: string;
  deviceLabels: readonly string[];
  language: string;
  providerId: string | null;
}) {
  return (
    <>
      <span className="inline-flex max-w-full flex-wrap items-center gap-1 align-middle" data-testid="connection-id-disclosure">
        <span>Connection ID:</span>
        <span className="inline-flex min-w-0 items-center gap-1">
          <code className="break-all font-mono text-xs">{connectionId}</code>
          <CopyButton ariaLabel="Copy connection ID" value={connectionId} />
        </span>
      </span>
      {connectionId === connectorId ? null : <p>Type: {formatConnectorKeyForDisplay(connectorId)}</p>}
      {providerId ? <p>Service ID: {providerId}</p> : null}
      {deviceLabels.length > 0 ? (
        <p data-testid="records-device-labels">
          {countForm(deviceLabels.length, { one: "Device", other: "Devices" })}: {joinList(deviceLabels, language)}
        </p>
      ) : null}
    </>
  );
}

/**
 * Pause control for a connection that is actively collecting. Deliberately
 * NOT in the danger zone with revoke/delete, and deliberately unconfirmed:
 * pause changes no data and is undone by one click on the same page, so the
 * confirmation ceremony those destructive actions require would be friction
 * with nothing to protect. The copy names the reversibility and contrasts
 * pause with revoke, so the owner can tell the two apart before acting.
 */
function PauseConnectionSection({ connectionId, language }: { connectionId: string | null; language: string }) {
  // Keep the group’s normal row padding when this row submits a form.
  return (
    <div>
      <form action={pauseConnectionAction}>
        {connectionId ? <input name="connection_id" type="hidden" value={connectionId} /> : null}
        <Row label="pause" name="Pause syncing" second={`Stops checking for now. ${recordsKept(language)}`} submit testId="detail-action-pause-connection" />
      </form>
    </div>
  );
}

function summarizeSourceInstancesForHeader(sourceInstances: readonly DeviceSourceInstance[]): {
  accountDeviceLabels: string[];
  deviceLabels: string[];
} {
  const accountDeviceLabels: string[] = [];
  const deviceLabels: string[] = [];
  for (const source of sourceInstances) {
    const accountLabel = source.display_name ?? source.local_binding_name;
    if (
      typeof accountLabel === "string" &&
      accountLabel.length > 0 &&
      accountLabel !== source.device_id &&
      !accountDeviceLabels.includes(accountLabel)
    ) {
      accountDeviceLabels.push(accountLabel);
    }
    const label = accountLabel ?? source.device_id;
    if (typeof label === "string" && label.length > 0) {
      deviceLabels.push(label);
    }
  }
  return { accountDeviceLabels, deviceLabels };
}

function errorMessage(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.message;
  }
  return String(reason);
}

// ─── Surface 3: Auto-paused banner in the run timeline ───────────────────────

/**
 * Amber banner shown at the top of the run timeline when the scheduler has
 * entered back-off after consecutive failures.
 *
 * Design: §D.4 of the mocks. The banner sits above the run rows (before the
 * list), converting a wall of red rows into a legible "the system noticed;
 * here's what it did" moment. The terminal (`blocked`) variant is red-tinted.
 */
function AutoPausedBannerRow({ banner, connectorId, person }: { banner: AutoPausedBanner; connectorId: string; person: PersonDateSettings }) {
  const failures = banner.consecutiveFailures;
  const failureNoun = countWords(failures, { one: "failed sync", other: "failed syncs" }, person.language);

  return (
    <p className="px-3 py-3 text-sm text-muted-foreground" data-testid="auto-paused-banner-row">
      {banner.isTerminal ? (
        <>
          Automatic syncing is paused after {failureNoun}.{" "}
            <Link className="underline hover:no-underline" href={addSourceHrefForConnector(connectorId)}>
              Start a new setup
            </Link>
        </>
      ) : (
        <>
          Automatic syncing paused after {failureNoun}.
          {sourceTimeLabel(banner.nextRunAt, person) ? (
            <> Next attempt {sourceTimeLabel(banner.nextRunAt, person)}.</>
          ) : null}
        </>
      )}
    </p>
  );
}

export function ScheduleSummary({ displayName, lastSuccessfulAt = null, overdueStatedAbove = false, schedule, scheduleError, sourceInstances, now = new Date(), disconnected = false, paused = false, showDeviceLink=true, asLink = false, connectorImplementation, person }: {
  connectorImplementation?: RefConnectorSummary["connector_implementation"];
  /** The page's status sentence already says the overdue sentence (`SourceStateSentence.overdueScheduleStated`): this section does not say it again. */
  overdueStatedAbove?: boolean;
  asLink?: boolean; displayName: string; lastSuccessfulAt?: string | null; schedule: RefSchedule | null; scheduleError: string | null; sourceInstances: DeviceSourceInstance[]; now?: Date; disconnected?: boolean; paused?: boolean; showDeviceLink?:boolean; person: PersonDateSettings;
}) {
  const notInstalled = isConnectorNotInstalled({ connector_implementation: connectorImplementation });
  let installText = `Not checked until ${displayName} is repaired.`;
  if (connectorImplementation?.state === "restoring") {
    installText = "Not checked while DataConnect restores this connection.";
  } else if (connectorImplementation?.state === "not_published") {
    installText = `Not checked because ${displayName} can’t sync in this version of DataConnect yet.`;
  } else if (connectorImplementation?.state === "catalog_unavailable") {
    installText = "Not checked while DataConnect can’t check the connector catalog.";
  }
  const overdueText = !scheduleError && !disconnected && !paused && !notInstalled ? overdueScheduleSentence(displayName, schedule, now, lastSuccessfulAt, person) : null;
  const overdue = overdueText !== null;
  const saidAbove = overdue && overdueStatedAbove;
  const text = disconnected ? "Not checked while disconnected." : notInstalled ? installText : paused ? "Not checked while paused." : saidAbove ? null : overdueText ?? scheduleSentence(displayName, scheduleError ? undefined : schedule);
  const next = !overdue && !disconnected && !paused && !notInstalled && schedule?.enabled && schedule.effective_mode !== "manual" && schedule.next_due_at && new Date(schedule.next_due_at).getTime() > now.getTime() ? sourceTimeLabel(schedule.next_due_at, person) : null;
  const device = sourceInstances[0];
  const deviceName = collectorDeviceName(device?.device_display_name ?? device?.local_binding_name, displayName);
  const heard = sourceTimeLabel(device?.last_heartbeat_at, person);
  if (!text && !next && !saidAbove && !(device && deviceName && heard)) return null;
  const said = Boolean(text || next || (device && deviceName && heard));
  if (asLink) return <>
    <Row name="Schedule" href="/schedules" second={said ? <span data-testid="source-schedule-summary">{text}{next ? ` Next check ${next}.` : ""}{device && deviceName && heard ? ` It runs on ${deviceName}, last heard from ${heard}.` : ""}</span> : undefined} />
    {device && deviceName && heard && showDeviceLink ? <Row name="View this device" href={`/device-exporters#${encodeURIComponent(device.device_id)}`} /> : null}
  </>;
  return <RowGroup label="Schedule" action={disconnected ? undefined : <Link className="text-primary hover:underline" href="/schedules">Change</Link>}>
    {text ? <p className="pdpp-body text-muted-foreground" data-testid="source-schedule-summary">{text}</p> : null}
    {next ? <p className="text-sm text-muted-foreground">Next check {next}.</p> : null}
    {device && deviceName && heard ? <p className="text-sm text-muted-foreground">It runs on {deviceName}, last heard from {heard}. {showDeviceLink ? <Link className="underline underline-offset-4 hover:text-foreground" href={`/device-exporters#${encodeURIComponent(device.device_id)}`}>View this device</Link> : null}</p> : null}
  </RowGroup>;
}

function CredentialRepairLinks({
  revoked,
  setupFailed,
  storedCredentialUpdateHref,
  hasStaticSecretCredentialUpdate,
  label,
  noun,
  topButtonShown,
  extra,
}: {
  /** Set when the capture is an optional extra: its own page and its own words, never a sign-in to replace. */
  extra: { href: string; words: string; second: string } | null;
  /** The saved secret's one name ("key" or "sign-in details"). */
  noun: string;
  /** The top of the page already offers this step: Manage does not repeat the button. */
  topButtonShown: boolean;
  /** The same words the row and the status line use for this step. */
  label: string;
  revoked: boolean;
  setupFailed: boolean;
  storedCredentialUpdateHref: string | null;
  hasStaticSecretCredentialUpdate: boolean;
}) {
  if (extra && !setupFailed) return revoked ? null : <Row href={extra.href} label="replace-sign-in" name={extra.words} second={extra.second} />;
  if (setupFailed || topButtonShown) return null;
  return storedCredentialUpdateHref && !revoked && hasStaticSecretCredentialUpdate ? (
    <Row href={storedCredentialUpdateHref} label="replace-sign-in" name={label} second={`Replace the saved ${noun}. ${recordsKept("en-US")}`} />
  ) : null;
}
