// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as words from "../lib/sync-cause.ts";

const runtime = readFileSync(new URL("../runtime/index.ts", import.meta.url), "utf8");
const syncPage = readFileSync(
  new URL("../../apps/console/src/app/(console)/syncs/[runId]/technical-page.tsx", import.meta.url),
  "utf8"
);

type Projection = {
  runFailureRecoveryHint?: (action: string, reported: unknown) => string | { action: string; retryable: boolean };
  runFailureRetryability?: (gaps: unknown, reported: unknown) => boolean | null;
};
const projection: Projection = words;

test("the terminal gap retains explicit connector retry advice without changing the gated action", () => {
  assert.deepEqual(projection.runFailureRecoveryHint?.("unknown", true), { action: "unknown", retryable: true });
  assert.deepEqual(projection.runFailureRecoveryHint?.("refresh_credentials", false), {
    action: "refresh_credentials",
    retryable: false,
  });
  assert.equal(projection.runFailureRecoveryHint?.("unknown", undefined), "unknown");
  assert.ok(runtime.includes("recoveryHint: runFailureRecoveryHint(doneRecoveryHint, connectorError?.retryable)"));
});

test("historical contradictory gaps resolve to the connector's explicit claim", () => {
  const historical = [{ kind: "run_failed", recovery_hint: { action: "unknown", retryable: false } }];
  assert.equal(projection.runFailureRetryability?.(historical, true), true);
  assert.equal(projection.runFailureRetryability?.(historical, undefined), false);
  assert.equal(projection.runFailureRetryability?.([], null), null);
  assert.ok(syncPage.includes("runFailureRetryability(failure.data.known_gaps, failure.data.connector_error_retryable)"));
});

test("the sign-in form reason is authored and does not repeat the connector's technical prose", () => {
  const message = "usaa_session_failed: page.waitForSelector: Timeout 20000ms exceeded";
  const cause = words.resolveSyncCause({ reason: "connector_reported_failed", connector_error: { message } }, "USAA");
  assert.equal(cause.sentence, "USAA’s sign-in page didn’t show the sign-in form.");
  assert.equal(cause.sentence.includes("waitForSelector"), false);
  const noReason = words.resolveSyncCause({ reason: "connector_reported_failed" }, "USAA");
  assert.ok(noReason.sentence.includes("doesn’t know why") || noReason.sentence.includes("doesn't know why"));
});
