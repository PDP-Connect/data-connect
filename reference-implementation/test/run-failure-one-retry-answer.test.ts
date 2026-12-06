// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { resolveSyncCause, runFailureRecoveryHint, runFailureRetryability } from "../lib/sync-cause.ts";
import { buildKnownGap } from "../runtime/connector-gap-bounding.ts";
import { runRequiresOwnerAuthRepair, shouldRetryRunFailure } from "../runtime/scheduler-retry-classifier.ts";
import { gapRecoveryAction } from "../server/connector-gap-classification.ts";

const stopped = "The last sync couldn’t finish. Your records are kept. DataConnect ran into a problem while copying from Northwind. What it recorded is under Technical details.";
const unknown = "The last sync stopped and DataConnect doesn’t know why. Your records are kept.";

test("gated advice uses one object at the run gap boundary", () => {
  assert.deepEqual(runFailureRecoveryHint("unknown", true), { action: "unknown", retryable: true });
  assert.deepEqual(runFailureRecoveryHint("refresh_credentials", false), {
    action: "refresh_credentials",
    retryable: false,
  });
  assert.deepEqual(runFailureRecoveryHint("unknown", undefined), { action: "unknown", retryable: undefined });
});

test("persisted connector advice is read once without granting a retry", () => {
  const makeGap = (action: string, advice: unknown) => buildKnownGap({
    kind: "run_failed",
    reason: "connector_reported_failed",
    recoveryHint: runFailureRecoveryHint(action, advice),
  });
  const cases = [
    { advice: true, action: "unknown", expected: true },
    { advice: false, action: "retry_by_runtime", expected: false },
    { advice: undefined, action: "unknown", expected: false },
    { advice: undefined, action: "retry_by_runtime", expected: true },
  ] as const;
  for (const { advice, action, expected } of cases) {
    const gap = makeGap(action, advice);
    assert.deepEqual(gap.recovery_hint, { action, retryable: expected });
    assert.equal(gapRecoveryAction(gap), action);
    assert.equal(runFailureRetryability([gap], undefined), expected);
    assert.equal(shouldRetryRunFailure({
      response_status: 503,
      connector_error: advice === undefined ? {} : { retryable: advice },
      known_gaps: [gap],
    }), false);
  }
  assert.equal(shouldRetryRunFailure({ response_status: 503 }), true);
  const authGap = makeGap("refresh_credentials", false);
  assert.equal(runRequiresOwnerAuthRepair({ known_gaps: [authGap] }), true);
  assert.equal(runRequiresOwnerAuthRepair({ known_gaps: [makeGap("unknown", true)] }), false);
});

test("the technical retry summary preserves an explicit false over legacy defaults", () => {
  const old = [{ kind: "run_failed", recovery_hint: { action: "retry_by_runtime", retryable: true } }];
  assert.equal(runFailureRetryability(old, false), false);
  assert.equal(runFailureRetryability(old, undefined), true);
  assert.equal(runFailureRetryability([], undefined), null);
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
