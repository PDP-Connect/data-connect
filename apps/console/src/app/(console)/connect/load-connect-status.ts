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
  const approvalClients: ConnectStatus["approvalClients"] = {};
  // The pending list has no client display name on a first connection. Read the reviewed
  // request, rather than infer an assistant from an untrusted client-id hostname.
  await Promise.all(
    pending.data.map(async (approval) => {
      const registration = access.data.find((app) => app.client_id === approval.client_id);
      const known = registration?.client_name?.trim() || "";
      const review = await getPendingApprovalReview(approval.approval_id);
      approvalNames[approval.approval_id] =
        review.kind === "consent" ? review.approval_review.client.client_display?.name?.trim() || known : known;
      if (review.kind === "consent") {
        const client = review.approval_review.client;
        let verified = false;
        let place = registration?.return_host || "no address given";
        try {
          const url = new URL(client.client_id);
          if (url.protocol === "http:" || url.protocol === "https:") {
            place = url.host;
            verified = url.protocol === "https:" && client.registration_mode === "client_id_metadata_document";
          }
        } catch {
          // Dynamically registered client ids are not web addresses.
        }
        approvalClients[approval.approval_id] = { place, verified };
      }
    })
  );
  const matches = (name: string) => name.toLowerCase() === assistant.name.toLowerCase();
  const matchingApprovals = pending.data.filter((approval) => matches(approvalNames[approval.approval_id] || ""));
  const approvals = matchingApprovals.slice(0, 12);
  return {
    appId,
    moreApprovals: Math.max(0, matchingApprovals.length - approvals.length),
    access: access.data.filter((app) => matches(app.client_name.trim())),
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
