"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import {
  addConnectorLocalSource,
  ConnectorAddReleaseChangedError,
  ConnectorDownloadError,
  ConnectorUpdateNotAllowedError,
  ConnectorUpdateReleaseChangedError,
  ConnectorUpdateSourceCollisionError,
  ConnectorUpdateSourceIdentityError,
  installConnectorForAdd,
  reloadConnectorLocalSource,
  removeConnectorLocalSource,
  selectConnectorLocalSource,
  updateConnector,
  uninstallConnector,
} from "../../lib/connector-install-client.ts";
import type { ConnectorUpdateResult } from "../../lib/connector-install-contract.ts";
import { connectorUpdateFailure } from "../../lib/connector-install-transient.ts";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { installFailureCopy } from "./connect-copy.ts";
import { UPDATE_NOT_ALLOWED_COPY } from "../[connector]/source-detail-copy.ts";

export type ConnectorInstallActionResult = { ok: true } | { ok: false; message: string };

function actionMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected connector package action failure.";
}

export async function installConnectorAction(
  connectorId: string,
  digest: string
): Promise<
  | ConnectorInstallActionResult
  | { diskSpace?: true; downloadFailed?: true; notAllowed?: true; releaseChanged?: true; message: string; ok: false }
> {
  await requireDashboardAccess("/data-sources/add");
  const normalizedConnectorId = connectorId.trim();
  const normalizedDigest = digest.trim();
  if (!(normalizedConnectorId && normalizedDigest)) {
    return {
      message: "The connector package target is incomplete. Try again.",
      ok: false,
    };
  }
  try {
    await installConnectorForAdd({
      connectorId: normalizedConnectorId,
      digest: normalizedDigest,
    });
    revalidatePath("/data-sources/add");
    return { ok: true };
  } catch (err) {
    if (err instanceof ConnectorAddReleaseChangedError) {
      return { message: installFailureCopy.releaseChanged, ok: false, releaseChanged: true };
    }
    // A page out of date: someone put in another version meanwhile, which only an admin may replace.
    if (err instanceof ConnectorUpdateNotAllowedError) {
      return { message: UPDATE_NOT_ALLOWED_COPY, notAllowed: true, ok: false };
    }
    if (/ENOSPC|no space left on device/i.test(actionMessage(err))) {
      return { diskSpace: true, message: installFailureCopy.diskSpace, ok: false };
    }
    if (err instanceof ConnectorDownloadError) {
      return { downloadFailed: true, message: installFailureCopy.download, ok: false };
    }
    return { message: "", ok: false };
  }
}

/**
 * Updates a package to the release the person was shown (`expectDigest`). The digest is required: every offer
 * the pages show names its release, and the server refuses when the current one differs. The repair of a package that
 * is not installed shows no version and calls the client directly (`install-connector-action.ts`).
 */
export async function updateConnectorAction(connectorId: string, expectDigest: string): Promise<ConnectorUpdateResult> {
  await requireDashboardAccess("/settings/data-source-updates");
  const normalizedConnectorId = connectorId.trim();
  const normalizedDigest = typeof expectDigest === "string" ? expectDigest.trim() : "";
  if (!(normalizedConnectorId && normalizedDigest)) {
    return {
      message: "The connector package target is incomplete. Try again.",
      ok: false,
      reason: "no_target",
    };
  }
  try {
    const installed = await updateConnector(normalizedConnectorId, normalizedDigest);
    revalidatePath("/data-sources/add");
    return { ok: true, version: installed.version };
  } catch (err) {
    if (err instanceof ConnectorUpdateReleaseChangedError) {
      return { message: actionMessage(err), ok: false, reason: "release_changed" };
    }
    if (err instanceof ConnectorUpdateSourceIdentityError) {
      return { message: actionMessage(err), ok: false, reason: "source_identity" };
    }
    if (err instanceof ConnectorUpdateSourceCollisionError) {
      return { message: actionMessage(err), ok: false, reason: "source_collision" };
    }
    if (err instanceof ConnectorUpdateNotAllowedError) {
      return { message: UPDATE_NOT_ALLOWED_COPY, ok: false, reason: "not_allowed" };
    }
    return { message: actionMessage(err), ok: false, reason: connectorUpdateFailure(err) };
  }
}

export async function uninstallConnectorAction(connectorKey: string): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/data-sources/add");
  const normalizedKey = connectorKey.trim();
  if (!normalizedKey) return { message: "The connector package target is incomplete.", ok: false };
  try {
    await uninstallConnector(normalizedKey);
    revalidatePath("/data-sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}

export async function addConnectorLocalSourceAction(sourcePath: string): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/data-sources/add");
  if (!sourcePath.trim()) {
    return { message: "Enter the absolute path to a built Collection Profile.", ok: false };
  }
  try {
    await addConnectorLocalSource(sourcePath.trim());
    revalidatePath("/data-sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}

export async function reloadConnectorLocalSourceAction(sourceId: string): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/data-sources/add");
  try {
    await reloadConnectorLocalSource(sourceId.trim());
    revalidatePath("/data-sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}

export async function removeConnectorLocalSourceAction(sourceId: string): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/data-sources/add");
  try {
    await removeConnectorLocalSource(sourceId.trim());
    revalidatePath("/data-sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}

export async function selectConnectorLocalSourceAction(
  connectorKey: string,
  sourceId: string | null
): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/data-sources/add");
  try {
    await selectConnectorLocalSource({ connectorKey: connectorKey.trim(), sourceId });
    revalidatePath("/data-sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}
