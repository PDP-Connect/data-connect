"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";

export type InstallConnectorForSourceResult = { ok: true } | { ok: false; message: string; /** The sentence for a download that was stopped. */ refusal?: string };

/**
 * Install the catalog's latest signed artifact for a source whose connector is
 * not installed (`POST /v1/owner/connector-install/update`), then revalidate
 * the Sources list and this source so its install state re-reads. Owner
 * initiated only: nothing calls this without a click. Never throws; the
 * prompt renders the failure in place. The prompt shows no version, so the
 * request names none and the server installs the current one: this is the
 * one update path that is unversioned on purpose.
 */
export async function installConnectorForSourceAction(
  connectorKey: string,
  routeId: string
): Promise<InstallConnectorForSourceResult> {
  // Loaded here, not at the top: the install prompt imports this file, and Home renders that prompt
  // through Sync now; the server modules below must not load where Home renders outside Next (tests).
  const { ConnectorDownloadRefusedError, updateConnector } = await import("../../lib/connector-install-client.ts");
  const { requireDashboardAccess } = await import("../../lib/dashboard-access.ts");
  await requireDashboardAccess(`/data-sources/${encodeURIComponent(routeId)}`);
  const key = connectorKey.trim();
  if (!key) {
    return { message: "The connector to install is missing. Try again.", ok: false };
  }
  try {
    await updateConnector(key);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof ConnectorDownloadRefusedError) {
      const { downloadRefusalCopy } = await import("../../lib/connector-install-transient.ts");
      return { message, ok: false, refusal: downloadRefusalCopy[err.refusal] };
    }
    return { message, ok: false };
  }
  revalidatePath("/data-sources");
  revalidatePath(`/data-sources/${encodeURIComponent(routeId)}`);
  return { ok: true };
}
