"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import { UPDATE_RELEASE_CHANGED } from "../../lib/connector-auto-update-words.ts";
import {
  ConnectorUpdateReleaseChangedError,
  ConnectorUpdateSourceCollisionError,
  ConnectorUpdateSourceIdentityError,
  updateConnector,
} from "../../lib/connector-install-client.ts";
import type { ConnectorUpdateResult } from "../../lib/connector-install-contract.ts";
import { connectorUpdateFailure } from "../../lib/connector-install-transient.ts";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";

/** Approve the exact catalog release displayed by this button, not whichever release is latest now. */
export async function approveOfferedConnectorUpdate(connectorId: string, digest: string): Promise<ConnectorUpdateResult> {
  await requireDashboardAccess("/settings/data-source-updates");
  try {
    const installed = await updateConnector(connectorId, digest);
    revalidatePath("/data-sources/add");
    return { ok: true, version: installed.version };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (error instanceof ConnectorUpdateReleaseChangedError) {
      return { ok: false, message: UPDATE_RELEASE_CHANGED, reason: "release_changed" };
    }
    if (error instanceof ConnectorUpdateSourceIdentityError) return { ok: false, message, reason: "source_identity" };
    if (error instanceof ConnectorUpdateSourceCollisionError) return { ok: false, message, reason: "source_collision" };
    return { ok: false, message, reason: connectorUpdateFailure(error) };
  }
}
