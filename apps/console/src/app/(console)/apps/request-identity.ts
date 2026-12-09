// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalLabels } from "@pdpp/display";
import type { PendingApproval } from "../lib/ref-client.ts";

/**
 * Whether the page could not check who is asking, so it names no app and gives no address. Every page that shows a
 * request calls this one rule.
 *
 * A consent request that names an app but has no facts about it could not be read. If the approvals list
 * could not be read at all (`listFailed`), no consent request can be checked. A request that names no app is an app
 * that gave no name, and an owner-device request carries no app facts by design: neither is unreadable.
 */
/**
 * What the "Don’t allow" confirmation says. The name is only what the app said, so where who is asking could not be
 * checked the dialog says "this app" and does not repeat it. The button stays "Don’t allow".
 */
export function denyDialogWords(appName: string, unchecked: boolean): { label: string; text: string } {
  const target = unchecked ? "this app" : appName;
  return { label: `${approvalLabels.deny} ${target}?`, text: `${approvalLabels.deny} ${target}? It will not get access to your data.` };
}

export function requestIdentityUnreadable(
  approval: Pick<PendingApproval, "client" | "client_id" | "kind">,
  listFailed = false,
): boolean {
  return approval.kind === "consent" && !approval.client && (listFailed || Boolean(approval.client_id));
}
