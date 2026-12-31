// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "../../../components/button.tsx";
import { CANT_REACH_DATACONNECT } from "../../../components/server-unreachable-words.ts";
import type { Viewport } from "next";
import { unstable_rethrow, notFound, redirect } from "next/navigation";
import { readServerData, optionalServerData } from "../../../lib/server-read.ts";
import { ReferenceServerUnreachableError } from "../../../lib/owner-token.ts";
import {
  getConnectionSetupStatus,
  getStaticSecretSetupIfAny,
  getRunStatus,
  getRunTimeline,
  getConnectionUploadForRun,
  listConnectorSummaries,
  type RunStatusEnvelope,
  type SpineEvent,
  type TimelineEnvelope,
} from "../../../lib/ref-client.ts";
import { listConnectorManifests } from "../../../lib/rs-client.ts";
import {
  getCurrentBrowserSurfaceAssistance,
  getCurrentRunAssistance,
  hasActiveBrowserSurface,
  hasResolvedBrowserSurfaceAssistance,
  pendingCodeAssistance,
  requiresBrowserSurfaceAssistance,
} from "../../../lib/run-assistance.ts";
import {
  buildConnectorContext,
  type ConnectorContext,
  resolveConnectorSummaryRouteId,
} from "../../../syncs/[runId]/stream/connector-context-resolution.ts";
import { awaitsBrowserLogin } from "../../../connect/status/[connectionId]/first-sync-outcome.ts";
import { normalizeInteractionPrompt } from "../../../syncs/[runId]/stream/interaction-prompt.ts";
import {
  assistanceWhileRunning,
  selectNoAssistanceStreamState,
} from "../../../syncs/[runId]/stream/stream-state.ts";
import { ResolvedSurface, StreamSurface } from "../../../syncs/[runId]/stream/stream-viewer.tsx";

import { flowPreviewState } from "../../../connect/flow-preview.ts";

import { ExternalApprovalSurface, PreparingBrowserSurface, SignInDetailsSurface, SignInFrame } from "../../../syncs/[runId]/stream/sign-in-parts.tsx";
import { setupStatusHref, signInDestination } from "../../../syncs/[runId]/stream/sign-in-flow.ts";

import { projectCredentialInteraction } from "../../../syncs/[runId]/credential-interaction.ts";
import { SignInPreview } from "../../../syncs/[runId]/stream/sign-in-preview.tsx";
import { PAGE_LOST_CONTACT } from "../../../lib/connect-error-words.ts";

export const dynamic = "force-dynamic";
export const viewport: Viewport = {
  initialScale: 1,
  interactiveWidget: "overlays-content",
  viewportFit: "cover",
  width: "device-width",
};

function getConnectorIdFromTimeline(events: SpineEvent[]): string | null {
  const fromRuntime = events.find((e) => e.actor_type === "runtime")?.actor_id ?? null;
  if (fromRuntime) {
    return fromRuntime;
  }
  for (const ev of events) {
    const candidate = (ev.data as { connector_id?: unknown } | null)?.connector_id;
    if (typeof candidate === "string" && candidate.length > 0) {
      return candidate;
    }
  }
  return null;
}

function getConnectorInstanceIdFromTimeline(events: SpineEvent[]): string | null {
  for (const ev of events) {
    const data = ev.data as {
      connection_id?: unknown;
      connector_instance_id?: unknown;
      source?: { connection_id?: unknown } | null;
    } | null;
    const candidates = [data?.connector_instance_id, data?.connection_id, data?.source?.connection_id];
    const match = candidates.find(
      (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0
    );
    if (match) {
      return match;
    }
  }
  return null;
}

async function resolveConnectorContext(
  connectorId: string | null,
  connectorInstanceId: string | null
): Promise<ConnectorContext | null> {
  if (!connectorId) {
    return null;
  }
  try {
    // The connection is already known (from the run timeline), so scope the
    // read to that one connection instead of fetching the whole fleet and
    // filtering client-side. The reference resolves exact connection identity
    // first and falls back to an unambiguous connector-id match, the same
    // resolution `connection-route.ts` relies on for the records subpage.
    const {
      data: [match],
    } = await listConnectorSummaries({
      connectionRouteId: resolveConnectorSummaryRouteId(connectorId, connectorInstanceId),
    });
    return buildConnectorContext(connectorId, match);
  } catch (error) { unstable_rethrow(error);
    return buildConnectorContext(connectorId, undefined);
  }
}

/** Done on one sign-in step does not finish setup: the connector may ask for another step a moment later. */
async function signInIsStillOpen(connectorInstanceId: string, runId: string): Promise<boolean> {
  return awaitsBrowserLogin((await getConnectionSetupStatus(connectorInstanceId, runId)).setup_state);
}

async function renderNoAssistanceSurface({
  connector,
  currentAssistance,
  envelope,
  connectorInstanceId,
  runId,
  runStatus,
  credentialFields,
  statusHref,
}: {
  credentialFields: ReturnType<typeof projectCredentialInteraction>["fields"];
  connector: ConnectorContext | null;
  currentAssistance: ReturnType<typeof getCurrentRunAssistance>;
  connectorInstanceId: string | null;
  envelope: TimelineEnvelope;
  runId: string;
  runStatus: RunStatusEnvelope | null;
  statusHref: string;
}) {
  const state = selectNoAssistanceStreamState({ runHandleStatus: runStatus?.status ?? null, terminalStatus: envelope.terminal_status });
  if (state === "ended") redirect(statusHref);
  if (currentAssistance?.ownerAction === "act_elsewhere" && currentAssistance.responseContract === "none") return <ExternalApprovalSurface connector={connector} message={currentAssistance.message} runId={runId} />;
  if (currentAssistance?.kind === "credentials") return <SignInDetailsSurface connector={connector} fields={credentialFields} interactionId={currentAssistance.id} message={currentAssistance.message} runId={runId} />;
  if (state === "running" && connectorInstanceId && (await signInIsStillOpen(connectorInstanceId, runId))) {
    return <PreparingBrowserSurface connector={connector} runId={runId} />;
  }
  if (state === "resolved" || hasResolvedBrowserSurfaceAssistance(envelope.events)) return <ResolvedSurface connector={connector} runId={runId} statusHref={statusHref} />;
  if ((currentAssistance && requiresBrowserSurfaceAssistance(currentAssistance)) || hasActiveBrowserSurface(envelope.events)) return <PreparingBrowserSurface connector={connector} runId={runId} />;
  const destination = signInDestination(state, statusHref);
  if (destination) redirect(destination);
  return null;
}

export default async function RunInteractionStreamPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<{ _preview?: string; _state?: string; auto_open?: string }>;
}) {
  const { runId: raw } = await params;
  const runId = decodeURIComponent(raw);
  const sp = await searchParams;

  const preview = flowPreviewState("browser", sp);
  if (preview) return <SignInPreview state={preview} />;

  let envelope: TimelineEnvelope | null;
  let runStatus: RunStatusEnvelope | null;
  try {
    [envelope, runStatus] = await Promise.all([getRunTimeline(runId, { newest: true }), getRunStatus(runId)]);
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <SignInFrame connector={null} title={PAGE_LOST_CONTACT}>
          <section className="rounded-lg border border-destructive/30 p-6">
            <h1 className="pdpp-heading text-foreground">{CANT_REACH_DATACONNECT}</h1>
            <p className="mt-3 text-muted-foreground text-sm leading-6">
              Try again. If it still does not work, open Troubleshooting.
            </p>
            <div className="mt-5 flex flex-wrap gap-4 text-sm">
              <a
                className={buttonClass({ tone: "filled" })}
                href={`/sync-history/${encodeURIComponent(runId)}/stream`}
              >
                Try again
              </a>
              <a className="text-primary underline-offset-2 hover:underline" href="/settings/troubleshooting">
                Troubleshooting
              </a>
            </div>
          </section>
        </SignInFrame>
      );
    }
    throw err;
  }
  if (!envelope) {
    notFound();
    return null;
  }

  const currentAssistance = getCurrentRunAssistance(envelope.events);
  const run = {
    runHandleStatus: runStatus?.status ?? null,
    terminalStatus: envelope.terminal_status,
  };
  const codeAssistance = assistanceWhileRunning(pendingCodeAssistance(currentAssistance), run);
  const streamableAssistance = assistanceWhileRunning(getCurrentBrowserSurfaceAssistance(envelope.events), run);
  const connectorId = getConnectorIdFromTimeline(envelope.events);
  const connectorInstanceId = runStatus?.connector_instance_id ?? getConnectorInstanceIdFromTimeline(envelope.events);
  const [connector, isFileImport] = await Promise.all([
    resolveConnectorContext(connectorId, connectorInstanceId),
    connectorId && connectorInstanceId ? getConnectionUploadForRun(connectorInstanceId, runId).catch(() => false) : false,
  ]);
  const statusHref = setupStatusHref(connectorInstanceId, runId, isFileImport ? connectorId ?? undefined : undefined);
  const connectorWithIcon = connector
    ? {
        ...connector,
        icon:
          (await listConnectorManifests())
            .find(
              (manifest) =>
                manifest.connector_id === connector.connectorId || manifest.connector_key === connector.connectorId
            )?.icon ?? null,
      }
    : null;

  if (codeAssistance) {
    if (!isFileImport) redirect(`/sync-history/${encodeURIComponent(runId)}`);
    return <SignInDetailsSurface connector={connectorWithIcon}
      fields={projectCredentialInteraction(codeAssistance.fields, null).fields} interactionId={codeAssistance.id}
      kind="otp" message={normalizeInteractionPrompt(codeAssistance.message, "", true)} runId={runId} />;
  }

  const credentialSetup = currentAssistance?.kind === "credentials" && connectorId
    ? await readServerData(optionalServerData(getStaticSecretSetupIfAny(connectorId)))
    : { available: true as const, data: null };
  if (!credentialSetup.available) return <SignInFrame connector={connector} title="Sign-in options could not be loaded."><p role="alert">Sign-in options could not be loaded. <a href={`/sync-history/${encodeURIComponent(runId)}/stream`}>Try again</a>.</p></SignInFrame>;
  const credentialFields = currentAssistance?.kind === "credentials"
    ? projectCredentialInteraction(currentAssistance.fields, credentialSetup.data).fields
    : [];
  if (!streamableAssistance) {
    return await renderNoAssistanceSurface({
      connector: connectorWithIcon,
      credentialFields,
      connectorInstanceId,
      currentAssistance,
      envelope,
      runId,
      runStatus,
      statusHref,
    });
  }

  return (
    <StreamSurface
      autoOpen={sp.auto_open === "1"}
      connector={connectorWithIcon}
      interactionId={streamableAssistance.id}
      // Only an OTP step gets the code field; every other browser step keeps the manual Done dock.
      interactionKind={streamableAssistance.kind === "otp" ? "otp" : "manual_action"}
      interactionMessage={normalizeInteractionPrompt(
        streamableAssistance.message,
        `This is ${connectorWithIcon?.displayName ?? "the data source"}’s own sign-in page, in a browser that DataConnect runs for you. When you are signed in, DataConnect carries on by itself.`,
        streamableAssistance.kind === "otp"
      )}
      interactionRequiresResponse={streamableAssistance.responseContract === "response_required"}
      runId={runId}
      statusHref={statusHref}
    />
  );
}
