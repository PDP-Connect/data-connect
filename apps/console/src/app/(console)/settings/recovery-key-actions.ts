"use server"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RECOVERY_KEY_NO_PASSWORD, RECOVERY_KEY_TOO_MANY_TRIES, RECOVERY_KEY_WRONG_PASSWORD } from "./recovery-key-words.ts";
import { exportRecoveryKitCode, RecoveryKitExportRefusedError } from "../lib/recovery-key-client.ts"
import { requireDashboardAccess } from "../lib/dashboard-access.ts"

export type ExportRecoveryKitResult =
  | { ok: true; code: string }
  | { ok: false; reason: "wrong" | "not-set" | "too-many" | "failed"; message: string }

/**
 * The password goes straight to the client function for this one call. It is
 * never logged, stored or returned, and no result carries it.
 */
export async function exportRecoveryKitAction(password: string): Promise<ExportRecoveryKitResult> {
  await requireDashboardAccess("/settings")
  if (typeof password !== "string" || password === "") {
    return { message: RECOVERY_KEY_WRONG_PASSWORD, ok: false, reason: "wrong" }
  }
  try {
    const code = await exportRecoveryKitCode(password)
    return { code, ok: true }
  } catch (err) {
    if (err instanceof RecoveryKitExportRefusedError) {
      if (err.code === "owner_password_not_set") return { message: RECOVERY_KEY_NO_PASSWORD, ok: false, reason: "not-set" }
      if (err.code === "owner_login_rate_limited") return { message: RECOVERY_KEY_TOO_MANY_TRIES, ok: false, reason: "too-many" }
      if (err.code === "owner_password_invalid" || err.code === "owner_password_required") {
        return { message: RECOVERY_KEY_WRONG_PASSWORD, ok: false, reason: "wrong" }
      }
    }
    console.error("[recovery-key] Export failed", err)
    return { message: "Could not create the recovery key. Try again.", ok: false, reason: "failed" }
  }
}
