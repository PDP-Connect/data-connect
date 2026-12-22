"use server";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { APP_ACCESS_REMOVAL_FAILED } from "./app-action-words.ts";
import { revalidatePath } from "next/cache";
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { type EndAccessInput, type RemoveAppAccessInput, RefNotFoundError, endAccess, removeAppAccess, reviewAccessEnding } from "../lib/ref-client.ts";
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
      failureReason: result.failed_count ? "partial" as const : null,
      message: result.failed_count ? "Some access could not be removed. Try again." : null,
    };
  } catch (error) {
    return { ok: false, failureReason: "unknown" as const, message: error instanceof Error ? error.message : APP_ACCESS_REMOVAL_FAILED };
  }
}

export async function reviewAppEndingAction(clientId: string) {
  await requireDashboardAccess("/apps");
  try {
    return await reviewAccessEnding(clientId);
  } catch (error) {
    // An app can hold several registrations, and one that never received access has nothing to review.
    if (error instanceof RefNotFoundError) return { grants: [] };
    throw error;
  }
}

export async function endAppAccessAction(input: EndAccessInput) {
  await requireDashboardAccess("/apps");
  const result = await endAccess(input);
  revalidatePath("/apps");
  revalidatePath("/connect-an-app");
  revalidatePath("/");
  revalidatePath("/data-sources", "layout");
  return result;
}
