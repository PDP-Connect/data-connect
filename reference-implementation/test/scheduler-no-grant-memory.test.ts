// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The scheduler used to remember, in memory, that a source's access grant had ended and then skip that source's
// scheduled syncs. Nothing ever set that memory (a scheduled run uses the owner's token, and only client tokens get a
// grant answer from the server), so it was removed. Collection-Profile grant-driven runs (`grantId` on a run) are a
// separate runtime feature and stay.
//
// This file proves the removed path cannot come back unnoticed: the types no longer admit it, and a run that somehow
// ends with a grant-like reason is recorded as a plain failure, never skipped or disabled.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createScheduler } from "../runtime/scheduler.ts";
import type { ConnectorSchedule, RunRecord, TerminalReason } from "../runtime/scheduler-domain-types.ts";
import { shouldRetryRunFailure } from "../runtime/scheduler-retry-classifier.ts";

const GRANT_REASONS = ["grant_consumed", "grant_expired", "grant_invalid", "grant_revoked"] as const;

test("the scheduler's types no longer admit grant reasons or a per-schedule grant flag", () => {
  for (const reason of GRANT_REASONS) {
    // @ts-expect-error a grant reason is not a TerminalReason any more
    const stopped: TerminalReason = reason;
    assert.equal(typeof stopped, "string");
  }
  const schedule: ConnectorSchedule = {
    connectorId: "c",
    connectorPath: "/unused",
    // @ts-expect-error the schedule has no grant access mode any more
    grantAccessMode: "single_use",
    intervalMs: 1,
    manifest: {},
    ownerSubjectId: "o",
    ownerToken: "t",
  };
  assert.equal(schedule.connectorId, "c");
});

test("a grant-like reason is not special to the retry classifier", () => {
  for (const reason of GRANT_REASONS) {
    const grantLike = shouldRetryRunFailure({ terminal_reason: reason } as never);
    const unknown = shouldRetryRunFailure({ terminal_reason: "some_unlisted_reason" } as never);
    assert.equal(grantLike, unknown, `${reason} must be treated like any other unlisted reason`);
  }
});

function writeDummyConnector(dir: string): string {
  const path = join(dir, "dummy.mjs");
  writeFileSync(path, "process.exit(0);\n", "utf8");
  return path;
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    // biome-ignore lint/performance/noAwaitInLoops: bounded poll loop, as in the sibling scheduler tests.
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("a run that ends with a grant-like reason is recorded as a plain failure, not skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sched-no-grant-"));
  try {
    const records: RunRecord[] = [];
    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath: writeDummyConnector(dir),
          intervalMs: 25,
          manifest: { capabilities: { refresh_policy: { background_safe: true } }, streams: [{ name: "items" }] },
          maxRetries: 0,
          ownerSubjectId: "owner",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (finished) => records.push(finished),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () =>
        ({
          connector_error: null,
          known_gaps: [],
          run_id: "run-grant-like",
          status: "failed",
          terminal_reason: "grant_revoked",
          trace_id: "trace-grant-like",
        }) as never,
    });
    try {
      scheduler.start();
      await waitFor(() => records.length >= 1, 5000);
    } finally {
      scheduler.stop();
    }
    const [record] = records;
    assert.ok(record);
    assert.equal(record.status, "failed");
    assert.notEqual(record.status, "skipped");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
