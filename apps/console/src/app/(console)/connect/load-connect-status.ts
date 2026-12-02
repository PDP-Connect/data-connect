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
  const approvalClients: ConnectStatus["approvalClients"] = {};
  // The pending list has no client display name on a first connection. Read the reviewed
  // request, rather than infer an assistant from an untrusted client-id hostname.
  await Promise.all(
    approvals.map(async (approval) => {
      if (approval.kind === "consent" && approval.damaged) {
        return;
      }
      const registration = access.data.find((app) => app.client_id === approval.client_id);
      const known = approvalAppName(registration?.client_name, "");
      const review = await getPendingApprovalReview(approval.approval_id);
      approvalNames[approval.approval_id] =
        review.kind === "consent"
          ? approvalAppName(review.approval_review.client.client_display?.name, approvalAppName(approval.client?.display_name, known))
          : known;
      if (review.kind === "consent") {
        // The address is the one this server verified, never one read from the client's own id.
        const place = approval.client?.verified_domain || "";
        approvalClients[approval.approval_id] = { place, verified: Boolean(place) };
      }
    })
  );
  return {
    appId,
    moreApprovals: Math.max(0, pending.data.length - approvals.length),
    access: access.data,
    approvals,
    approvalClients: Object.fromEntries(
      approvals.flatMap((approval) => {
        const client = approvalClients[approval.approval_id];
        return client ? [[approval.approval_id, client]] : [];
      })
    ),
    approvalNames: Object.fromEntries(
      approvals.map((approval) => [approval.approval_id, approvalNames[approval.approval_id] || ""])
    ),
  };
}
