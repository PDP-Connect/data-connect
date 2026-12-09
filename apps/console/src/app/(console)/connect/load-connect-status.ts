// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "server-only";
import { getPendingApprovalReview, listAppAccess, listPendingApprovals } from "../lib/ref-client.ts";
import { approvalAppName } from "@pdpp/display";
import { selectedAssistant } from "./assistants.ts";
import type { ConnectStatus } from "./connect-status.ts";

/** Only current access and pending decisions belong in a connection status read. */
export async function loadAppsForConnect(appId: string, requestId?: string | null): Promise<ConnectStatus> {
  if (!selectedAssistant(appId)) {
    throw new Error("Unknown assistant");
  }
  const [access, pending] = await Promise.all([listAppAccess(), listPendingApprovals()]);
  // Which assistant the person chose selects instructions only; no request is matched to it.
  const sorted = [...pending.data].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const approvals = sorted.slice(0, 12);
  const requested = requestId && sorted.find((approval) => approval.approval_id === requestId);
  if (requested && !approvals.includes(requested)) {
    approvals[approvals.length - 1] = requested;
  }
  const approvalNames: Record<string, string> = {};
  // The pending list has no client display name on a first connection. Read the reviewed request. An earlier
  // registration's name counts only when the app gave it: one made from the client id's host is not a name.
  // The verified address and the address the browser returns to stay on the request itself, each as read.
  await Promise.all(
    approvals.map(async (approval) => {
      if (approval.kind === "consent" && approval.damaged) {
        return;
      }
      const registration = access.data.find((app) => app.client_id === approval.client_id);
      const known = registration?.client_name_source === "client_id" ? "" : approvalAppName(registration?.client_name, "");
      const review = await getPendingApprovalReview(approval.approval_id);
      approvalNames[approval.approval_id] =
        review.kind === "consent"
          ? approvalAppName(review.approval_review.client.client_display?.name, approvalAppName(approval.client?.display_name, known))
          : known;
    })
  );
  return {
    appId,
    moreApprovals: Math.max(0, pending.data.length - approvals.length),
    access: access.data,
    approvals,
    approvalNames: Object.fromEntries(
      approvals.map((approval) => [approval.approval_id, approvalNames[approval.approval_id] || ""])
    ),
  };
}
