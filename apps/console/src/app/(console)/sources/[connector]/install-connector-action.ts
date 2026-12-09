"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import { ConnectorUpdateNotAllowedError, updateConnector } from "../../lib/connector-install-client.ts";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { UPDATE_NOT_ALLOWED_COPY } from "./source-detail-copy.ts";

/** `notAllowed`: the server will not let this person change the installed version; `message` says what to do. */
export type InstallConnectorForSourceResult = { ok: true } | { ok: false; message: string; notAllowed?: true };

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
  await requireDashboardAccess(`/data-sources/${encodeURIComponent(routeId)}`);
  const key = connectorKey.trim();
  if (!key) {
    return { message: "The connector to install is missing. Try again.", ok: false };
  }
  try {
    await updateConnector(key);
  } catch (err) {
    if (err instanceof ConnectorUpdateNotAllowedError) return { message: UPDATE_NOT_ALLOWED_COPY, notAllowed: true, ok: false };
    return { message: err instanceof Error ? err.message : String(err), ok: false };
  }
  revalidatePath("/data-sources");
  revalidatePath(`/data-sources/${encodeURIComponent(routeId)}`);
  return { ok: true };
}
