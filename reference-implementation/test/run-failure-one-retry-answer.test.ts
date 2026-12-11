// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { resolveSyncCause, runFailureRetryability } from "../lib/sync-cause.ts";
import { buildKnownGap } from "../runtime/connector-gap-bounding.ts";
import { runRequiresOwnerAuthRepair, shouldRetryRunFailure } from "../runtime/scheduler-retry-classifier.ts";
import { gapRecoveryAction } from "../server/connector-gap-classification.ts";

const stopped = "The last sync couldn’t finish. Your records are kept. DataConnect ran into a problem while copying from Northwind. What it recorded is under Technical details.";
const unknown = "The last sync stopped and DataConnect doesn’t know why. Your records are kept.";

test("a connector's retryable claim never becomes the run's retry answer", () => {
  const makeGap = (action: string) => buildKnownGap({ kind: "run_failed", reason: "connector_reported_failed", recoveryHint: action });
  for (const { action, expected } of [{ action: "unknown", expected: false }, { action: "retry_by_runtime", expected: true }] as const) {
    const gap = makeGap(action);
    assert.equal(gapRecoveryAction(gap), action);
    assert.equal(runFailureRetryability([gap]), expected);
    for (const claim of [true, false]) {
      assert.equal(shouldRetryRunFailure({ response_status: 503, connector_error: { retryable: claim }, known_gaps: [gap] }), false);
    }
  }
  assert.equal(shouldRetryRunFailure({ response_status: 503 }), true);
  assert.equal(runRequiresOwnerAuthRepair({ known_gaps: [makeGap("refresh_credentials")] }), true);
  assert.equal(runRequiresOwnerAuthRepair({ known_gaps: [makeGap("unknown")] }), false);
});

test("the technical retry answer comes from the stored gap only", () => {
  const old = [{ kind: "run_failed", recovery_hint: { action: "retry_by_runtime", retryable: true } }];
  assert.equal(runFailureRetryability(old), true);
  assert.equal(runFailureRetryability([{ kind: "run_failed", recovery_hint: { action: "unknown", retryable: false } }]), false);
  assert.equal(runFailureRetryability([]), null);
  assert.equal(runFailureRetryability(undefined), null);
});

test("typed connector failures name the report without repeating connector-specific text", () => {
  for (const code of ["example_connector_timeout", "example_no_result"]) {
    const result = resolveSyncCause({
      reason: "connector_reported_failed",
      connector_error: { code, message: "The example service did not return a result." },
    }, "Northwind");
    assert.equal(result.sentence, stopped);
    assert.equal(result.needsPerson, false);
    assert.equal(result.stop?.list(false), "Stopped: couldn’t finish copying.");
    assert.equal(result.stop?.retry, false);
  }
  assert.equal(resolveSyncCause({ reason: "connector_reported_failed" }, "Northwind").sentence, unknown);
  assert.equal(resolveSyncCause({
    reason: "connector_reported_failed",
    connector_error: { message: "  " },
  }, "Northwind").sentence, unknown);
  for (const message of [undefined, "Please renew the session."]) {
    const signIn = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code: "session_expired", message } }, "Northwind");
    assert.equal(signIn.sentence, "Northwind asked for a new sign-in.");
    assert.equal(signIn.action, "Sign in again");
    assert.equal(signIn.needsPerson, true);
  }
  assert.match(resolveSyncCause({
    reason: "authentication_error",
    connector_error: { message: "The connector reported a problem." },
  }, "Northwind").sentence, /fault in DataConnect/);
});
