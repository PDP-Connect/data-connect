// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { notFound } from "next/navigation";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { LivePoller } from "../../../components/live-poller.tsx";
import { existingSourcesForConnector } from "../../../components/existing-sources-by-connector.ts";
import {
  getConnectionSetupStatus,
  getConnectorSchedule,
  getRunTimeline,
  getRunStatus,
  RefNotFoundError,
  RefRequestError,
} from "../../../lib/ref-client.ts";
import { readServerData } from "../../../lib/server-read.ts";
import { refErrorCode } from "../../../lib/static-secret-refusal.ts";
import { listConnectorManifests } from "../../../lib/rs-client.ts";
import { resumeConnectionAction } from "../../../sources/[connector]/actions.ts";
import { findManifestForConnectorId } from "../../../sources/lib/relationships.ts";
import { getCollectedKinds, getCollectionTerminalEvent } from "../../../syncs/[runId]/collected-kinds.ts";
import { extractKnownGapsFromEventData, extractTerminalKnownGaps } from "../../../lib/run-gaps.ts";
import { hasResolvedBrowserSurfaceAssistance } from "../../../lib/run-assistance.ts";
import { FirstSyncBody } from "./first-sync-body.tsx";
import { setupStatusName } from "./setup-status-name.ts";
import { type FirstSyncFacts, firstSyncOutcome, scheduleReadApplies } from "./first-sync-outcome.ts";

import { flowPreview, flowPreviewState, previewStatus, previewFacts } from "../../flow-preview.ts";

export const dynamic = "force-dynamic";

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** The terminal event's connector error as the list row's run summary carries it: code, message, retryable. */
function terminalConnectorError(event: ReturnType<typeof getCollectionTerminalEvent>): unknown {
  const data = event?.data;
  if (!data || typeof data.connector_error_code !== "string") return undefined;
  return { code: data.connector_error_code, message: data.connector_error_message ?? null, retryable: data.connector_error_retryable ?? null };
}

async function readFacts(
  status: Awaited<ReturnType<typeof getConnectionSetupStatus>>,
  streams: FirstSyncFacts["streams"]
): Promise<FirstSyncFacts & { readUnavailable: boolean }> {
  const runId = status.run?.run_id;
  // The schedule endpoint only accepts active connections. A draft can already be syncing.
  const scheduleReadPromise = scheduleReadApplies(status)
    ? readServerData(
      getConnectorSchedule(status.connector_id, { connectorInstanceId: status.connection_id }),
      // The connection can be paused or disconnected after the setup status was read.
      (error) => error instanceof RefRequestError && error.status === 400 &&
        refErrorCode(error.bodyText) === "connector_instance_inactive",
    )
    : Promise.resolve({ available: true as const, data: undefined });
  // Same read the data source's own page makes. A failed read stays unknown
  // (undefined); the server having no schedule is null, which the list calls "Manual".
  const [timelineRead, scheduleRead, runStatusRead] = await Promise.all([
    readServerData(runId ? getRunTimeline(runId) : Promise.resolve(null)),
    scheduleReadPromise,
    readServerData(runId ? getRunStatus(runId) : Promise.resolve(null)),
  ]);
  const timeline = timelineRead.available ? timelineRead.data : null;
  const schedule = scheduleRead.available ? scheduleRead.data : undefined;
  const runStatus = runStatusRead.available ? runStatusRead.data : null;
  const kinds = timeline ? getCollectedKinds(getCollectionTerminalEvent(timeline.events)) : null;
  return { readUnavailable: !timelineRead.available || !scheduleRead.available || !runStatusRead.available, streams, kinds, schedule, gaps: runStatus ? extractKnownGapsFromEventData(runStatus).gaps : timeline ? extractTerminalKnownGaps(timeline.events).gaps : [], failureReason: runStatus?.terminal_reason ?? runStatus?.failure?.reason, connectorError: timeline ? terminalConnectorError(getCollectionTerminalEvent(timeline.events)) : undefined, runStatus: runStatus?.status, signedIn: timeline ? hasResolvedBrowserSurfaceAssistance(timeline.events) : false };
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
  if (preview) return <RecordroomShellWithPalette><FirstSyncBody connectionId={flowPreview.connectionId} connectorId={flowPreview.connector.connectorId} name={flowPreview.connector.displayName} outcome={firstSyncOutcome(previewStatus(preview), flowPreview.connector.displayName, previewFacts(preview))} preview resumeAction={resumeConnectionAction} /></RecordroomShellWithPalette>;

  const status = await getConnectionSetupStatus(connectionId, runId ?? null).catch((err) => {
    if (err instanceof RefNotFoundError) {
      notFound();
    }
    throw err;
  });

  const manifest = findManifestForConnectorId(await listConnectorManifests(), status.connector_id);
  const name = await setupStatusName(status, manifest?.display_name, existingSourcesForConnector);
  const facts = await readFacts(status, manifest?.streams as FirstSyncFacts["streams"]);
  const outcome = firstSyncOutcome(status, name, facts);
  return (
    <RecordroomShellWithPalette>
      {facts.readUnavailable ? <p role="alert">Couldn’t load all sync details. Reload to try again.</p> : null}
      <LivePoller enabled={status.pending || status.running || outcome.kind === "running" || outcome.kind === "needs-you"} />
      <FirstSyncBody
        connectionId={status.connection_id}
        connectorId={status.connector_id}
        icon={manifest?.icon}
        name={name}
        outcome={outcome}
        resumeAction={resumeConnectionAction}
      />
    </RecordroomShellWithPalette>
  );
}
