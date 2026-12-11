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
 * enforcement, person resolution, and HTML rendering of the result
 * page.
 *
 * Boundary rules (see openspec/changes/complete-reference-operation-refactor):
 * - This module SHALL NOT import Fastify, Express, Next, SQLite, Postgres,
 *   raw SQL handles, server-internal route/auth modules, sandbox modules, or
 *   `process` / `process.env`.
 */

import { createHash, timingSafeEqual } from "node:crypto";

export type AsDeviceDecisionAction = "approve" | "deny";

/**
 * `TPerson` is the person the caller proved. This module never reads it: it
 * hands it back to `approve` and `deny`, which sit where the store lives.
 */
export interface AsDeviceDecisionInput<TPerson = string> {
  readonly action: AsDeviceDecisionAction;
  readonly authorizationFence?: {
    readonly credentialRevision?: string | null;
    readonly sessionIdHash?: string;
  };
  readonly approvalId: string | null | undefined;
  /**
   * Whose code-guess budget a code check spends. Not the decision's subject: with owner sign-in off the subject
   * is a name the caller types, and a budget keyed to it would start afresh with each new name. The caller passes
   * one key that the person at the keyboard cannot change.
   */
  readonly budgetKey: string;
  readonly person: TPerson;
  readonly userCode: string | null | undefined;
}

export interface AsDeviceDecisionPendingRow {
  readonly status: string;
  readonly user_code: string;
  readonly [extra: string]: unknown;
}

/**
 * Budget for code-only guesses: one window per approving owner, kept in the database (see
 * `reserveOwnerDeviceCodeGuess` in server/auth.ts for the policy and its numbers).
 */
export interface AsDeviceDecisionCodeGuessBudget {
  /**
   * Take one place in the owner's window, atomically in the store. `refund` gives it back (once) when the
   * code was right; a refused reservation has nothing to refund.
   */
  reserve: (ownerSubjectId: string) => Promise<{
    readonly admitted: boolean;
    readonly refund: () => Promise<void>;
    /** When refused: seconds until the window ends, so a page can say when to try again. */
    readonly retryAfterSeconds?: number;
  }>;
}

export interface AsDeviceDecisionDependencies<TPerson = string> {
  /**
   * `approvalId` is set when the approval was matched to one pending request: the store must approve that
   * exact row, not whichever row holds the code. The store approves with a conditional update on the row
   * still being pending, so a request closed in the meantime is not approved.
   */
  approve: (
    userCode: string,
    person: TPerson,
    authorizationFence?: AsDeviceDecisionInput["authorizationFence"],
    approvalId?: string
  ) => Promise<unknown> | unknown;
  /** Reserved per approving owner, before the code is looked up, for any approve or deny that names no request by id. */
  codeGuessBudget: AsDeviceDecisionCodeGuessBudget;
  deny: (userCode: string, person: TPerson) => Promise<unknown> | unknown;
  getByApprovalId: (
    approvalId: string
  ) => Promise<AsDeviceDecisionPendingRow | null> | AsDeviceDecisionPendingRow | null;
  /**
   * Count one wrong code against the request, on its own row, in one conditional update that closes the
   * request on the last allowed wrong code. Null: the request is no longer open to codes (it closed
   * since it was read). Otherwise `closed` says whether this code closed it.
   */
  recordWrongCode: (approvalId: string) => Promise<{ closed: boolean } | null> | { closed: boolean } | null;
}

export interface AsDeviceDecisionSuccessOutcome {
  readonly outcome: "success";
  readonly userCode: string;
}

export interface AsDeviceDecisionFailureOutcome {
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly outcome: "failure";
  /** Set on a 429: seconds until the owner's code-guess window ends. */
  readonly retryAfterSeconds?: number;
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

/**
 * The code as the store knows it, taken once at the entry so that the budget, the lookup and the decision all see
 * the same value. A plausible code is returned normalized; anything else is returned as typed, and is refused.
 */
function enteredUserCode(typed: string | null | undefined): string | null {
  if (!typed) {
    return null;
  }
  return plausibleUserCode(typed) ? normalizeUserCode(typed) : typed;
}

/** Equal after normalizing, compared in constant time over fixed-length digests, so length and content do not leak. */
function sameUserCode(typed: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(normalizeUserCode(value)).digest();
  return timingSafeEqual(digest(typed), digest(expected));
}

const TOO_MANY_ATTEMPTS = "Too many wrong codes. Start again on the device.";

function failure(
  status: number,
  errorCode: string,
  errorMessage: string,
  retryAfterSeconds?: number
): AsDeviceDecisionFailureOutcome {
  return {
    errorCode,
    errorMessage,
    outcome: "failure",
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    requestId: null,
    status,
    traceId: null,
  };
}

export async function executeAsDeviceDecision<TPerson = string>(
  input: AsDeviceDecisionInput<TPerson>,
  deps: AsDeviceDecisionDependencies<TPerson>
): Promise<AsDeviceDecisionOutcome> {
  let userCode = enteredUserCode(input.userCode);
  let approvalMatch: string | undefined;
  let codeGuess: Awaited<ReturnType<AsDeviceDecisionCodeGuessBudget["reserve"]>> | undefined;
  if (input.action === "approve" && input.approvalId) {
    // Approving by approval_id is the owner console's path, and the console never learns the user code: the
    // owner types the code their device shows. The approval is accepted only when it matches this exact
    // pending request, so a stale page or a hand-made POST cannot allow a request the owner did not match.
    // A request that is not pending (closed by wrong codes, expired, decided) is refused before any code is
    // compared. Wrong codes are counted on the request's own row, which closes it on the last allowed one.
    const row = await deps.getByApprovalId(input.approvalId);
    if (row?.status !== "pending") {
      return failure(404, "not_found", "No pending device authorization for approval_id");
    }
    if (!userCode) {
      return failure(400, "user_code_required", "Enter the code your device shows to approve this request");
    }
    const plausible = plausibleUserCode(userCode);
    if (!(plausible && sameUserCode(userCode, row.user_code))) {
      const counted = await deps.recordWrongCode(input.approvalId);
      if (counted === null) {
        return failure(404, "not_found", "No pending device authorization for approval_id");
      }
      if (counted.closed) {
        return failure(429, "too_many_attempts", TOO_MANY_ATTEMPTS);
      }
      return plausible
        ? failure(400, "user_code_mismatch", "That code does not match this request")
        : failure(400, "invalid_user_code", "That is not a device code");
    }
    userCode = row.user_code;
    approvalMatch = input.approvalId;
  } else if (userCode) {
    // The code alone names the request (an approve with no approval_id, or any deny by code), and a wrong one
    // names none, so there is no row to count it on. Checking a code is checking a code: every entry that can
    // do it, deny included, takes a place in the approving owner's budget now, before the code is looked up.
    // The store takes it atomically (one conditional upsert), so callers racing each other, in this process or
    // another, cannot spend more than the budget; a right code gives its place back below.
    codeGuess = await deps.codeGuessBudget.reserve(input.budgetKey);
    if (!codeGuess.admitted) {
      return failure(429, "too_many_attempts", TOO_MANY_ATTEMPTS, codeGuess.retryAfterSeconds);
    }
    if (!plausibleUserCode(userCode)) {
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
      await deps.approve(userCode, input.person, input.authorizationFence, approvalMatch);
    } else {
      await deps.deny(userCode, input.person);
    }
    await codeGuess?.refund().catch(() => {
      // The decision stands. A refund that fails leaves the place taken, which only errs toward refusing.
    });
    return { outcome: "success", userCode };
  } catch (err) {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const errCode = (err as { code?: string })?.code || "invalid_request";
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const errMessage = (err as { message?: string })?.message || "Device decision rejected";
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

export interface AsDeviceCodeLookupDependencies<Row> {
  codeGuessBudget: AsDeviceDecisionCodeGuessBudget;
  getByUserCode: (userCode: string) => Promise<Row | null> | Row | null;
}

export type AsDeviceCodeLookupOutcome<Row> =
  | { readonly outcome: "found"; readonly row: Row }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "too_many_attempts"; readonly retryAfterSeconds?: number };

/**
 * Look up the pending request a typed user code names (the hosted `/device` page's first step). Checking a code
 * is checking a code, so this takes a place in the same per-owner budget as an approve or deny by code, before
 * the lookup, and gives it back when the code matched. A missing, wrong or implausible code is a plain
 * not_found; an empty code names nothing and takes nothing.
 */
export async function executeAsDeviceCodeLookup<Row>(
  input: { readonly subjectId: string; readonly userCode: string | null | undefined },
  deps: AsDeviceCodeLookupDependencies<Row>
): Promise<AsDeviceCodeLookupOutcome<Row>> {
  const userCode = enteredUserCode(input.userCode);
  if (!userCode) {
    return { outcome: "not_found" };
  }
  const reservation = await deps.codeGuessBudget.reserve(input.subjectId);
  if (!reservation.admitted) {
    return {
      outcome: "too_many_attempts",
      ...(reservation.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: reservation.retryAfterSeconds }),
    };
  }
  if (!plausibleUserCode(userCode)) {
    return { outcome: "not_found" };
  }
  const row = await deps.getByUserCode(userCode);
  if (row === null) {
    return { outcome: "not_found" };
  }
  await reservation.refund().catch(() => {
    // The code matched. A refund that fails leaves the place taken, which only errs toward refusing.
  });
  return { outcome: "found", row };
}
