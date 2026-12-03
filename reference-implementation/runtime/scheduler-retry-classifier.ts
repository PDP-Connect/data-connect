// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorError, TerminalGrantFailureReason, TerminalReason } from "./scheduler-domain-types.ts";

export type {
  TerminalNonGrantReason,
  TerminalReason,
} from "./scheduler-domain-types.ts";

// ─── Retry classifier ────────────────────────────────────────────────────────

interface RunConnectorError {
  readonly checkpoint_summary?: Record<string, unknown> | null;
  readonly connector_error?: ConnectorError | null;
  readonly failure_reason?: string | null;
  readonly known_gaps?: readonly Record<string, unknown>[] | null;
  readonly message?: string;
  readonly records_emitted?: number;
  readonly reported_records_emitted?: number | null;
  readonly response_status?: number;
  readonly run_id?: string | null;
  readonly runtime_retryable?: boolean | null;
  readonly terminal_reason?: TerminalReason | null;
  readonly trace_id?: string | null;
}

function isRetryableHttpStatus(status: unknown): boolean {
  if (!Number.isInteger(status)) {
    return true;
  }
  const code = status as number;
  if (code >= 400 && code < 500 && code !== 429) {
    return false;
  }
  return true;
}

const NON_RETRYABLE_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "connector_protocol_violation",
  "grant_consumed",
  "grant_expired",
  "grant_invalid",
  "grant_revoked",
  "permission_error",
  "run_timed_out",
]);

const NON_RETRYABLE_TERMINAL_REASONS: ReadonlySet<TerminalReason> = new Set<TerminalReason>([
  "connector_reported_cancelled",
  "connector_reported_failed",
  "grant_consumed",
  "grant_expired",
  "grant_invalid",
  "grant_revoked",
  "owner_cancel_forced",
  "owner_cancelled",
  "permission_error",
]);

// A run failure that requires owner auth repair (browser session_required, an
// expired/rejected login, a `manual_action_required` gap) is definitive, not
// transient: retrying it within the same scheduled tick re-submits the same
// doomed run and produces the observed three-attempt burst. This detection lives
// on the retry classifier — the single boundary that decides retryability — so
// callers do not each re-implement a retry gate.
const OWNER_AUTH_REPAIR_ACTIONS: ReadonlySet<string> = new Set(["manual_action_required", "refresh_credentials"]);
const OWNER_AUTH_REPAIR_MESSAGE_RE =
  /(?:^|[^a-z0-9])(?:401|403|auth_missing|credentials?_required|credential_rejected|invalid_token|manual_action_required|reauth|session_expired|session_failed|session_required|unauthorized|forbidden)(?:$|[^a-z0-9])/iu;

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringField(source: Record<string, unknown> | null, key: string): string | null {
  const value = source?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// An owner-auth action (from a gap's `recovery_hint.action` or `reason`).
function isOwnerAuthAction(value: string | null): boolean {
  return value !== null && OWNER_AUTH_REPAIR_ACTIONS.has(value);
}

// A free-text field whose content matches the owner-auth message pattern.
function matchesOwnerAuthMessage(value: string | null | undefined): boolean {
  return typeof value === "string" && OWNER_AUTH_REPAIR_MESSAGE_RE.test(value);
}

function hasRetryableRunFailureContext(err: RunConnectorError | null | undefined): err is RunConnectorError {
  return Boolean(err) && !runRequiresOwnerAuthRepair(err);
}

// Only a runtime-authored recovery action counts. Connector hints are gated
// (Collection Profile Section 5.11) and reach a gap only as an authorized action
// or `unknown`. Gap message and reason text are connector claims and never count.
function knownGapRequiresOwnerAuthRepair(gap: Record<string, unknown>): boolean {
  return isOwnerAuthAction(stringField(plainObject(gap.recovery_hint), "action"));
}

function runRequiresOwnerAuthRepair(err: RunConnectorError | null | undefined): boolean {
  if (!err) {
    return false;
  }
  const gapHit = (err.known_gaps ?? []).some((gap) => {
    const record = plainObject(gap);
    return record !== null && knownGapRequiresOwnerAuthRepair(record);
  });
  if (gapHit) {
    return true;
  }
  // The connector's message and retryable flag are claims, so they never decide
  // auth. Only the runtime-classified failure reason is read as text.
  return matchesOwnerAuthMessage(err.failure_reason);
}

// DataConnect's own server answered 401 to a request the run made, so the run's
// access token was refused. Only the runtime writes this reason, from the HTTP
// status (`runtimeFailureReasonFromResponse`); a connector's own sign-in failure
// carries a connector error and never reaches here. A new token can fix it, so
// the scheduler retries it, bounded like any other retry (`maxRetries`), and the
// executor renews the token first (`refreshOwnerToken`). Without a renewed token
// a retry would send the same refused one.
function isRunTokenRefused(err: RunConnectorError | null | undefined): boolean {
  return err?.failure_reason === "authentication_error" || err?.terminal_reason === "authentication_error";
}

function shouldRetryRunFailure(err: RunConnectorError | null | undefined): boolean {
  if (!err) {
    return false;
  }
  if (!(isRetryableHttpStatus(err.response_status) || (err.response_status === 401 && isRunTokenRefused(err)))) {
    return false;
  }
  if (err.failure_reason && NON_RETRYABLE_FAILURE_REASONS.has(err.failure_reason)) {
    return false;
  }
  if (err.terminal_reason && NON_RETRYABLE_TERMINAL_REASONS.has(err.terminal_reason)) {
    return false;
  }
  // A connector-reported terminal error (`DONE.error`) is a connector claim
  // about retry. Its `retryable` flag, its `recovery_hint` and any `run_failed`
  // known gap derived from them never start a retry (Section 5.11). Only a
  // failure without that claim is eligible below. Some adapters also use
  // this error envelope; presence is a conservative stop, not proof of origin.
  if (err.connector_error) {
    return false;
  }
  if (!hasRetryableRunFailureContext(err)) {
    return false;
  }
  // A runtime-derived verdict from a safe, structured Node/undici cause code.
  // It is set only when no connector terminal error exists.
  if (typeof err.runtime_retryable === "boolean") {
    return err.runtime_retryable;
  }
  return true;
}

const TERMINAL_GRANT_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "grant_consumed",
  "grant_expired",
  "grant_invalid",
  "grant_revoked",
]);

function isTerminalGrantFailure(reason: string | null | undefined): reason is TerminalGrantFailureReason {
  return reason !== null && reason !== undefined && TERMINAL_GRANT_FAILURE_REASONS.has(reason);
}

export type { RunConnectorError };
export {
  isRetryableHttpStatus,
  isRunTokenRefused,
  isTerminalGrantFailure,
  NON_RETRYABLE_FAILURE_REASONS,
  NON_RETRYABLE_TERMINAL_REASONS,
  runRequiresOwnerAuthRepair,
  shouldRetryRunFailure,
  TERMINAL_GRANT_FAILURE_REASONS,
};
