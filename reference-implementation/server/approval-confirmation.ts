// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalNeedsConfirmation } from "@pdpp/display";

/**
 * Every approval carries the person's own confirmation that the decision they reviewed is what they want to share:
 * the "This is what I want to share." tick on a server-drawn review page, or Allow pressed on the console's review.
 * This module is the one place the server decides whether an approval is confirmed, and the one answer it gives when
 * it is not. Both approval cores ask it before anything is approved or stored: `POST /consent/approve` (one request
 * or a batch) and the hosted issuer behind `/oauth/authorize/mcp-package/confirm`, the picker and the console's
 * consent-challenge accept.
 */
export const APPROVAL_CONFIRMATION_FIELD = "confirm_reviewed_decision";

/** Status, code and sentence of the refusal. Each surface sends them in its own error envelope. */
export const approvalNotConfirmed = {
  code: "invalid_request",
  message: approvalNeedsConfirmation,
  status: 400,
} as const;

/** True when the request body carries the confirmation, as a form tick ("on", "1", "true") or a JSON `true`. */
export function isApprovalConfirmed(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const value = (body as Record<string, unknown>)[APPROVAL_CONFIRMATION_FIELD];
  return value === true || value === "true" || value === "1" || value === "on";
}
