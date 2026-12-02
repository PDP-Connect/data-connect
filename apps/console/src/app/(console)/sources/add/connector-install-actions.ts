"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import {
  addConnectorLocalSource,
  ConnectorDownloadError,
  installConnector,
  listConnectorInstallCatalog,
  reloadConnectorLocalSource,
  removeConnectorLocalSource,
  selectConnectorLocalSource,
  updateConnector,
  uninstallConnector,
} from "../../lib/connector-install-client.ts";
import type { ConnectorUpdateResult } from "../../lib/connector-install-contract.ts";
import { connectorUpdateFailure } from "../../lib/connector-install-transient.ts";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";

export type ConnectorInstallActionResult = { ok: true } | { ok: false; message: string };

function actionMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected connector package action failure.";
}

export async function installConnectorAction(
  connectorId: string,
  digest: string
): Promise<ConnectorInstallActionResult | { downloadFailed: true; message: string; ok: false }> {
  await requireDashboardAccess("/sources/add");
  const normalizedConnectorId = connectorId.trim();
  const normalizedDigest = digest.trim();
  if (!(normalizedConnectorId && normalizedDigest)) {
    return {
      message: "The connector package target is incomplete. Reload the catalog and try again.",
      ok: false,
    };
  }
  try {
    // The rendered digest can be older than the catalog by the time the owner
    // clicks. The server accepts any verified catalog digest, so refuse one
    // that is no longer the latest rather than install a superseded package.
    //
    // This is a check-then-act: the catalog can change between this read and
    // the install request below, and the install route does not accept an
    // expected-latest condition. A window of one round trip remains in which a
    // superseded digest can still be installed; closing it needs the install
    // route to take that condition, which is outside this change.
    const latest = (await listConnectorInstallCatalog()).find(
      (entry) => entry.connector_id === normalizedConnectorId && entry.latest
    );
    if (!latest) {
      revalidatePath("/sources/add");
      return {
        message: "This package is no longer listed in the catalog. Reload the catalog and try again.",
        ok: false,
      };
    }
    if (latest.digest !== normalizedDigest) {
      revalidatePath("/sources/add");
      return {
        message: "The release changed. Reload the list of data sources and try again.",
        ok: false,
      };
    }
    await installConnector({
      connectorId: normalizedConnectorId,
      digest: normalizedDigest,
    });
    revalidatePath("/sources/add");
    return { ok: true };
  } catch (err) {
    const detail = actionMessage(err);
    console.error("Data source install failed", err instanceof Error ? err.name : "Unexpected error");
    if (/ENOSPC|no space left on device/i.test(detail)) {
      return { ok: false, message: "There isn’t enough disk space to install this data source." };
    }
    if (err instanceof ConnectorDownloadError) {
      return {
        downloadFailed: true,
        ok: false,
        message: "DataConnect couldn’t reach the download. Check your internet connection and try again.",
      };
    }
    return { ok: false, message: "" };
  }
}

export async function updateConnectorAction(connectorId: string): Promise<ConnectorUpdateResult> {
  await requireDashboardAccess("/settings/packages");
  const normalizedConnectorId = connectorId.trim();
  if (!normalizedConnectorId) {
    return {
      message: "The connector package target is incomplete. Reload the catalog and try again.",
      ok: false,
      reason: "no_target",
    };
  }
  try {
    const installed = await updateConnector(normalizedConnectorId);
    revalidatePath("/sources/add");
    return { ok: true, version: installed.version };
  } catch (err) {
    return { message: actionMessage(err), ok: false, reason: connectorUpdateFailure(err) };
  }
}

export async function uninstallConnectorAction(connectorKey: string): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/sources/add");
  const normalizedKey = connectorKey.trim();
  if (!normalizedKey) return { message: "The connector package target is incomplete.", ok: false };
  try {
    await uninstallConnector(normalizedKey);
    revalidatePath("/sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}

export async function addConnectorLocalSourceAction(sourcePath: string): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/sources/add");
  if (!sourcePath.trim()) {
    return { message: "Enter the absolute path to a built Collection Profile.", ok: false };
  }
  try {
    await addConnectorLocalSource(sourcePath.trim());
    revalidatePath("/sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}

export async function reloadConnectorLocalSourceAction(sourceId: string): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/sources/add");
  try {
    await reloadConnectorLocalSource(sourceId.trim());
    revalidatePath("/sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}

export async function removeConnectorLocalSourceAction(sourceId: string): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/sources/add");
  try {
    await removeConnectorLocalSource(sourceId.trim());
    revalidatePath("/sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}

export async function selectConnectorLocalSourceAction(
  connectorKey: string,
  sourceId: string | null
): Promise<ConnectorInstallActionResult> {
  await requireDashboardAccess("/sources/add");
  try {
    await selectConnectorLocalSource({ connectorKey: connectorKey.trim(), sourceId });
    revalidatePath("/sources/add");
    return { ok: true };
  } catch (err) {
    return { message: actionMessage(err), ok: false };
  }
}
