"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import { recordsKept } from "@pdpp/display/standing-words";
import { readPersonLanguage } from "../../history/server-day.ts";
import { APP_ACCESS_REMOVAL_FAILED } from "../../apps/app-action-words.ts";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { isSetupFailedSource } from "@pdpp/display";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { profilePurgeSentence } from "../../lib/connection-control-result.ts";
import { connectionDisplayName } from "../../lib/connection-display-name.ts";
import { connectionForRemoval, deleteRefusal } from "../../lib/delete-confirmation.ts";
import { deleteConnectionWithRunCancel } from "../../lib/delete-connection-with-run-cancel.ts";
import { buildOwnerConnectorCatalog } from "../../lib/connection-catalog.ts";
import { getConnectionSetupStatus, listConnectorSummaries, type RefConnectorSummary } from "../../lib/ref-client.ts";
import { signInReturns } from "../../lib/source-status-words.ts";
import { supportsProviderAuth } from "../../connect/provider-auth/[connectorId]/provider-auth-support.ts";
import { setupHref } from "../../connect/status/[connectionId]/connect-status-links.ts";
import {
  cancelRun,
  deleteConnection,
  deleteConnectionSchedule,
  deleteConnectorSchedule,
  pauseConnection,
  pauseConnectionSchedule,
  pauseConnectorSchedule,
  purgeConnectionBrowserProfile,
  reactivateConnection,
  resetConnectionState,
  resumeConnection,
  resumeConnectionSchedule,
  resumeConnectorSchedule,
  revokeConnection,
  runConnectionNow,
  runConnectorNow,
  saveConnectionSchedule,
  saveConnectorSchedule,
  setConnectionDisplayName,
} from "../../lib/operator-runs.ts";

// The store caps `display_name` at 200 chars; mirror that here so the
// operator gets a clear message instead of a backend 400.
const MAX_DISPLAY_NAME_LENGTH = 200;

function asString(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function connectorHref(connectorId: string, message?: string, error?: string) {
  const base = `/data-sources/${encodeURIComponent(connectorId)}`;
  const params = new URLSearchParams();
  if (message) {
    params.set("message", message);
  }
  if (error) {
    params.set("error", error);
  }
  const query = params.toString();
  return `${base}${query ? `?${query}` : ""}#operator-controls`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected connector operator action failure";
}

export async function runConnectorNowAction(formData: FormData) {
  const connectorId = asString(formData.get("connector_id"));
  const connectionId = asString(formData.get("connection_id"));
  const force = asString(formData.get("force")) === "true";
  const routeId = connectionId || connectorId;
  await requireDashboardAccess(connectorHref(routeId));
  let message: string | undefined;
  let error: string | undefined;
  try {
    const runOptions = { force };
    const result = (await (connectionId
      ? runConnectionNow(connectionId, { ...runOptions, runAdmission: "setup" })
      : runConnectorNow(connectorId, runOptions))) as {
      run_id?: string;
      trace_id?: string;
    };
    message = result.run_id ? `Run started (${result.run_id})` : "Run started";
  } catch (err) {
    error = errorMessage(err);
  }
  redirect(connectorHref(routeId, message, error));
}

export type RenameConnectionResult = { ok: true; display_name: string } | { ok: false; message: string };

export type ResetConnectionStateResult = { ok: true; run_id?: string } | { ok: false; message: string };

export async function resetAndSyncConnectionAction(connectionId: string): Promise<ResetConnectionStateResult> {
  await requireDashboardAccess(connectorHref(connectionId));
  try {
    const result = await resetConnectionState(connectionId);
    revalidatePath(`/data-sources/${encodeURIComponent(connectionId)}`);
    return { ok: true, run_id: result.run_id };
  } catch (err) {
    return { message: errorMessage(err), ok: false };
  }
}

/**
 * Owner-rename a connection's `display_name`. Rename always targets a
 * concrete connection instance (`connection_id`), never a connector type —
 * a type-scoped rename is meaningless when multiple connections share a
 * connector. Returns a discriminated result so the client island can render
 * an inline toast and refresh in place (matching `runConnectorNowAction`),
 * rather than redirecting and losing the message.
 */
export async function renameConnectionAction(
  connectionId: string | null,
  displayName: string
): Promise<RenameConnectionResult> {
  await requireDashboardAccess(connectorHref(connectionId ?? ""));
  const trimmed = displayName.trim();
  if (!connectionId) {
    return { message: "This connector has no addressable connection to rename yet.", ok: false };
  }
  if (!trimmed) {
    return { message: "Enter a label before saving.", ok: false };
  }
  if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
    return { message: `Label is too long (max ${MAX_DISPLAY_NAME_LENGTH} characters).`, ok: false };
  }
  try {
    await setConnectionDisplayName(connectionId, trimmed);
    revalidatePath("/data-sources");
    revalidatePath(`/data-sources/${encodeURIComponent(connectionId)}`);
    return { ok: true, display_name: trimmed };
  } catch (err) {
    return { message: errorMessage(err), ok: false };
  }
}

export async function saveConnectorScheduleAction(formData: FormData) {
  const connectorId = asString(formData.get("connector_id"));
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId || connectorId;
  await requireDashboardAccess(connectorHref(routeId));
  const every = asString(formData.get("every"));
  const jitter = asString(formData.get("jitter"));
  const enabled = formData.get("enabled") === "on";

  let message: string | undefined;
  let error: string | undefined;
  try {
    await (connectionId
      ? saveConnectionSchedule(connectionId, { enabled, every, jitter })
      : saveConnectorSchedule(connectorId, { enabled, every, jitter }));
    message = enabled ? "Schedule saved and enabled" : "Schedule saved as paused";
  } catch (err) {
    error = errorMessage(err);
  }
  redirect(connectorHref(routeId, message, error));
}

export async function pauseConnectorScheduleAction(formData: FormData) {
  const connectorId = asString(formData.get("connector_id"));
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId || connectorId;
  await requireDashboardAccess(connectorHref(routeId));
  let message: string | undefined;
  let error: string | undefined;
  try {
    await (connectionId ? pauseConnectionSchedule(connectionId) : pauseConnectorSchedule(connectorId));
    message = "Schedule paused";
  } catch (err) {
    error = errorMessage(err);
  }
  redirect(connectorHref(routeId, message, error));
}

export async function resumeConnectorScheduleAction(formData: FormData) {
  const connectorId = asString(formData.get("connector_id"));
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId || connectorId;
  await requireDashboardAccess(connectorHref(routeId));
  let message: string | undefined;
  let error: string | undefined;
  try {
    await (connectionId ? resumeConnectionSchedule(connectionId) : resumeConnectorSchedule(connectorId));
    message = "Schedule resumed";
  } catch (err) {
    error = errorMessage(err);
  }
  redirect(connectorHref(routeId, message, error));
}

export async function deleteConnectorScheduleAction(formData: FormData) {
  const connectorId = asString(formData.get("connector_id"));
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId || connectorId;
  await requireDashboardAccess(connectorHref(routeId));
  let message: string | undefined;
  let error: string | undefined;
  try {
    await (connectionId ? deleteConnectionSchedule(connectionId) : deleteConnectorSchedule(connectorId));
    message = "Schedule deleted";
  } catch (err) {
    error = errorMessage(err);
  }
  redirect(connectorHref(routeId, message, error));
}

/**
 * Owner-pause an active connection from the console. Re-verifies the owner
 * session, then calls the shared owner-session
 * `POST /_ref/connections/:id/pause` route. Pause stops future collection and
 * gives up nothing: records, grants, schedule, and the stored sign-in are all
 * retained, and `resumeConnectionAction` is the one-click way back.
 *
 * Deliberately NOT a danger-zone action and deliberately NOT confirmed: unlike
 * revoke (ends the account relationship) and delete (erases records), pause is
 * fully reversible from the same page, so a confirmation ceremony would be
 * friction without a risk to guard. It redirects back to the operator-controls
 * anchor rather than the connections list, because the owner stays on this
 * connection to resume it later.
 *
 * The `not_active` typed outcome is messaged in place rather than thrown.
 */
export async function pauseConnectionAction(formData: FormData) {
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId;
  await requireDashboardAccess(connectorHref(routeId));
  if (!connectionId) {
    redirect(connectorHref(routeId, undefined, "This connection has no addressable id to pause."));
  }

  let message: string | undefined;
  let error: string | undefined;
  const language = await readPersonLanguage();
  try {
    const result = await pauseConnection(connectionId);
    if (result.status === "paused") {
      message = `Syncing is paused. ${recordsKept(language, ["records", "schedule", "sign-in"])} Resume whenever you’re ready.`;
    } else if (result.status === "not_active") {
      message = "This data source isn’t syncing.";
    } else {
      error = "Connection not found. It may have been deleted.";
    }
  } catch (err) {
    error = errorMessage(err);
  }

  revalidatePath("/data-sources");
  revalidatePath(`/data-sources/${encodeURIComponent(routeId)}`);
  redirect(connectorHref(routeId, message, error));
}

/**
 * Owner-resume a paused connection from the console. The inverse of
 * `pauseConnectionAction`: re-verifies the owner session, then calls the
 * shared owner-session `POST /_ref/connections/:id/resume` route. Flips the
 * connection back to active so scheduled and manual runs land again;
 * already-collected records, grants, and schedule are preserved. Credential
 * freshness is handled on the next collection run.
 *
 * The `not_paused` typed outcome (connection was already active) is messaged
 * in place rather than thrown.
 */
export async function resumeConnectionAction(formData: FormData) {
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId;
  await requireDashboardAccess(connectorHref(routeId));
  if (!connectionId) {
    redirect(connectorHref(routeId, undefined, "This connection has no addressable id to resume."));
  }

  let message: string | undefined;
  let error: string | undefined;
  try {
    const result = await resumeConnection(connectionId);
    if (result.status === "resumed") {
      message = "Syncing has resumed.";
    } else if (result.status === "not_paused") {
      message = "This data source isn’t paused.";
    } else {
      error = "Connection not found. It may have been deleted.";
    }
  } catch (err) {
    error = errorMessage(err);
  }

  revalidatePath("/data-sources");
  revalidatePath(`/data-sources/${encodeURIComponent(routeId)}`);
  redirect(connectorHref(routeId, message, error));
}

// Danger-zone anchor on the connection detail page. The revoke/delete forms
// scroll here after a redirect so the operator lands on the result banner.
function dangerZoneHref(routeId: string, message?: string, error?: string, activeRunId?: string): string {
  const base = `/data-sources/${encodeURIComponent(routeId)}`;
  const params = new URLSearchParams();
  if (activeRunId) {
    params.set("active_run_id", activeRunId);
  }
  if (message) {
    params.set("message", message);
  }
  if (error) {
    params.set("error", error);
  }
  const query = params.toString();
  return `${base}${query ? `?${query}` : ""}#danger-zone`;
}

// `purgeRetryId` names a removed connection whose saved browser session could
// not be removed; the Sources list then offers "Remove saved browser session".
function recordsListHref(message?: string, error?: string, purgeRetryId?: string): string {
  const params = new URLSearchParams();
  if (message) {
    params.set("message", message);
  }
  if (error) {
    params.set("error", error);
  }
  if (purgeRetryId) {
    params.set("purge_retry", purgeRetryId);
  }
  const query = params.toString();
  return `/data-sources${query ? `?${query}` : ""}`;
}

export async function removeConnectionInPlaceAction(formData: FormData): Promise<string | void> {
  if (asString(formData.get("remove_choice")) === "erase") return deleteConfirmedConnection(formData, true);
  const failure = await revokeConfirmedConnection(formData);
  return failure === "summary_unavailable"
    ? APP_ACCESS_REMOVAL_FAILED
    : "That access was already removed.";
}

/**
 * Owner-revoke a connection from the console. Re-verifies the owner session
 * (every Server Action must re-check its own gate), enforces the confirm
 * checkbox server-side (`confirm_revoke=yes`), then calls the shared
 * owner-session `/_ref` revoke route. Revoke is non-destructive of records: it
 * stops future collection while retaining records, grants, and audit. The
 * typed `already_revoked` outcome is messaged in place rather than thrown.
 * Revoke always targets a concrete `connection_id`; a type-only revoke is
 * meaningless when multiple connections share a connector.
 */
export type RevokeConnectionFailure = "summary_unavailable";

async function revokeConfirmedConnection(formData: FormData): Promise<RevokeConnectionFailure | "already_removed"> {
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId;
  await requireDashboardAccess(dangerZoneHref(routeId));
  if (!connectionId) {
    redirect(dangerZoneHref(routeId, undefined, "This connector has no addressable connection to revoke yet."));
  }
  const confirm = formData.get("confirm_revoke");
  if (typeof confirm !== "string" || confirm !== "yes") {
    redirect(dangerZoneHref(routeId, undefined, "Confirmation required: tick the box before revoking."));
  }

  let message: string | undefined;
  let error: string | undefined;
  let purgeFailed = false;
  const summaries = await listConnectorSummaries({
    connectionRouteId: connectionId,
    sourcesVisibility: true,
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  if (!summaries) return "summary_unavailable";
  const summary = connectionForRemoval(summaries.data, connectionId);
  if (!summary) return "already_removed";
  const name = connectionDisplayName(summary.display_name, summary.connector_display_name, summary.connector_id);
  try {
    const result = await revokeConnection(connectionId);
    if (result.status === "already_revoked" && summary?.status === "draft") {
      throw new Error(`${name} was not removed. Its first sync never finished, so you can only delete it.`);
    }
    // The server refuses a source it cannot disconnect with the same answer, so only its own state proves it is.
    if (result.status === "already_revoked" && summary && summary.status !== "revoked") {
      throw new Error(`${name} was not disconnected. Nothing was changed. Try again.`);
    }
    message = `${name} is disconnected. ${recordsKept("en-US")}`;
    purgeFailed = result.profilePurge?.status === "failed";
    message = withPurgeSentence(message, profilePurgeSentence(result.profilePurge));
  } catch (err) {
    error = errorMessage(err);
  }
  revalidatePath("/data-sources");
  revalidatePath(`/data-sources/${encodeURIComponent(routeId)}`);
  if (error) {
    redirect(dangerZoneHref(routeId, message, error));
  }
  // A failed purge is shown as an error banner with the retry button.
  redirect(purgeFailed ? recordsListHref(undefined, message, connectionId) : recordsListHref(message));
}

function withPurgeSentence(message: string, purgeSentence: string | null): string {
  return purgeSentence ? `${message} ${purgeSentence}` : message;
}

/**
 * Retry the saved-browser-session removal for a revoked or deleted connection
 * whose delete or revoke reported a failed purge (for example, a browser still
 * held the profile). Re-verifies the owner session, then calls the owner-session
 * `POST /_ref/connections/:id/browser-profile/purge` route.
 */
export async function purgeBrowserProfileAction(formData: FormData) {
  const connectionId = asString(formData.get("connection_id"));
  await requireDashboardAccess(recordsListHref());
  if (!connectionId) {
    redirect(recordsListHref(undefined, "No connection was named, so no browser session was removed."));
  }
  let message: string | undefined;
  let error: string | undefined;
  let retryId: string | undefined;
  try {
    const result = await purgeConnectionBrowserProfile(connectionId);
    if (result.status === "not_found") {
      error = "No removed connection with this id was found.";
    } else if (result.status === "not_removed") {
      error = "This connection is still active, so its browser session is in use. Revoke or delete it first.";
    } else if (result.profilePurge?.status === "failed") {
      error = profilePurgeSentence(result.profilePurge) ?? undefined;
      retryId = connectionId;
    } else {
      message = "The saved browser session was removed.";
    }
  } catch (err) {
    error = errorMessage(err);
    retryId = connectionId;
  }
  revalidatePath("/data-sources");
  redirect(recordsListHref(message, error, retryId));
}

/**
 * Owner-reactivate a revoked connection from the console. The clean inverse of
 * `revokeConnectionAction`: re-verifies the owner session, then calls the
 * shared owner-session `POST /_ref/connections/:id/reactivate` route. Flips
 * the connection back to active, clears `revoked_at`, resumes future
 * collection — all already-collected records, grants, schedule, and history
 * are preserved. Credential freshness is handled on the next collection run.
 *
 * The `not_revoked` typed outcome (connection was already active) is messaged
 * in place rather than thrown. On success, redirects to where the person signs
 * in again (see `afterReactivateHref`).
 */
export async function reactivateConnectionAction(formData: FormData) {
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId;
  await requireDashboardAccess(recordsListHref());
  if (!connectionId) {
    redirect(recordsListHref(undefined, "This connection has no addressable id to reactivate."));
  }

  await signInFirstWhereNeeded(connectionId);

  let message: string | undefined;
  let error: string | undefined;
  let reactivated = false;
  try {
    const result = await reactivateConnection(connectionId);
    reactivated = result.status === "reactivated";
    if (result.status === "reactivated") {
      message = "This data source is connected again. It will sync at its next scheduled time.";
    } else if (result.status === "not_revoked") {
      message = "This connection was already active — no change was made.";
    } else {
      error = "Connection not found. It may have been deleted.";
    }
  } catch (err) {
    error = errorMessage(err);
  }

  revalidatePath("/data-sources");
  revalidatePath(`/data-sources/${encodeURIComponent(routeId)}`);
  if (reactivated) {
    redirect(await afterReactivateHref(connectionId, message));
  }
  redirect(error ? recordsListHref(message, error) : recordsListHref(message));
}

/**
 * A source that signs in at its provider is not turned on here: with its saved sign-in deleted it would look healthy
 * until a sync failed. The person goes to the sign-in, and finishing it brings this source back; leaving it unfinished
 * leaves the source removed. Returns only for a source that is safe to turn on first.
 */
async function signInFirstWhereNeeded(connectionId: string): Promise<void> {
  let source: RefConnectorSummary | undefined;
  try {
    source = (await listConnectorSummaries({ connectionRouteId: connectionId })).data.find(
      (candidate) => candidate.connection_id === connectionId
    );
  } catch (err) {
    redirect(recordsListHref(undefined, errorMessage(err)));
  }
  // A source that is not listed is left to the reactivate call, which answers for a missing one.
  if (!source) {
    return;
  }
  if (!signInReturns(source)) {
    redirect(connectorHref(connectionId));
  }
  if (source.source_binding_kind !== "provider_auth_account") {
    return;
  }
  // Loaded here: the resource-server client is server-only, and only this branch needs it.
  const { listConnectorManifests, listOwnerConnectorTemplates } = await import("../../lib/rs-client.ts");
  const [manifests, templates] = await Promise.all([listConnectorManifests(), listOwnerConnectorTemplates()]);
  // Where the sign-in page cannot be used, the add page says why.
  redirect(
    supportsProviderAuth(buildOwnerConnectorCatalog(manifests, templates), source.connector_id)
      ? `/connect/provider-auth/${encodeURIComponent(source.connector_id)}`
      : `/data-sources/add?source_q=${encodeURIComponent(source.connector_id)}`
  );
}

/**
 * Where "Sync again" leaves the person. Removing a source deleted its saved sign-in, and the set-up status page reads
 * the old runs as a finished set-up, so a source that signs in goes straight to the repair form for how it signs in.
 * One with nothing to sign in to (or whose setup could not be read) goes to its own page.
 */
async function afterReactivateHref(connectionId: string, message: string | undefined): Promise<string> {
  const status = await getConnectionSetupStatus(connectionId).catch(() => null);
  if (status?.setup_kind === "static_secret" || status?.setup_kind === "browser_session") {
    return setupHref(status, { repair: true });
  }
  return connectorHref(connectionId, message);
}

/**
 * Resume one setup-failed shell. The source-visibility projection is checked
 * again on the server before the revoked connection is reactivated, then the
 * existing setup-status route chooses its binding-specific repair form while
 * retaining this connection id.
 */
export async function resumeSetupConnectionAction(formData: FormData) {
  const connectionId = asString(formData.get("connection_id"));
  await requireDashboardAccess(connectorHref(connectionId));
  if (!connectionId) {
    redirect("/data-sources");
  }

  const summaries = await listConnectorSummaries({ connectionRouteId: connectionId, sourcesVisibility: true }).catch(
    (err: unknown) => redirect(connectorHref(connectionId, undefined, errorMessage(err)))
  );
  const setupFailed = summaries.data.find(
    (summary) => summary.connection_id === connectionId && isSetupFailedSource(summary)
  );
  if (!setupFailed) {
    redirect(connectorHref(connectionId, undefined, "This setup attempt is no longer available."));
  }

  const result = await reactivateConnection(connectionId).catch((err: unknown) =>
    redirect(connectorHref(connectionId, undefined, errorMessage(err)))
  );
  if (result.status !== "reactivated") {
    redirect(connectorHref(connectionId, undefined, "This setup attempt is no longer available."));
  }
  revalidatePath("/data-sources");
  revalidatePath(`/data-sources/${encodeURIComponent(connectionId)}`);

  redirect(`/connect/status/${encodeURIComponent(connectionId)}`);
}

/**
 * Owner-delete a connection from the console. Re-verifies the owner session,
 * enforces the typed-confirmation ceremony server-side — the operator must
 * reproduce the connection id (`confirm_delete` must equal `connection_id`) —
 * then calls the shared owner-session `/_ref` delete route. Delete erases
 * exactly that connection's records/state per the shipped contract and refuses
 * an active run (`run_active`) exactly as the shared primitive does; that
 * refusal is messaged in place with the blocking run id, so the danger zone can
 * offer "Cancel run and delete". When the form carries `cancel_run_id`, the
 * action cancels that run and retries the delete. A scripted POST without the
 * matching confirmation never erases data.
 */
export async function deleteConnectionAction(formData: FormData): Promise<void> {
  await deleteConfirmedConnection(formData, false);
}

async function deleteConfirmedConnection(formData: FormData, inPlace: boolean) {
  const connectionId = asString(formData.get("connection_id"));
  const routeId = connectionId;
  await requireDashboardAccess(dangerZoneHref(routeId));
  if (!connectionId) {
    redirect(dangerZoneHref(routeId, undefined, "This connector has no addressable connection to delete yet."));
  }
  // Server-enforced confirmation ceremony: the typed value must match the
  // connection id. A client-only check is not enough — a scripted request
  // without the matching field round-trips back with a banner and erases
  // nothing.
  const confirm = asString(formData.get("confirm_delete"));
  if (confirm !== connectionId) {
    redirect(
      dangerZoneHref(
        routeId,
        undefined,
        "Confirmation required: type the connection id exactly to confirm deletion. Nothing was erased."
      )
    );
  }

  // The erase choice and the typed name are checked here too, against the name
  // the server resolves for this connection, never one the browser supplies.
  const summaries = await listConnectorSummaries({ connectionRouteId: connectionId, sourcesVisibility: true, signal: AbortSignal.timeout(5_000) }).catch(() => null);
  if (!summaries) {
    const message = APP_ACCESS_REMOVAL_FAILED;
    if (inPlace) return message;
    redirect(dangerZoneHref(routeId, undefined, message));
  }
  const summary = connectionForRemoval(summaries.data, connectionId);
  if (!summary && inPlace) return "That access was already removed.";
  const name = summary
    ? connectionDisplayName(summary.display_name, summary.connector_display_name, summary.connector_id)
    : null;
  const nothingToErase = formData.get("nothing_to_erase") === "yes";
  const refusal = deleteRefusal({
    choice: asString(formData.get("remove_choice")),
    nothingToErase,
    typedName: asString(formData.get("typed_name")),
    resolvedName: name,
  });
  if (refusal) {
    redirect(dangerZoneHref(routeId, undefined, refusal));
  }

  const cancelRunId = asString(formData.get("cancel_run_id")) || null;

  let message: string | undefined;
  let error: string | undefined;
  let blockingRunId: string | undefined;
  let deleted = false;
  let purgeFailed = false;
  const language = await readPersonLanguage();
  try {
    const result = await deleteConnectionWithRunCancel(connectionId, cancelRunId, {
      cancelRun,
      deleteConnection: (id) => deleteConnection(id, { onlyIfEmpty: nothingToErase }),
    });
    if (result.status === "deleted") {
      deleted = true;
      const count = result.deletedRecordCount;
      message =
        typeof count === "number"
          ? `${name ?? "This data source"} is removed. Its ${countWords(count, { one: "record was", other: "records were" }, language)} erased.`
          : `${name ?? "This data source"} is removed. Its records were erased.`;
      purgeFailed = result.profilePurge?.status === "failed";
      message = withPurgeSentence(message, profilePurgeSentence(result.profilePurge));
    } else if (result.status === "run_active") {
      blockingRunId = result.activeRunId;
      error = result.cancelledRunId
        ? "The run was asked to stop but is still finishing. Nothing was erased. Try the delete again in a moment."
        : "A run is in flight for this connection. Nothing was erased. Cancel the run, then delete.";
    } else if (result.status === "has_records") {
      error = `${name ?? "This data source"} has saved records, or records that could not be saved, so it was not removed. Nothing was erased. Choose below what to do with them.`;
      // A redirect would draw the form anew, and it would offer the same refused step again.
      if (inPlace) {
        revalidatePath("/data-sources");
        return error;
      }
    } else if (result.status === "default_account") {
      error = "This data source can’t be erased from here. Remove it and keep its records to stop syncing.";
    } else {
      error = "Connection not found. It may have already been deleted.";
    }
  } catch (err) {
    error = errorMessage(err);
  }

  revalidatePath("/data-sources");
  // A successful delete removes the connection: send the operator back to the
  // connections list, where the deleted row is now absent. A refusal stays on
  // the detail page with the typed banner.
  if (deleted) {
    const deletedMessage = message ?? "This data source is removed.";
    // A failed purge is shown as an error banner with the retry button.
    redirect(
      purgeFailed ? recordsListHref(undefined, deletedMessage, connectionId) : recordsListHref(deletedMessage)
    );
  }
  redirect(dangerZoneHref(routeId, message, error, blockingRunId));
}
