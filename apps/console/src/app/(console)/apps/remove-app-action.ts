"use server";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { APP_ACCESS_REMOVAL_FAILED, type AppAccessRemovalFailure, NEW_ACCESS_ARRIVED } from "./app-action-words.ts";
import { revalidatePath } from "next/cache";
import { appAccessRemovalTargets } from "pdpp-reference-implementation/app-access";
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import {
  type AppAccessSourceIdentity,
  type EndAccessInput,
  type EndingDisposition,
  RefNotFoundError,
  RefRequestError,
  endAccess,
  listAppAccess,
  reviewAccessEnding,
} from "../lib/ref-client.ts";

function revalidateAppPages() {
  revalidatePath("/apps");
  revalidatePath("/connect-an-app");
  revalidatePath("/");
  revalidatePath("/data-sources", "layout");
}

export interface RemoveAppInput {
  client_ids: string[];
  /** Every permission of these apps the page was showing when the person answered. */
  shown_grant_ids: readonly string[];
  pdpp_disposition: EndingDisposition;
  source?: AppAccessSourceIdentity;
}

export interface RemoveAppResult {
  ok: boolean;
  failureReason: AppAccessRemovalFailure | null;
  message: string | null;
}

const failure = (failureReason: AppAccessRemovalFailure, message: string): RemoveAppResult => ({ ok: false, failureReason, message });

/**
 * Removes apps, or one source of an app, in one ending: the person's answer is recorded for each permission it ends.
 * A permission the page did not show ends nothing, so the answer is never applied to something the person did not see.
 */
export async function removeAppAction(input: RemoveAppInput): Promise<RemoveAppResult> {
  await requireDashboardAccess("/apps");
  try {
    const targets = appAccessRemovalTargets((await listAppAccess()).data, input.client_ids, input.source);
    if ("refused" in targets) return failure("unknown", APP_ACCESS_REMOVAL_FAILED);
    const shown = new Set(input.shown_grant_ids);
    if (targets.grantIds.some((id) => !shown.has(id))) {
      revalidateAppPages();
      return failure("changed", NEW_ACCESS_ARRIVED);
    }
    if (targets.grantIds.length) {
      await endAccess({
        action: "revoke",
        grant_ids: targets.grantIds,
        dispositions: Object.fromEntries(targets.grantIds.map((id) => [id, input.pdpp_disposition])),
      });
    }
    revalidateAppPages();
    return { ok: true, failureReason: null, message: null };
  } catch (error) {
    return failure("unknown", error instanceof Error ? error.message : APP_ACCESS_REMOVAL_FAILED);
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

/** The server refuses an ending that lacks a choice: a permission arrived after the list was read. Nothing ended. */
function isMissingChoice(error: unknown): boolean {
  if (!(error instanceof RefRequestError) || error.status !== 400) return false;
  try {
    return (JSON.parse(error.bodyText) as { error?: { param?: unknown } }).error?.param === "dispositions";
  } catch {
    return false;
  }
}

export async function endAppAccessAction(input: EndAccessInput) {
  await requireDashboardAccess("/apps");
  try {
    const result = await endAccess(input);
    revalidateAppPages();
    return result;
  } catch (error) {
    if (isMissingChoice(error)) return { complete: false, grants: [] };
    throw error;
  }
}
