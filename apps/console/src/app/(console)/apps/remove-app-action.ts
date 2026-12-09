"use server";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { APP_ACCESS_REMOVAL_FAILED, APP_ACCESS_REMOVAL_PARTIAL } from "./app-action-words.ts";
import { revalidatePath } from "next/cache";
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { type RemoveAppAccessInput, removeAppAccess } from "../lib/ref-client.ts";
export async function removeAppAction(input: RemoveAppAccessInput) {
  await requireDashboardAccess("/apps");
  try {
    const result = await removeAppAccess(input);
    revalidatePath("/apps");
    revalidatePath("/connect-an-app");
    revalidatePath("/");
    revalidatePath("/data-sources", "layout");
    return {
      ok: result.failed_count === 0,
      failedGrantIds: result.failed_grant_ids,
      message: result.failed_count ? APP_ACCESS_REMOVAL_PARTIAL : null,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : APP_ACCESS_REMOVAL_FAILED };
  }
}
