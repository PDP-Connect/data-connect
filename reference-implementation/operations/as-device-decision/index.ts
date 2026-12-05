// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Canonical `as.device.decision` operation.
 *
 * Owns the device-authorization approve/deny decision semantics shared by
 * `POST /device/approve` and `POST /device/deny`: resolution of the
 * caller-supplied `approval_id` to a pending `user_code`, presence
 * validation, the call into the owner-device-auth store, and HTTP error
 * mapping. The host adapter owns Express plumbing, owner-session + CSRF
 * enforcement, subject-id resolution, and HTML rendering of the result
 * page.
 *
 * Boundary rules (see openspec/changes/complete-reference-operation-refactor):
 * - This module SHALL NOT import Fastify, Express, Next, SQLite, Postgres,
 *   raw SQL handles, server-internal route/auth modules, sandbox modules, or
 *   `process` / `process.env`.
 */

import { createHash, timingSafeEqual } from "node:crypto";

export type AsDeviceDecisionAction = "approve" | "deny";

export interface AsDeviceDecisionInput {
  readonly action: AsDeviceDecisionAction;
  readonly authorizationFence?: {
    readonly credentialRevision?: string | null;
    readonly sessionIdHash?: string;
  };
  readonly approvalId: string | null | undefined;
  readonly subjectId: string;
  readonly userCode: string | null | undefined;
}

export interface AsDeviceDecisionPendingRow {
  readonly status: string;
  readonly user_code: string;
  readonly [extra: string]: unknown;
}

/** Wrong-code counting; see server/device-approval-attempts.ts for the policy and its numbers. */
export interface AsDeviceDecisionAttempts {
  clear: (key: string) => void;
  fail: (key: string) => { exhausted: boolean };
  isBlocked: (key: string) => boolean;
}

export interface AsDeviceDecisionDependencies {
  /**
   * `approvalId` is set when the approval was matched to one pending request: the store must approve that
   * exact row, not whichever row holds the code.
   */
  approve: (
    userCode: string,
    subjectId: string,
    authorizationFence?: AsDeviceDecisionInput["authorizationFence"],
    approvalId?: string
  ) => Promise<unknown> | unknown;
  attempts: AsDeviceDecisionAttempts;
  /** Close a pending request so it can no longer be approved; the device sees it as expired. */
  expire: (approvalId: string) => Promise<unknown> | unknown;
  deny: (userCode: string, subjectId: string) => Promise<unknown> | unknown;
  getByApprovalId: (
    approvalId: string
  ) => Promise<AsDeviceDecisionPendingRow | null> | AsDeviceDecisionPendingRow | null;
}

export interface AsDeviceDecisionSuccessOutcome {
  readonly outcome: "success";
  readonly userCode: string;
}

export interface AsDeviceDecisionFailureOutcome {
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly outcome: "failure";
  readonly requestId: string | null;
  readonly status: number;
  readonly traceId: string | null;
}

export type AsDeviceDecisionOutcome = AsDeviceDecisionSuccessOutcome | AsDeviceDecisionFailureOutcome;

/** A user code as a person types it: case, spaces and hyphens do not matter. */
function normalizeUserCode(value: string): string {
  return value.replace(/[\s-]/g, "").toUpperCase();
}

/** Longest raw input looked at, and the shape of a code once normalized. */
const MAX_RAW_USER_CODE_LENGTH = 64;
const PLAUSIBLE_USER_CODE = /^[A-Z0-9]{1,16}$/;

function plausibleUserCode(value: string): boolean {
  return value.length <= MAX_RAW_USER_CODE_LENGTH && PLAUSIBLE_USER_CODE.test(normalizeUserCode(value));
}

/** Equal after normalizing, compared in constant time over fixed-length digests, so length and content do not leak. */
function sameUserCode(typed: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(normalizeUserCode(value)).digest();
  return timingSafeEqual(digest(typed), digest(expected));
}

const TOO_MANY_ATTEMPTS = "Too many wrong codes. Start again on the device.";

function failure(status: number, errorCode: string, errorMessage: string): AsDeviceDecisionFailureOutcome {
  return { errorCode, errorMessage, outcome: "failure", requestId: null, status, traceId: null };
}

export async function executeAsDeviceDecision(
  input: AsDeviceDecisionInput,
  deps: AsDeviceDecisionDependencies
): Promise<AsDeviceDecisionOutcome> {
  let userCode = input.userCode || null;
  let approvalMatch: string | undefined;
  const ownerKey = `owner:${input.subjectId}`;
  if (input.action === "approve" && input.approvalId) {
    // Approving by approval_id is the owner console's path, and the console never learns the user code: the
    // owner types the code their device shows. The approval is accepted only when it matches this exact
    // pending request, so a stale page or a hand-made POST cannot allow a request the owner did not match.
    // Wrong codes are counted per request; the request is closed after the limit, so a code cannot be walked.
    const row = await deps.getByApprovalId(input.approvalId);
    if (row?.status !== "pending") {
      return failure(404, "not_found", "No pending device authorization for approval_id");
    }
    if (!userCode) {
      return failure(400, "user_code_required", "Enter the code your device shows to approve this request");
    }
    const key = `approval:${input.approvalId}`;
    if (!(plausibleUserCode(userCode) && sameUserCode(userCode, row.user_code))) {
      if (deps.attempts.fail(key).exhausted) {
        await deps.expire(input.approvalId);
        return failure(429, "too_many_attempts", TOO_MANY_ATTEMPTS);
      }
      return plausibleUserCode(userCode)
        ? failure(400, "user_code_mismatch", "That code does not match this request")
        : failure(400, "invalid_user_code", "That is not a device code");
    }
    deps.attempts.clear(key);
    userCode = row.user_code;
    approvalMatch = input.approvalId;
  } else if (input.action === "approve" && userCode) {
    // No approval_id: the code alone names the request, and a wrong one names none, so guesses are counted
    // against the approving owner and blocked for a while.
    if (deps.attempts.isBlocked(ownerKey)) {
      return failure(429, "too_many_attempts", TOO_MANY_ATTEMPTS);
    }
    if (!plausibleUserCode(userCode)) {
      if (deps.attempts.fail(ownerKey).exhausted) {
        return failure(429, "too_many_attempts", TOO_MANY_ATTEMPTS);
      }
      return failure(400, "invalid_user_code", "That is not a device code");
    }
  }
  if (!userCode && input.approvalId) {
    const row = await deps.getByApprovalId(input.approvalId);
    if (row?.status !== "pending") {
      return {
        errorCode: "not_found",
        errorMessage: "No pending device authorization for approval_id",
        outcome: "failure",
        requestId: null,
        status: 404,
        traceId: null,
      };
    }
    userCode = row.user_code;
  }
  if (!userCode) {
    return {
      errorCode: "invalid_request",
      errorMessage: "user_code or approval_id is required",
      outcome: "failure",
      requestId: null,
      status: 400,
      traceId: null,
    };
  }

  try {
    if (input.action === "approve") {
      await deps.approve(userCode, input.subjectId, input.authorizationFence, approvalMatch);
      if (!approvalMatch) {
        deps.attempts.clear(ownerKey);
      }
    } else {
      await deps.deny(userCode, input.subjectId);
    }
    return { outcome: "success", userCode };
  } catch (err) {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const errCode = (err as { code?: string })?.code || "invalid_request";
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const errMessage = (err as { message?: string })?.message || "Device decision rejected";
    // A code that names no request is a wrong guess; count it against the approving owner.
    if (input.action === "approve" && !approvalMatch && errCode === "not_found" && deps.attempts.fail(ownerKey).exhausted) {
      return failure(429, "too_many_attempts", TOO_MANY_ATTEMPTS);
    }
    return {
      errorCode: errCode,
      errorMessage: errMessage,
      outcome: "failure",
      // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
      requestId: (err as { request_id?: string | null })?.request_id ?? null,
      status: errCode === "approval_conflict" ? 409 : 400,
      // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
      traceId: (err as { trace_id?: string | null })?.trace_id ?? null,
    };
  }
}
