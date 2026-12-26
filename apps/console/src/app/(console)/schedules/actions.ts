"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import {
  deleteConnectionSchedule,
  deleteConnectorSchedule,
  pauseConnection,
  pauseConnectionSchedule,
  pauseConnectorSchedule,
  resumeConnection,
  saveConnectionSchedule,
  saveConnectorSchedule,
} from "../lib/operator-runs.ts";

type ScheduleActionResult = { ok: true } | { ok: false; message: string };

export async function upsertScheduleAction(
  connectorId: string,
  input: { every: string; jitter?: string; enabled: boolean; connectionId?: string | null }
): Promise<ScheduleActionResult & { policy_warning?: string | null }> {
  try {
    const body = (await (input.connectionId
      ? saveConnectionSchedule(input.connectionId, input)
      : saveConnectorSchedule(connectorId, input))) as {
      policy_warning?: string | null;
    };
    revalidatePath("/schedules");
    revalidatePath("/data-sources");
    // `body` is `as {...}` on an awaited network-backed call; the cast
    // doesn't guarantee the runtime shape. Not dead code.
    // biome-ignore lint/suspicious/noUnnecessaryConditions: see comment above.
    return { ok: true, policy_warning: body?.policy_warning ?? null };
  } catch (err) {
    return { message: err instanceof Error ? err.message : String(err), ok: false };
  }
}

/** Switches the timer off. The source stays connected and syncs when the person chooses Sync now. */
export async function pauseScheduleAction(
  connectorId: string,
  connectionId?: string | null
): Promise<ScheduleActionResult> {
  try {
    await (connectionId ? pauseConnectionSchedule(connectionId) : pauseConnectorSchedule(connectorId));
    revalidatePath("/schedules");
    revalidatePath("/data-sources");
    return { ok: true };
  } catch (err) {
    return { message: err instanceof Error ? err.message : String(err), ok: false };
  }
}

async function changeSyncing(
  connectionId: string,
  change: () => Promise<{ status: string }>,
  done: "paused" | "resumed"
): Promise<ScheduleActionResult> {
  try {
    const { status } = await change();
    revalidatePath("/schedules");
    revalidatePath("/data-sources");
    revalidatePath(`/data-sources/${encodeURIComponent(connectionId)}`);
    // Resumed somewhere else already: the source is what the person asked for.
    return status === done || (done === "resumed" && status === "not_paused") ? { ok: true } : { message: status, ok: false };
  } catch (err) {
    return { message: err instanceof Error ? err.message : String(err), ok: false };
  }
}

/** The same Pause and Resume as on the source’s own page, so either page undoes the other. */
export async function pauseSyncingAction(connectionId: string): Promise<ScheduleActionResult> {
  return changeSyncing(connectionId, () => pauseConnection(connectionId), "paused");
}

export async function resumeSyncingAction(connectionId: string): Promise<ScheduleActionResult> {
  return changeSyncing(connectionId, () => resumeConnection(connectionId), "resumed");
}

export async function deleteScheduleAction(
  connectorId: string,
  connectionId?: string | null
): Promise<ScheduleActionResult> {
  try {
    await (connectionId ? deleteConnectionSchedule(connectionId) : deleteConnectorSchedule(connectorId));
    revalidatePath("/schedules");
    revalidatePath("/data-sources");
    return { ok: true };
  } catch (err) {
    return { message: err instanceof Error ? err.message : String(err), ok: false };
  }
}
