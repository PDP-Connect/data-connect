"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { redirect } from "next/navigation";
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { approvePendingApproval, denyPendingApproval } from "../lib/operator-approvals.ts";
import { refusedRequestHref } from "./refused-request-href.ts";

function asString(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function baseHref(message?: string): string {
  const base = "/grants#pending-approvals";
  if (!message) {
    return base;
  }
  return `/grants?approval_error=${encodeURIComponent(message)}#pending-approvals`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected approval action failure";
}

export async function approveReviewedPendingApprovalAction(formData: FormData) {
  const kind = asString(formData.get("kind")) as "consent" | "owner_device";
  const approvalId = asString(formData.get("approval_id"));
  const requestUri = asString(formData.get("request_uri"));
  const approvalReviewRevision = asString(formData.get("approval_review_revision"));
  const confirmation = asString(formData.get("approval_confirmation"));
  if (confirmation !== "approve") {
    redirect(`/grants/approvals/${encodeURIComponent(approvalId)}`);
  }
  await requireDashboardAccess(`/grants/approvals/${encodeURIComponent(approvalId)}?confirm=1`);
  let error: string | undefined;
  let returnTo: string | undefined;

  try {
    const outcome = await approvePendingApproval({
      approvalId,
      approvalReviewRevision,
      kind,
      requestUri,
    });
    // An app's request goes back to the app with its code, as the server's own approval page does.
    if (outcome && typeof outcome === "object" && "returnTo" in outcome && typeof outcome.returnTo === "string") {
      returnTo = outcome.returnTo;
    }
  } catch (err) {
    error = errorMessage(err);
  }

  redirect(
    error
      ? `/grants/approvals/${encodeURIComponent(approvalId)}?approval_error=${encodeURIComponent(error)}`
      : (returnTo ?? "/grants")
  );
}

export async function denyPendingApprovalAction(formData: FormData) {
  const kind = asString(formData.get("kind")) as "consent" | "owner_device";
  const approvalId = asString(formData.get("approval_id"));
  if (asString(formData.get("deny_confirmation")) !== "yes") {
    redirect(kind === "consent" ? `/grants/approvals/${encodeURIComponent(approvalId)}` : "/grants#pending-approvals");
  }
  await requireDashboardAccess("/grants#pending-approvals");
  const subjectId = asString(formData.get("subject_id")) || undefined;
  let error: string | undefined;

  try {
    await denyPendingApproval({
      approvalId,
      kind,
      subjectId,
    });
  } catch (err) {
    error = errorMessage(err);
  }

  if (!error && kind === "consent") {
    redirect(refusedRequestHref(approvalId));
  }
  redirect(baseHref(error));
}
