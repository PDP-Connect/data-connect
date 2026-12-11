// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { sourceWorkForUnknownFailure } from "../server/ref-control.ts";

type Input = Parameters<typeof sourceWorkForUnknownFailure>[0];

const NOW = "2026-12-01T12:00:00.000Z";
const PAST = "2026-12-01T11:00:00.000Z";
const FUTURE = "2026-12-01T13:00:00.000Z";

// A failed run whose cause the connector did not classify: the unknown-failure
// path this rule governs.
const unknownFailedRun = {
  status: "failed",
  failure_reason: null,
  terminal_reason: null,
  connector_error: null,
} as unknown as Input["run"];

function automaticSchedule(nextDueAt: string | null) {
  return {
    enabled: true,
    effective_mode: "automatic",
    human_attention_needed: false,
    ineligibility_reason: null,
    next_due_at: nextDueAt,
    scheduler_backoff: null,
  };
}

function classify(schedule: unknown, streak: number | null): string {
  return sourceWorkForUnknownFailure({
    run: unknownFailedRun,
    schedule,
    streak,
    nowIso: NOW,
    fallback: "system_issue",
  });
}

test("scheduled source with one unknown failure stays out of Needs you when the next check is overdue", () => {
  assert.equal(classify(automaticSchedule(PAST), 1), "system_issue");
});

test("scheduled source with one unknown failure stays out of Needs you when the next check is in the future", () => {
  assert.equal(classify(automaticSchedule(FUTURE), 1), "system_issue");
});

test("scheduled source reaches Needs you after three consecutive failed checks, whether the next check is due or not", () => {
  assert.equal(classify(automaticSchedule(PAST), 3), "needs_owner");
  assert.equal(classify(automaticSchedule(FUTURE), 3), "needs_owner");
});

test("manual source (no schedule row) counts as Needs you at once", () => {
  assert.equal(classify(null, 1), "needs_owner");
});

test("schedule that is paused or needs attention is not automatic and counts at once", () => {
  const paused = { ...automaticSchedule(FUTURE), enabled: false, effective_mode: "paused" };
  const attention = { ...automaticSchedule(PAST), human_attention_needed: true };
  assert.equal(classify(paused, 1), "needs_owner");
  assert.equal(classify(attention, 1), "needs_owner");
});
