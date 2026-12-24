// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { productRunHistoryToConnectorRunSummary, sourceWorkForUnknownFailure } from "../server/ref-control.ts";
import type { ProductRunHistoryRecord } from "../server/stores/scheduler-store.ts";

test("the list projection keeps only a refresh claim; work classification ignores it", () => {
  const now = "2026-12-24T19:00:00.000Z";
  const error = { code: null, message: "Synthetic replacement requested.", retryable: false };
  const history: ProductRunHistoryRecord = {
    attempt: 1, checkpointSummary: null, startedAt: now, completedAt: now,
    connectorId: "fixture", connectorInstanceId: "fixture-connection",
    source: { id: "fixture", kind: "connector" }, runId: "fixture-run",
    status: "failed", recordsEmitted: 0, knownGaps: [],
    failureReason: "connector_reported_failed", connectorError: error,
  };
  const previous = productRunHistoryToConnectorRunSummary(history, null);
  assert.ok(previous);
  const projected = productRunHistoryToConnectorRunSummary({
    ...history, connectorError: { ...error, recovery_hint: { action: "refresh_credentials" } },
  }, null);
  assert.ok(projected);
  assert.deepEqual(projected.connector_error, { ...previous.connector_error, recovery_hint: "refresh_credentials" });
  for (const hint of ["not_retriable", "made_up"]) {
    const other = productRunHistoryToConnectorRunSummary({ ...history, connectorError: { ...error, recovery_hint: hint } }, null);
    assert.deepEqual(other?.connector_error, previous.connector_error);
  }
  for (const [schedule, streak, expected] of [
    [null, null, "needs_owner"],
    [{ enabled: true, effective_mode: "automatic" }, 1, "system_issue"],
    [{ enabled: true, effective_mode: "automatic" }, 3, "needs_owner"],
  ] as const) {
    const input = { schedule, streak, nowIso: now, fallback: "system_issue" as const };
    // Without a reason the stop is unknown, so the schedule decides; the claim must not turn it into a known stop.
    assert.equal(sourceWorkForUnknownFailure({ ...input, run: { ...previous, failure_reason: null } }), expected);
    assert.equal(sourceWorkForUnknownFailure({ ...input, run: { ...projected, failure_reason: null } }), expected);
    // A failure that the connector reported keeps the group it had, with and without the claim.
    assert.equal(sourceWorkForUnknownFailure({ ...input, run: previous }), "system_issue");
    assert.equal(sourceWorkForUnknownFailure({ ...input, run: projected }), "system_issue");
  }
});
