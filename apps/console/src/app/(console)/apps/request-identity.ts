// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { PendingApproval } from "../lib/ref-client.ts";

/**
 * Whether the page could not check who is asking, so it names no app and gives no address. Every page that shows a
 * request calls this one rule.
 *
 * A consent request that names an app but has no facts about it could not be read just now. If the approvals list
 * could not be read at all (`listFailed`), no consent request can be checked. A request that names no app is an app
 * that gave no name, and an owner-device request carries no app facts by design: neither is unreadable.
 */
export function requestIdentityUnreadable(
  approval: Pick<PendingApproval, "client" | "client_id" | "kind">,
  listFailed = false,
): boolean {
  return approval.kind === "consent" && !approval.client && (listFailed || Boolean(approval.client_id));
}
