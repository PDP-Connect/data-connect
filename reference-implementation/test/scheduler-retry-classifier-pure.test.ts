// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure, no-DB unit tests for the scheduler RETRY CLASSIFIER in
// runtime/scheduler-retry-classifier.ts.
// This classifier decides whether a failed connector run is retried or left
// terminal — a wrong verdict either hammers a permanently-broken source or
// abandons a transient failure. It is exactly the kind of pure decision table
// that off-by-one / set-membership mutants silently corrupt.
//
// Mutation surface:
//   isRetryableHttpStatus -- 4xx (except 429) is NOT retryable; 429 (source
//     pressure) and 5xx and non-integer status ARE retryable. The `!== 429`
//     carve-out is the load-bearing bit: 429 must ALWAYS retry.
//   shouldRetryRunFailure -- composite AND-gate: retry only if the HTTP status is
//     retryable AND failure_reason is not in the non-retryable set AND
//     terminal_reason is not in the non-retryable set AND there is no
//     connector-reported terminal error. Null err -> do not retry.

import assert from "node:assert/strict";
import test from "node:test";

import {
  isRetryableHttpStatus,
  isRunTokenRefused,
  shouldRetryRunFailure,
} from "../runtime/scheduler-retry-classifier.ts";

// ---------------------------------------------------------------------------
// isRetryableHttpStatus
// ---------------------------------------------------------------------------

test("isRetryableHttpStatus: 4xx (except 429) is NOT retryable", () => {
  assert.equal(isRetryableHttpStatus(400), false);
  assert.equal(isRetryableHttpStatus(401), false);
  assert.equal(isRetryableHttpStatus(403), false);
  assert.equal(isRetryableHttpStatus(404), false);
  assert.equal(isRetryableHttpStatus(499), false);
});

test("isRetryableHttpStatus: 429 (source pressure) IS retryable — the load-bearing carve-out", () => {
  assert.equal(isRetryableHttpStatus(429), true, "429 must always be retryable");
});

test("isRetryableHttpStatus: 5xx and sub-400 statuses are retryable", () => {
  assert.equal(isRetryableHttpStatus(500), true);
  assert.equal(isRetryableHttpStatus(503), true);
  assert.equal(isRetryableHttpStatus(399), true, "below the 4xx band -> retryable");
  assert.equal(isRetryableHttpStatus(200), true);
});

test("isRetryableHttpStatus: a non-integer / absent status is retryable (unknown -> retry)", () => {
  assert.equal(isRetryableHttpStatus(null), true);
  assert.equal(isRetryableHttpStatus(undefined), true);
  assert.equal(isRetryableHttpStatus("404"), true, "non-integer string is not a real 4xx");
});

// ---------------------------------------------------------------------------
// shouldRetryRunFailure
// ---------------------------------------------------------------------------

test("shouldRetryRunFailure: a bare/empty error is retryable by default", () => {
  assert.equal(shouldRetryRunFailure({}), true);
});

test("shouldRetryRunFailure: a null/undefined error is NOT retryable", () => {
  assert.equal(shouldRetryRunFailure(null), false);
  assert.equal(shouldRetryRunFailure(undefined), false);
});

test("shouldRetryRunFailure: a non-retryable HTTP status blocks retry", () => {
  assert.equal(shouldRetryRunFailure({ response_status: 404 }), false);
  assert.equal(shouldRetryRunFailure({ response_status: 429 }), true, "429 still retries through the composite gate");
});

test("shouldRetryRunFailure: a non-retryable failure_reason blocks retry", () => {
  for (const reason of ["grant_consumed", "grant_expired", "grant_invalid", "grant_revoked", "permission_error"]) {
    assert.equal(shouldRetryRunFailure({ failure_reason: reason }), false, `${reason} must not retry`);
  }
  // A reason NOT in the set does not block.
  assert.equal(shouldRetryRunFailure({ failure_reason: "transient_network_blip" }), true);
});

test("shouldRetryRunFailure: a refused run token retries, with or without the 401 status", () => {
  // The run's token was refused by DataConnect's own server; a new token can fix it.
  assert.equal(shouldRetryRunFailure({ failure_reason: "authentication_error", response_status: 401 }), true);
  assert.equal(shouldRetryRunFailure({ failure_reason: "authentication_error" }), true);
  assert.equal(shouldRetryRunFailure({ terminal_reason: "authentication_error" }), true);
  assert.equal(isRunTokenRefused({ terminal_reason: "authentication_error" }), true);
  assert.equal(isRunTokenRefused({ failure_reason: "permission_error" }), false);
});

test("shouldRetryRunFailure: a 401 without the refused-token reason, or one the connector reported, does not retry", () => {
  assert.equal(shouldRetryRunFailure({ response_status: 401 }), false);
  assert.equal(shouldRetryRunFailure({ failure_reason: "invalid_token", response_status: 401 }), false);
  assert.equal(
    shouldRetryRunFailure({ connector_error: { retryable: true }, failure_reason: "authentication_error" }),
    false,
    "a connector's own error is a claim, never a retry authority"
  );
  assert.equal(shouldRetryRunFailure({ failure_reason: "authentication_error", response_status: 403 }), false);
});

test("shouldRetryRunFailure: a non-retryable terminal_reason blocks retry", () => {
  assert.equal(shouldRetryRunFailure({ terminal_reason: "connector_reported_cancelled" }), false);
  assert.equal(shouldRetryRunFailure({ terminal_reason: "permission_error" }), false);
  assert.equal(shouldRetryRunFailure({ terminal_reason: "grant_expired" as never }), false);
});

test("shouldRetryRunFailure: a connector-reported failed DONE without an error object is not retryable", () => {
  assert.equal(
    shouldRetryRunFailure({ connector_error: null, terminal_reason: "connector_reported_failed" }),
    false,
    "the terminal reason, not connector_error presence, marks the failure origin"
  );
  assert.equal(shouldRetryRunFailure({ terminal_reason: "connector_reported_failed", runtime_retryable: true }), false);
});

test("shouldRetryRunFailure: connector retryable claims never authorize a retry", () => {
  assert.equal(shouldRetryRunFailure({ connector_error: { retryable: false } }), false);
  assert.equal(shouldRetryRunFailure({ connector_error: { retryable: true } }), false);
  assert.equal(shouldRetryRunFailure({ connector_error: {} }), false, "absence supplies no retry authority");
});
