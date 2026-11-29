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
    pending.data.slice(0, 12).map(async (approval) => {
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
          verified = new URL(client.client_id).protocol === "https:";
        } catch {
          // Dynamically registered client ids are not web addresses.
        }
        for (const address of [client.client_display?.uri, verified ? client.client_id : null]) {
          try {
            const url = new URL(address || "");
            if (url.protocol === "http:" || url.protocol === "https:") {
              place = url.host;
              break;
            }
          } catch {
            // Try the metadata document host if no usable app website was supplied.
          }
        }
        approvalClients[approval.approval_id] = { place, verified };
      }
    })
  );
  const matches = (name: string) => name.toLowerCase() === assistant.name.toLowerCase();
  const approvals = pending.data.filter((approval) => matches(approvalNames[approval.approval_id] || ""));
  return {
    appId,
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
