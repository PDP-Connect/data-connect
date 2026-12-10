"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { redirect } from "next/navigation";
import { createReplayMemo, formTicks, pressKey } from "@/app/consent/replay-memo.ts";
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { getOwnerSessionCookieHeader } from "../lib/owner-token.ts";
import { approvePendingApproval, denyPendingApproval } from "../lib/operator-approvals.ts";
import { refusedRequestHref } from "./refused-request-href.ts";

function asString(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function baseHref(message?: string): string {
  const base = "/apps#pending-approvals";
  if (!message) {
    return base;
  }
  return `/apps?approval_error=${encodeURIComponent(message)}#pending-approvals`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected approval action failure";
}

interface Approved {
  error?: string;
  returnTo?: string;
}

/** What one press of Allow came to; see `replay-memo.ts`. Only an approval is remembered. */
const approvals = createReplayMemo<Approved>({ max: 64, ttlMs: 2 * 60_000 });

async function approveOnce(input: Parameters<typeof approvePendingApproval>[0]): Promise<Approved> {
  try {
    const outcome = await approvePendingApproval(input);
    // An app's request goes back to the app with its code, as the server's own approval page does.
    return outcome && typeof outcome === "object" && "returnTo" in outcome && typeof outcome.returnTo === "string" ? { returnTo: outcome.returnTo } : {};
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function approveReviewedPendingApprovalAction(formData: FormData) {
  const kind = asString(formData.get("kind")) as "consent" | "owner_device";
  const approvalId = asString(formData.get("approval_id"));
  const requestUri = asString(formData.get("request_uri"));
  const approvalReviewRevision = asString(formData.get("approval_review_revision"));
  // A device is allowed by the code the owner types after a second look; an app's request by the person's own tick.
  const deviceConfirmation = asString(formData.get("approval_confirmation"));
  const confirmed = formData.get("confirm_reviewed_decision") === "1";
  // The code the owner typed from their device; the server accepts a device approval only when it is this request's.
  const userCode = asString(formData.get("typed_code"));
  if (kind === "owner_device" && deviceConfirmation !== "approve") {
    redirect(`/apps/approvals/${encodeURIComponent(approvalId)}`);
  }
  await requireDashboardAccess(`/apps/approvals/${encodeURIComponent(approvalId)}?confirm=1`);
  // An app's request is allowed only by the person's own tick. The review's Allow is enabled before its scripts
  // load, so a press without the tick comes here: send the person back to the same page with the reason in fixed
  // words. The server refuses an unticked approval in any case.
  if (kind === "consent" && !confirmed) {
    redirect(`/apps/approvals/${encodeURIComponent(approvalId)}?problem=unconfirmed`);
  }
  const approve = (): Promise<Approved> => approveOnce({ approvalId, approvalReviewRevision, confirmed, kind, requestUri, userCode });
  // Allow is enabled before the page's scripts load, so a person on a slow link may press it twice. The first press
  // approves and makes the app's code; the browser drops its redirect when the second starts. The second press gets
  // the first's answer, so the app still gets its code.
  const { error, returnTo } = kind === "consent"
    ? await approvals.run(pressKey(await getOwnerSessionCookieHeader(), approvalId, formTicks(formData)), approve, answer => answer.error === undefined)
    : await approve();

  redirect(
    error
      ? `/apps/approvals/${encodeURIComponent(approvalId)}?approval_error=${encodeURIComponent(error)}`
      : (returnTo ?? "/apps")
  );
}

export async function denyPendingApprovalAction(formData: FormData) {
  const kind = asString(formData.get("kind")) as "consent" | "owner_device";
  const approvalId = asString(formData.get("approval_id"));
  if (asString(formData.get("deny_confirmation")) !== "yes") {
    redirect(kind === "consent" ? `/apps/approvals/${encodeURIComponent(approvalId)}` : "/apps#pending-approvals");
  }
  await requireDashboardAccess("/apps#pending-approvals");
  let error: string | undefined;

  try {
    await denyPendingApproval({
      approvalId,
      kind,
    });
  } catch (err) {
    error = errorMessage(err);
  }

  if (!error && kind === "consent") {
    redirect(refusedRequestHref(approvalId));
  }
  redirect(baseHref(error));
}
