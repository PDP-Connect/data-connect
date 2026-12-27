// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Mutation-killing unit coverage for `runtime/scheduler-retry-classifier.ts`,
 * which had no test importing it. This module decides whether a failed
 * connector run should be retried by the scheduler — a wrong verdict either
 * hammers a permanently-broken source or gives up on a transient blip.
 *
 * Branches pinned:
 *   - isRetryableHttpStatus: non-integer -> retryable; 4xx except 429 ->
 *     non-retryable; 429 / 5xx / 3xx / 2xx -> retryable; the 400 and 499
 *     window boundaries.
 *   - shouldRetryRunFailure: null/undefined err; the ordered short-circuit
 *     through http status -> failure_reason -> terminal_reason -> connector_error
 *     presence (Section 5.11: a connector terminal error is never retried by the
 *     runtime); and the runtime-authored default-retry fall-through.
 *
 * This file only OBSERVES the classifier (per the RED test-only protocol).
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  isRetryableHttpStatus,
  NON_RETRYABLE_FAILURE_REASONS,
  NON_RETRYABLE_TERMINAL_REASONS,
  shouldRetryRunFailure,
} from "../runtime/scheduler-retry-classifier.ts";

// ─── isRetryableHttpStatus ───────────────────────────────────────────────

test("isRetryableHttpStatus treats a non-integer status as retryable", () => {
  assert.equal(isRetryableHttpStatus(undefined), true);
  assert.equal(isRetryableHttpStatus(null), true);
  assert.equal(isRetryableHttpStatus("500"), true);
  assert.equal(isRetryableHttpStatus(Number.NaN), true);
});

test("isRetryableHttpStatus treats non-429 4xx as non-retryable", () => {
  assert.equal(isRetryableHttpStatus(400), false);
  assert.equal(isRetryableHttpStatus(404), false);
  assert.equal(isRetryableHttpStatus(418), false);
  assert.equal(isRetryableHttpStatus(499), false);
});

test("isRetryableHttpStatus keeps 429 retryable", () => {
  assert.equal(isRetryableHttpStatus(429), true);
});

test("isRetryableHttpStatus keeps 5xx, 3xx, and 2xx retryable", () => {
  assert.equal(isRetryableHttpStatus(500), true);
  assert.equal(isRetryableHttpStatus(503), true);
  assert.equal(isRetryableHttpStatus(302), true);
  assert.equal(isRetryableHttpStatus(200), true);
});

test("isRetryableHttpStatus boundary: 399 retryable, 400 not", () => {
  assert.equal(isRetryableHttpStatus(399), true);
  assert.equal(isRetryableHttpStatus(400), false);
});

// ─── shouldRetryRunFailure ───────────────────────────────────────────────

test("shouldRetryRunFailure is false for a null / undefined error", () => {
  assert.equal(shouldRetryRunFailure(null), false);
  assert.equal(shouldRetryRunFailure(undefined), false);
});

test("shouldRetryRunFailure defaults to retry for an empty / transient error", () => {
  assert.equal(shouldRetryRunFailure({}), true);
  assert.equal(shouldRetryRunFailure({ failure_reason: "temporary_network_error" }), true);
});

test("shouldRetryRunFailure honors a non-retryable http status first", () => {
  assert.equal(shouldRetryRunFailure({ response_status: 404 }), false);
  assert.equal(shouldRetryRunFailure({ response_status: 429 }), true);
  assert.equal(shouldRetryRunFailure({ response_status: 500 }), true);
});

test("shouldRetryRunFailure is false for every non-retryable failure_reason", () => {
  for (const reason of NON_RETRYABLE_FAILURE_REASONS) {
    assert.equal(shouldRetryRunFailure({ failure_reason: reason }), false, reason);
  }
});

test("shouldRetryRunFailure is false for every non-retryable terminal_reason", () => {
  for (const reason of NON_RETRYABLE_TERMINAL_REASONS) {
    assert.equal(shouldRetryRunFailure({ terminal_reason: reason as never }), false, reason);
  }
});

test("shouldRetryRunFailure honors an explicit connector_error.retryable === false", () => {
  assert.equal(shouldRetryRunFailure({ connector_error: { retryable: false } }), false);
  assert.equal(
    shouldRetryRunFailure({
      connector_error: { retryable: false },
      runtime_retryable: true,
    }),
    false
  );
});

test("shouldRetryRunFailure honors an explicit runtime retryability verdict", () => {
  assert.equal(shouldRetryRunFailure({ runtime_retryable: true }), true);
  assert.equal(shouldRetryRunFailure({ runtime_retryable: false }), false);
  // Terminal classifications remain more authoritative than a transport hint.
  assert.equal(
    shouldRetryRunFailure({
      runtime_retryable: true,
      terminal_reason: "permission_error",
    }),
    false
  );
});

test("shouldRetryRunFailure never retries a connector-reported terminal error, whatever its retryable flag (Section 5.11)", () => {
  assert.equal(shouldRetryRunFailure({ connector_error: { retryable: true } }), false);
  assert.equal(shouldRetryRunFailure({ connector_error: {} }), false);
  assert.equal(
    shouldRetryRunFailure({
      connector_error: { retryable: true },
      runtime_retryable: true,
    }),
    false
  );
});

test("shouldRetryRunFailure does not let a connector's retry_by_runtime recovery hint start a retry (Section 5.11)", () => {
  assert.equal(
    shouldRetryRunFailure({
      connector_error: { retryable: true },
      known_gaps: [
        {
          kind: "run_failed",
          recovery_hint: { action: "retry_by_runtime", retryable: true },
        },
      ],
    }),
    false
  );
  assert.equal(
    shouldRetryRunFailure({
      connector_error: null,
      known_gaps: [
        {
          kind: "run_failed",
          recovery_hint: { action: "retry_by_runtime", retryable: true },
        },
      ],
    }),
    true,
    "with no connector terminal error the default runtime retry still applies"
  );
});

test("shouldRetryRunFailure keeps the runtime's structured transport verdict for runtime-authored failures", () => {
  assert.equal(shouldRetryRunFailure({ connector_error: null, runtime_retryable: true }), true);
  assert.equal(shouldRetryRunFailure({ connector_error: null, runtime_retryable: false }), false);
});

test("shouldRetryRunFailure still applies the owner-auth gate to runtime-authored failures", () => {
  assert.equal(
    shouldRetryRunFailure({
      connector_error: null,
      failure_reason: "session_required",
    }),
    false
  );
  assert.equal(
    shouldRetryRunFailure({
      connector_error: null,
      failure_reason: "temporary_network_error",
    }),
    true
  );
});

test("shouldRetryRunFailure keeps an owner-action gap non-retryable over connector retryability", () => {
  assert.equal(
    shouldRetryRunFailure({
      connector_error: { retryable: true },
      known_gaps: [
        {
          kind: "run_failed",
          recovery_hint: { action: "manual_action_required", retryable: false },
        },
      ],
    }),
    false
  );
});

test("shouldRetryRunFailure lets a non-fatal reason with a retryable status through", () => {
  // 429 status + an unknown reason not in either non-retryable set -> retry.
  assert.equal(
    shouldRetryRunFailure({
      failure_reason: "rate_limited",
      response_status: 429,
      terminal_reason: null,
    }),
    true
  );
});

test('shouldRetryRunFailure does not retry a connector-claimed provider outage whose message contains "session_failed" (Section 5.11)', () => {
  // buildSessionEstablishTerminalError prefixes EVERY session-establishment
  // failure with `${name}_session_failed:`. USAA's source_unavailable
  // classifier declared this one retryable. That claim is the connector's
  // suggestion, not a runtime authority, so the runtime no longer retries it.
  // Owner-auth text is not consulted for a connector-reported error here.
  const err = {
    connector_error: {
      message:
        "usaa_session_failed: source_unavailable: USAA reported its login system is currently unavailable after Next click.",
      retryable: true,
    },
    failure_reason: null,
    known_gaps: null,
    terminal_reason: null,
  };
  assert.equal(shouldRetryRunFailure(err), false);
});

test("shouldRetryRunFailure does not retry on a connector's retryable claim, even beside owner-auth-free message text", () => {
  assert.equal(
    shouldRetryRunFailure({
      connector_error: {
        message: "source_unavailable: upstream 503",
        retryable: true,
      },
      known_gaps: [
        {
          kind: "run_failed",
          message: "provider_session_failed: source_unavailable: upstream 503",
          recovery_hint: { action: "retry_by_runtime", retryable: true },
        },
      ],
    }),
    false
  );
});

test("shouldRetryRunFailure still denies a real session_required/session_expired auth failure", () => {
  assert.equal(
    shouldRetryRunFailure({
      connector_error: {
        message: "usaa_session_failed: usaa_session_required",
        retryable: false,
      },
    }),
    false
  );
  assert.equal(
    shouldRetryRunFailure({
      connector_error: { message: "chatgpt_session_expired" },
    }),
    false
  );
});

test("a sync the person had to force-stop is not retried", () => {
  assert.equal(
    shouldRetryRunFailure({
      connector_error: null,
      failure_reason: null,
      known_gaps: null,
      runtime_retryable: null,
      terminal_reason: "owner_cancel_forced",
    }),
    false,
    "stopping a stubborn sync must end it, not start it again"
  );
});
