// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "server-only";
import { getPendingApprovalReview, listAppAccess, listPendingApprovals } from "../lib/ref-client.ts";
import { selectedAssistant } from "./assistants.ts";
import type { ConnectStatus } from "./connect-status.ts";

/** Only current access and pending decisions belong in a connection status read. */
export async function loadAppsForConnect(appId: string): Promise<ConnectStatus> {
  const assistant = selectedAssistant(appId);
  if (!assistant) {
    throw new Error("Unknown assistant");
  }
  const [access, pending] = await Promise.all([listAppAccess(), listPendingApprovals()]);
  const approvalNames: Record<string, string> = {};
  // The pending list has no client display name on a first connection. Read the reviewed
  // request, rather than infer an assistant from an untrusted client-id hostname.
  await Promise.all(
    pending.data.slice(0, 12).map(async (approval) => {
      const known = access.data.find((app) => app.client_id === approval.client_id)?.client_name?.trim() || "";
      const review = await getPendingApprovalReview(approval.approval_id);
      approvalNames[approval.approval_id] =
        review.kind === "consent" ? review.approval_review.client.client_display?.name?.trim() || known : known;
    })
  );
  const matches = (name: string) => name.toLowerCase() === assistant.name.toLowerCase();
  const approvals = pending.data.filter((approval) => matches(approvalNames[approval.approval_id] || ""));
  return {
    appId,
    access: access.data.filter((app) => matches(app.client_name.trim())),
    approvals,
    approvalNames: Object.fromEntries(
      approvals.map((approval) => [approval.approval_id, approvalNames[approval.approval_id] || ""])
    ),
  };
}
