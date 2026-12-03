// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use server";

import { revalidatePath } from "next/cache";
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { rethrowControlFlow } from "../lib/control-flow.ts";
import { deleteRemovedConnectionRecords, keepRemovedConnectionRecords } from "../lib/removed-connection-records.ts";

export type RemovedRecordsResult = { ok: true } | { ok: false };

function connectorIdFrom(formData: FormData): string {
  const value = formData.get("connector_id");
  return typeof value === "string" ? value.trim() : "";
}

/** "Keep": the person chose to keep the records of connections they removed. Nothing is deleted. */
export async function keepRemovedRecordsAction(_previous: RemovedRecordsResult | undefined, formData: FormData): Promise<RemovedRecordsResult> {
  await requireDashboardAccess("/sources");
  const connectorId = connectorIdFrom(formData);
  if (!connectorId) return { ok: false };
  try {
    await keepRemovedConnectionRecords(connectorId);
  } catch (error) {
    rethrowControlFlow(error);
    return { ok: false };
  }
  revalidatePath("/sources");
  return { ok: true };
}

/** "Delete": erase the records of the person's removed connections of one service. The server does it in one transaction. */
export async function deleteRemovedRecordsAction(_previous: RemovedRecordsResult | undefined, formData: FormData): Promise<RemovedRecordsResult> {
  await requireDashboardAccess("/sources");
  const connectorId = connectorIdFrom(formData);
  if (!connectorId || formData.get("confirm_delete") !== "yes") return { ok: false };
  try {
    await deleteRemovedConnectionRecords(connectorId);
  } catch (error) {
    rethrowControlFlow(error);
    return { ok: false };
  }
  revalidatePath("/sources");
  revalidatePath("/deployment/technical");
  return { ok: true };
}
