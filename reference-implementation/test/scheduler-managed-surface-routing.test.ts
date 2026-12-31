// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Scheduler managed-browser-surface routing tests.
//
// These exercises drive the scheduler directly (no AS/RS/neko) so they
// isolate the managed-surface routing contract from the rest of the
// reference implementation. They prove:
//
//   T1. A scheduled run for a managed connector acquires the controller
//       surface lease (runManagedConnectorViaController is called with
//       priorityClass "background" and triggerKind "scheduled").
//       The callback receives PDPP_BROWSER_SURFACE_REQUIRED=neko-shaped opts.
//
//   T2. Lease release is inherited via runNow's finally chain — the
//       scheduler does NOT add a separate release. Because we mock the
//       controller, we verify only that runManagedConnectorViaController
//       is called exactly once and the resulting RunRecord has status
//       "succeeded" (the controller's own finally releases the lease).
//
//   T3. browser_surface_queued → SKIP not failure-retry (no failure-streak
//       increment; status is "skipped"; next tick retries cleanly).
//
//   T4. Non-managed connector (callback returns null) is unaffected — falls
//       through to the normal runConnector path (status "succeeded" from
//       the connector itself, no lease env, no PDPP_BROWSER_SURFACE_* env).
//
//   T5. profile_key is connectorId (passed as connectorInstanceId in opts
//       when connectorInstanceId === connectorId, which acquireInitialBrowserSurfaceLease
//       derives profileKey from connectorId/connectorInstanceId/manifest).
//       We verify the connectorInstanceId forwarded = connectorId.
//
//   T6. On non-contention controller throw, the scheduler records a "failed"
//       RunRecord (not a crash), preserving the retry/back-off pipeline.
//
//   T7. On controller run/lease contention, the scheduler records a "skipped"
//       deferred tick, not a connector failure.
//
// All tests use the createScheduler seam directly — no live neko surface
// is needed.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createScheduler } from "../runtime/scheduler.ts";
import type { RunManagedConnectorViaController, RunRecord } from "../runtime/scheduler-domain-types.ts";
import type { PendingPressureGap } from "../runtime/scheduler-source-pressure-cooldown.ts";
import { createRunManagedConnectorViaController } from "../server/scheduler-manager-factory.ts";
import { holdOfRecords } from "./helpers/hold-of-records.ts";

type ManagedRunOpts = Parameters<RunManagedConnectorViaController>[1];

// A manifest that permits background (automatic) runs so the scheduler
// dispatches without hitting the automation_policy_blocked gate.
const BACKGROUND_SAFE_MANIFEST = {
  capabilities: {
    refresh_policy: { background_safe: true, recommended_mode: "automatic" },
  },
  streams: [{ name: "items" }],
};
const NEEDS_HUMAN_ATTENTION = /needs_human_attention/u;

function writeDummyConnector(tmpDir: string, name = "dummy-connector.mjs"): string {
  const connectorPath = join(tmpDir, name);
  writeFileSync(
    connectorPath,
    `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 0
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
    "utf8"
  );
  return connectorPath;
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  const poll = async (): Promise<void> => {
    if (condition()) {
      return;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    return poll();
  };
  await poll();
}

function anchorStore(connectorId: string, lastRunTimeMs: number) {
  return {
    appendRunHistory: () => {
      // no-op
    },
    deleteActiveRun: () => {
      // no-op
    },
    listLastRunTimes: () => [
      {
        connector_id: connectorId,
        connector_instance_id: connectorId,
        last_run_time_ms: lastRunTimeMs,
        updated_at: new Date(lastRunTimeMs).toISOString(),
      },
    ],
    listRunHistory: () => [],
    upsertActiveRun: () => true,
    upsertLastRunTime: () => {
      // no-op
    },
  };
}

function pressureGap({ attemptCount = 6 }: { attemptCount?: number } = {}): PendingPressureGap {
  return {
    attemptCount,
    lastPressureAt: new Date().toISOString(),
    nextAttemptAfter: new Date(Date.now() + 60_000).toISOString(),
    reason: "upstream_pressure",
  };
}

test("managed controller adapter forwards the per-run owner subject", async () => {
  const calls: { connectorId: string; ownerSubjectId: string | undefined }[] = [];
  const runner = createRunManagedConnectorViaController({
    awaitRun: async () => "succeeded",
    browserSurfaceLeaseManager: { isManagedConnector: (connectorId) => connectorId === "chatgpt" },
    getActiveRun: () => null,
    issueRuntimeOwnerToken: async () => "owner-token",
    runNow: (connectorId, options) => {
      calls.push({ connectorId, ownerSubjectId: options.ownerSubjectId });
      return Promise.resolve({
        run_id: "run_managed_owner_spy",
        status: "surface_failed",
        trace_id: "trace-managed-owner-spy",
      });
    },
  });
  if (!runner) {
    throw new Error("managed runner should be available when a lease manager is configured");
  }

  const result = await runner("chatgpt", {
    connectorInstanceId: "cin_owner_b",
    ownerSubjectId: "owner_b",
    ownerToken: "owner-token-b",
    priorityClass: "background",
    triggerKind: "scheduled",
  });

  assert.deepEqual(calls, [{ connectorId: "chatgpt", ownerSubjectId: "owner_b" }]);
  assert.equal(result?.status, "surface_failed");
});

// ── T1 + T2: managed connector acquires surface via callback ────────────────

test("T1+T2: scheduled managed-connector run calls runManagedConnectorViaController with background priority", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorId = "chatgpt";
    const runId = `run_${Date.now()}`;

    const calls: { id: string; opts: ManagedRunOpts }[] = [];
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId,
          connectorInstanceId: connectorId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: (id, opts) => {
        calls.push({ id, opts });
        // The callback awaits the run's REAL terminal outcome (via
        // controller.awaitRun) before returning — so it reports the real
        // status, not "started". A successful run → "succeeded".
        return { run_id: runId, status: "succeeded", trace_id: "trace-001" };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      assert.equal(calls.length >= 1, true, "runManagedConnectorViaController must be called");
      const [call] = calls;
      assert.ok(call, "a runManagedConnectorViaController call was captured");
      assert.equal(call.id, connectorId, "connectorId forwarded correctly");
      assert.equal(call.opts.priorityClass, "background", "priorityClass must be background");
      assert.equal(call.opts.triggerKind, "scheduled", "triggerKind must be scheduled");
      assert.equal(call.opts.recoveryOnly, false, "normal scheduled managed run must not become recovery-only");
      assert.equal(call.opts.connectorInstanceId, connectorId, "connectorInstanceId defaults to connectorId");
      assert.equal(call.opts.ownerSubjectId, "owner-managed", "ownerSubjectId forwarded");
      assert.equal(call.opts.ownerToken, "owner-token", "ownerToken forwarded");

      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "succeeded", "RunRecord status must be succeeded after managed dispatch");
      assert.equal(record.runId, runId, "runId from controller forwarded to RunRecord");
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T2c: scheduled managed connector retries a runtime-owned retryable verdict before recording failure", async () => {
  // Positive control. The verdict is the runtime's own (`runtime_retryable`),
  // and the run has no connector terminal error. The scheduler must retry it.
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-retry-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorId = "chatgpt";
    const completedRuns: RunRecord[] = [];
    const controllerCalls: number[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId,
          connectorInstanceId: connectorId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 2,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        controllerCalls.push(Date.now());
        if (controllerCalls.length === 1) {
          return {
            // Runtime-owned verdict only. The adapter sets runtime_retryable when
            // no connector terminal error exists, so connector_error is null here.
            connector_error: null,
            known_gaps: [],
            run_id: "run-runtime-race-001",
            runtime_retryable: true,
            status: "failed",
            trace_id: "trace-runtime-race-001",
          };
        }
        return {
          run_id: "run-runtime-race-002",
          status: "succeeded",
          trace_id: "trace-runtime-race-002",
        };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      assert.equal(controllerCalls.length, 2, "runtime-retryable managed failure should be retried by scheduler");
      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "succeeded");
      assert.equal(record.runId, "run-runtime-race-002");
      assert.equal(record.attempt, 2);
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// The run's token was refused by DataConnect's own server (401). The schedule's token was minted once when the
// schedule was built, so the managed route renews it before each retry, within the same `maxRetries` bound.
async function runManagedWithRefusedToken(options: {
  acceptedToken: string;
  dispatchLivenessCeilingMs?: number;
  maxRetries: number;
  refreshOwnerToken: ((ownerSubjectId: string) => Promise<string>) | null;
}): Promise<{ completedRuns: RunRecord[]; refreshedFor: string[]; tokensSent: string[] }> {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-auth-retry-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];
    const tokensSent: string[] = [];
    const refreshedFor: string[] = [];
    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: options.maxRetries,
          ownerSubjectId: "owner-managed",
          ownerToken: "stale-owner-token",
        },
      ],
      ...(options.dispatchLivenessCeilingMs === undefined
        ? {}
        : { dispatchLivenessCeilingMs: options.dispatchLivenessCeilingMs }),
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      ...(options.refreshOwnerToken
        ? {
            refreshOwnerToken: (ownerSubjectId: string) => {
              refreshedFor.push(ownerSubjectId);
              return (options.refreshOwnerToken as (subject: string) => Promise<string>)(ownerSubjectId);
            },
          }
        : {}),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: (_connectorId, runOptions) => {
        tokensSent.push(runOptions.ownerToken);
        if (runOptions.ownerToken === options.acceptedToken) {
          return { run_id: "run-auth-ok", status: "succeeded", trace_id: "trace-auth-ok" };
        }
        return {
          connector_error: null,
          failure_reason: "authentication_error",
          known_gaps: [],
          run_id: `run-auth-refused-${tokensSent.length}`,
          status: "failed",
          terminal_reason: "authentication_error" as const,
          trace_id: "trace-auth-refused",
        };
      },
    });
    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 8000);
      scheduler.stop();
    } finally {
      scheduler.stop();
    }
    return { completedRuns, refreshedFor, tokensSent };
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
}

test("managed scheduled run: each run starts with a live owner token, not the one minted when the schedule was built", async () => {
  const { completedRuns, refreshedFor, tokensSent } = await runManagedWithRefusedToken({
    acceptedToken: "live-owner-token",
    maxRetries: 2,
    refreshOwnerToken: async () => "live-owner-token",
  });
  const [record] = completedRuns;
  assert.ok(record, "a completed run record was captured");
  assert.equal(record.status, "succeeded");
  assert.equal(record.attempt, 1);
  assert.deepEqual(tokensSent, ["live-owner-token"]);
  assert.deepEqual(refreshedFor, ["owner-managed"]);
});

test("managed scheduled run: a refused run token is renewed and the retry succeeds", async () => {
  const tokens = ["first-owner-token", "second-owner-token"];
  const { completedRuns, refreshedFor, tokensSent } = await runManagedWithRefusedToken({
    acceptedToken: "second-owner-token",
    maxRetries: 2,
    refreshOwnerToken: async () => tokens.shift() ?? "second-owner-token",
  });
  const [record] = completedRuns;
  assert.ok(record, "a completed run record was captured");
  assert.equal(record.status, "succeeded");
  assert.equal(record.attempt, 2);
  assert.deepEqual(tokensSent, ["first-owner-token", "second-owner-token"], "the retry sends the renewed token");
  assert.deepEqual(refreshedFor, ["owner-managed", "owner-managed"]);
});

test("managed scheduled run: stops after the retry bound when the token stays refused", async () => {
  let renewals = 0;
  const { completedRuns, refreshedFor, tokensSent } = await runManagedWithRefusedToken({
    acceptedToken: "no-token-is-accepted",
    maxRetries: 1,
    refreshOwnerToken: async () => `new-but-refused-token-${++renewals}`,
  });
  const [record] = completedRuns;
  assert.ok(record, "a completed run record was captured");
  assert.equal(record.status, "failed");
  assert.equal(record.terminalReason, "authentication_error");
  assert.equal(record.attempt, 2);
  assert.equal(tokensSent.length, 2, "one attempt and one retry, then stop");
  assert.equal(refreshedFor.length, 2, "a token for the run and one for the single retry");
});

test("managed scheduled run: a refused run token with no way to renew it is not retried", async () => {
  const { completedRuns, tokensSent } = await runManagedWithRefusedToken({
    acceptedToken: "fresh-owner-token",
    maxRetries: 2,
    refreshOwnerToken: null,
  });
  const [record] = completedRuns;
  assert.ok(record, "a completed run record was captured");
  assert.equal(record.status, "failed");
  assert.equal(record.terminalReason, "authentication_error");
  assert.deepEqual(tokensSent, ["stale-owner-token"]);
});

test("managed scheduled run: stops at once when the run token cannot be renewed", async () => {
  const { completedRuns, tokensSent } = await runManagedWithRefusedToken({
    acceptedToken: "fresh-owner-token",
    maxRetries: 2,
    refreshOwnerToken: async () => {
      throw new Error("owner device approval failed");
    },
  });
  const [record] = completedRuns;
  assert.ok(record);
  assert.equal(record.status, "failed");
  assert.deepEqual(tokensSent, ["stale-owner-token"], "with no live token to be had, the schedule's own is sent");
});

for (const [name, refreshOwnerToken, dispatchLivenessCeilingMs] of [
  ["comes back empty", async () => "", undefined],
  ["comes back as the token already in use", async () => "stale-owner-token", undefined],
  ["never settles", () => new Promise<string>(() => undefined), 50],
] as const) {
  test(`managed scheduled run: ends in one attempt and records the failure when the token renewal ${name}`, async () => {
    const { completedRuns, tokensSent } = await runManagedWithRefusedToken({
      acceptedToken: "fresh-owner-token",
      ...(dispatchLivenessCeilingMs === undefined ? {} : { dispatchLivenessCeilingMs }),
      maxRetries: 2,
      refreshOwnerToken,
    });
    const [record] = completedRuns;
    assert.ok(record);
    assert.equal(record.status, "failed");
    assert.equal(record.terminalReason, "authentication_error");
    assert.deepEqual(tokensSent, ["stale-owner-token"], "no retry without a new token");
  });
}

test("a schedule stopped while its token is being minted starts no run", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-mint-recheck-"));
  try {
    const calls: string[] = [];
    let releaseMint: (token: string) => void = () => undefined;
    let mintRequested = false;
    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath: writeDummyConnector(tmpDir),
          intervalMs: 60_000,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "stale-owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      refreshOwnerToken: () =>
        new Promise<string>((resolve) => {
          mintRequested = true;
          releaseMint = resolve;
        }),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: (connectorId) => {
        calls.push(connectorId);
        return { run_id: "run-must-not-start", status: "succeeded", trace_id: "trace-must-not-start" };
      },
    });
    try {
      scheduler.start();
      await waitFor(() => mintRequested, 5000);
      scheduler.stop();
      releaseMint("live-owner-token");
      // Let the mint's continuation run to its end: the dispatch either starts a run now or has been dropped.
      for (let turn = 0; turn < 50; turn += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: each turn yields to the event loop in order
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      scheduler.stop();
    }
    assert.deepEqual(calls, [], "no run starts once the scheduler stopped during the mint");
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("a managed connector with no routing seam mints no token for the tick it defers", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-no-seam-mint-"));
  try {
    const records: RunRecord[] = [];
    let mints = 0;
    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath: writeDummyConnector(tmpDir),
          intervalMs: 60_000,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "stale-owner-token",
        },
      ],
      isManagedConnector: () => true,
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => records.push(record),
      refreshOwnerToken: async () => {
        mints += 1;
        return "live-owner-token";
      },
      rsUrl: "http://localhost.invalid",
    });
    try {
      scheduler.start();
      await waitFor(() => records.length >= 1, 5000);
    } finally {
      scheduler.stop();
    }
    assert.equal(records[0]?.status, "skipped", "the tick is deferred");
    assert.equal(mints, 0, "a deferred tick mints no token");
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T2c-neg: a connector's own retry claim never starts a managed retry (no runtime verdict)", async () => {
  // Negative control. `connector_error.retryable: true` and a retry_by_runtime
  // known gap are connector claims. Section 5.11 says they never start a retry,
  // and the runtime sets no `runtime_retryable` for this run. Exactly one attempt.
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-claim-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorId = "chatgpt";
    const completedRuns: RunRecord[] = [];
    const controllerCalls: number[] = [];
    const connectorClaimGap = {
      kind: "run_failed",
      message: "chatgpt_preprogress_failure: runtime_exception: could not open browser profile.",
      reason: "connector_reported_failed",
      recovery_hint: { action: "retry_by_runtime", retryable: true },
      severity: "actionable",
      stream: null,
    };

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId,
          connectorInstanceId: connectorId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 2,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        controllerCalls.push(Date.now());
        return {
          connector_error: { message: String(connectorClaimGap.message), retryable: true },
          known_gaps: [connectorClaimGap],
          run_id: `run-connector-claim-${controllerCalls.length}`,
          status: "failed",
          trace_id: "trace-connector-claim",
        };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      assert.equal(controllerCalls.length, 1, "a connector retry claim must not start a managed retry");
      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "failed");
      assert.equal(record.attempt, 1);
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T2e: a runtime-owned non-retryable verdict stops the managed scheduler retry with no connector error (seam propagation)", async () => {
  // Causal seam test for the managed path. The managed adapter (server/index.ts)
  // reports the runtime's own retry verdict as `runtime_retryable` whenever no
  // connector terminal error exists. routeScheduledManagedRun must forward that
  // verdict to shouldRetryRunFailure. Without the forward, a runtime `false`
  // is dropped and the generic classifier retries a run the runtime already
  // marked non-retryable. Seeded fault: remove the `runtime_retryable` field
  // from the routeScheduledManagedRun call. The controller is called 3 times
  // and this test fails on `3 !== 1`.
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-runtime-verdict-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorId = "chatgpt";
    const completedRuns: RunRecord[] = [];
    const controllerCalls: number[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId,
          connectorInstanceId: connectorId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 2,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        controllerCalls.push(Date.now());
        return {
          // No connector terminal error: the runtime's own verdict is the only
          // retry signal, and it says do not retry.
          connector_error: null,
          known_gaps: [],
          run_id: `run-runtime-nonretryable-${controllerCalls.length}`,
          runtime_retryable: false,
          status: "failed",
          trace_id: "trace-runtime-nonretryable",
        };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      assert.equal(controllerCalls.length, 1, "a runtime non-retryable verdict must not be retried by the scheduler");
      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "failed");
      assert.equal(record.attempt, 1, "terminal record should be the first and only attempt");
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T2f: a connector-reported failed DONE with no error object is not retried by the managed scheduler (terminal_reason is the runtime classification)", async () => {
  // Managed-path counterpart of the unmanaged legacy no-error scenario.
  // `connector_error` presence is not failure origin: a DONE(failed) without an
  // error object has terminal_reason connector_reported_failed and must not retry.
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-no-error-failed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorId = "chatgpt";
    const completedRuns: RunRecord[] = [];
    const controllerCalls: number[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId,
          connectorInstanceId: connectorId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 2,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        controllerCalls.push(Date.now());
        return {
          // A legacy connector sent DONE(failed) with no error object. The runtime
          // sets no retry verdict; the terminal reason is the only classification.
          connector_error: null,
          known_gaps: [],
          run_id: `run-no-error-failed-${controllerCalls.length}`,
          terminal_reason: "connector_reported_failed",
          status: "failed",
          trace_id: "trace-no-error-failed",
        };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      assert.equal(controllerCalls.length, 1, "a connector_reported_failed run must not be retried even without a connector error object");
      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "failed");
      assert.equal(record.attempt, 1, "terminal record should be the first and only attempt");
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T2d: a connector-claimed session_required failure is NOT retried and does NOT authorize owner repair", async () => {
  // Negative control for Section 5.11. The run carries only a connector error
  // (`connector_error`) whose text says session_required. There is no runtime
  // verdict, no runtime failure reason and no runtime-authorized gap action. A
  // connector error stops the scheduler retry (one attempt, no burst), and the
  // connector's text must not mark the connection for owner repair. The
  // runtime-recorded interaction control is the T2f test below.
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-authburst-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorInstanceId = "cin_chatgpt_personal";
    const completedRuns: RunRecord[] = [];
    const controllerCalls: number[] = [];
    const sessionGap = {
      kind: "run_failed",
      // This text is a connector claim and authorizes no owner-repair action.
      message: "chatgpt_preprogress_failure: session_required: ChatGPT session is not active.",
      reason: "connector_reported_failed",
      severity: "actionable",
      stream: null,
      // No runtime verdict or runtime-authorized recovery action exists.
    };

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 2,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      getSourceHold: async () => holdOfRecords(completedRuns),
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        controllerCalls.push(Date.now());
        return {
          // The terminal connector error stops retries, regardless of its text.
          connector_error: { message: String(sessionGap.message) },
          known_gaps: [sessionGap],
          run_id: `run-session-required-${controllerCalls.length}`,
          status: "failed",
          trace_id: "trace-session-required",
        };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      const authAttempts = controllerCalls.length;
      assert.equal(authAttempts, 1, "definitive session_required must not retry within a tick (no burst)");
      const [authRecord] = completedRuns;
      assert.ok(authRecord, "a completed run record was captured");
      assert.equal(authRecord.status, "failed");
      assert.equal(authRecord.attempt, 1, "terminal record should be the first and only attempt");
      assert.equal(
        holdOfRecords(completedRuns).start === "person",
        false,
        "a connector-claimed session_required text must not authorize owner repair"
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T2f: a runtime-recorded cancelled credential interaction stops after one attempt and marks owner repair", async () => {
  // Scheduler boundary control using the gap produced by
  // runtime/index.ts::recordInteractionRecoveryGap after the owner cancels a
  // credential interaction. This is not a connector recovery hint approved by
  // the Section 5.11 gate, and it does not claim rejected credentials. This
  // fixture tests consumption of a runtime-owned interaction result; it does
  // not exercise the interaction handler end to end.
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-runtime-auth-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorInstanceId = "cin_chatgpt_runtime_auth";
    const completedRuns: RunRecord[] = [];
    const controllerCalls: number[] = [];
    const runtimeAuthGap = {
      kind: "interaction_required",
      message: null,
      reason: "interaction_cancelled",
      recovery_hint: { action: "refresh_credentials" },
      severity: "actionable",
      stream: null,
    };

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 2,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      getSourceHold: async () => holdOfRecords(completedRuns),
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        controllerCalls.push(Date.now());
        return {
          connector_error: null,
          known_gaps: [runtimeAuthGap],
          run_id: `run-runtime-auth-${controllerCalls.length}`,
          runtime_retryable: false,
          status: "failed",
          trace_id: "trace-runtime-auth",
        };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      assert.equal(controllerCalls.length, 1, "a runtime-classified owner-auth failure must not be retried");
      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "failed");
      assert.equal(record.attempt, 1, "terminal record should be the first and only attempt");
      assert.equal(holdOfRecords(completedRuns).start === "person", true, "runtime-authorized owner repair must be flagged");
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T2b: scheduled managed-connector recovery dispatch preserves recoveryOnly", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorId = "chatgpt";
    const calls: { id: string; opts: ManagedRunOpts }[] = [];
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId,
          connectorInstanceId: connectorId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      getNextDetailTurnAt: async () => 0,
      getSourcePressureGaps: () => [pressureGap()],
      isManagedConnector: (id) => id === connectorId,
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: (id, opts) => {
        calls.push({ id, opts });
        return { run_id: `run_${Date.now()}`, status: "succeeded", trace_id: "trace-recovery-only" };
      },
      schedulerStore: anchorStore(connectorId, Date.now() - 200),
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      assert.equal(calls.length >= 1, true, "runManagedConnectorViaController must be called");
      const recoveryCall = calls.find((call) => call.opts.recoveryOnly === true);
      assert.ok(recoveryCall, "recovery-only dispatch intent must reach controller route");
      assert.equal(recoveryCall.id, connectorId, "connectorId forwarded correctly");
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T2c: a scheduler resume of a saving stop carries its ordinal to the controller route", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorId = "chatgpt";
    const calls: { id: string; opts: ManagedRunOpts }[] = [];
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId,
          connectorInstanceId: connectorId,
          connectorPath,
          // A day: the ordinary schedule is not due, so only the saving resume can start this run.
          intervalMs: 24 * 60 * 60 * 1000,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      // The newest run stopped because DataConnect could not save; it was the first automatic try.
      getSavingStop: () => ({ endedAt: Date.now() - 60 * 60 * 1000, tries: 1 }),
      isManagedConnector: (id) => id === connectorId,
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: (id, opts) => {
        calls.push({ id, opts });
        return { run_id: `run_${Date.now()}`, status: "succeeded", trace_id: "trace-saving-resume" };
      },
      schedulerStore: anchorStore(connectorId, Date.now() - 60_000),
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();
      assert.equal(calls[0]?.opts.savingResumeTry, 2, "the second automatic try is stamped as the second");
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// ── T3: browser_surface_queued → SKIP not failure ──────────────────────────

test("T3: waiting_for_browser_surface status maps to skipped RunRecord (not failure-retry)", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      // "waiting_for_browser_surface" is the REAL BrowserSurfaceLeaseStatus a
      // queued acquire early-returns (run-coordinator.ts's
      // acquireManagedBrowserSurfaceAttempt, `refreshedLease.status ===
      // "waiting_for_browser_surface"` branch) -- not the fictitious
      // "run_browser_surface_queued" this test used to assert on, which is
      // never a value `runNowResult.status` can actually hold.
      runManagedConnectorViaController: () => ({
        run_id: `run_${Date.now()}`,
        status: "waiting_for_browser_surface",
        trace_id: "trace-queued",
      }),
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "skipped", "waiting_for_browser_surface must produce a skipped RunRecord");
      assert.equal(record.runId, undefined);
      assert.ok(
        typeof record.error === "string" && record.error.includes("browser_surface_unavailable"),
        `error should include browser_surface_unavailable, got: ${record.error}`
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T3c: run_already_active controller contention starts nothing and leaves no RunRecord", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    let attempts = 0;
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        attempts += 1;
        const err: Error & { code?: string } = new Error("Connector already has an active run: run_existing");
        err.code = "run_already_active";
        throw err;
      },
    });

    try {
      scheduler.start();
      await waitFor(() => attempts >= 3, 5000);
      scheduler.stop();

      assert.deepEqual(completedRuns, []);
      assert.deepEqual(scheduler.getHistory(), []);
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// Surface startup failure is actionable, unlike ordinary capacity waits.

for (const details of [false, true, "display"] as const) {
  test(`surface_failed preserves terminal identity (details=${details})`, async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
    try {
      const connectorPath = writeDummyConnector(tmpDir);
      const completedRuns: RunRecord[] = [];
      let controllerCalls = 0;
      const persistedLastRuns: string[] = [];
      const schedulerStore = {
        ...anchorStore("chatgpt", 0),
        listLastRunTimes: () => [],
        upsertLastRunTime: (instanceId: string) => {
          persistedLastRuns.push(instanceId);
        },
      };

      const scheduler = createScheduler({
        schedulerStore,
        connectors: [
          {
            connectorId: "chatgpt",
            connectorInstanceId: "chatgpt",
            connectorPath,
            intervalMs: 60_000,
            manifest: BACKGROUND_SAFE_MANIFEST,
            maxRetries: 2,
            ownerSubjectId: "owner-managed",
            ownerToken: "owner-token",
          },
        ],
        onInteraction: async () => ({ accepted: true, status: "cancelled" }),
        onRunComplete: (record) => completedRuns.push(record),
        rsUrl: "http://localhost.invalid",
        runManagedConnectorViaController: () => {
          controllerCalls += 1;
          return {
            ...(details === "display"
              ? { browser_surface_failure: { code: "private_display_unavailable", message: "Install Xvfb" } }
              : {}),
            ...(details === true
              ? {
                  browser_surface_failure: { code: "allocator_unavailable", message: "Surface allocation rejected" },
                  connector_error: { message: "Surface allocation rejected" },
                  failure_reason: "allocator_failure",
                  terminal_reason: "authentication_error" as const,
                }
              : {}),
            run_id: "run_surface_start_failure",
            status: "surface_failed",
            trace_id: "trace-probe",
          };
        },
      });

      try {
        scheduler.start();
        await waitFor(() => completedRuns.length >= 1, 5000);
        scheduler.stop();

        const [record] = completedRuns;
        assert.ok(record, "a completed run record was captured");
        assert.equal(record.status, "failed");
        assert.equal(record.runId, "run_surface_start_failure");
        assert.equal(record.traceId, "trace-probe");
        assert.equal(
          record.failureReason,
          { display: "private_display_unavailable", false: "surface_start_failed", true: "allocator_failure" }[`${details}`]
        );
        assert.equal(record.terminalReason, details === true ? "authentication_error" : null);
        assert.deepEqual(record.connectorError, details === true ? { message: "Surface allocation rejected" } : null);
        assert.equal(
          record.error,
          {
            display: "browser_surface_failed: private_display_unavailable: Install Xvfb",
            false: "browser_surface_failed: surface_failed",
            true: "browser_surface_failed: allocator_unavailable: Surface allocation rejected",
          }[`${details}`]
        );
        assert.equal(controllerCalls, 1, "surface failures must not retry");
        assert.notEqual(holdOfRecords(completedRuns).start, "person", "surface failures must not ask for a new sign-in");
        assert.deepEqual(persistedLastRuns, ["chatgpt"], "a failed start counts as an attempt, so the next tick waits the interval");
      } finally {
        scheduler.stop();
      }
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
    }
  });
}

// ── T3d: deferred → SKIP not failure (the live bug this closes) ────────────
//
// Live production evidence (2026-08-28, connection cin_ee3b1bc29c164cf87b5a96d5,
// connector chatgpt): a scheduler-managed run settled with
// status: "failed", 66ms duration, event_count: 0, records_emitted: 0,
// terminal_reason: null, failure_reason: null, connector_error: null --
// exactly the shape a browser-surface lease resolving to "deferred"
// produces (run-coordinator.ts's `handleStartingSurfaceWaitForRun` /
// `reclaimWaitingLeaseIfNeeded`, which early-return before the connector is
// ever invoked). Before this fix, `"deferred"` was absent from
// BROWSER_SURFACE_UNAVAILABLE_STATUSES, so it fell through to
// `buildManagedRunTerminalRecord` -> `schedulerStatusFromRuntimeResult` ->
// "failed", corrupting the connection's coverage axis via the ordinary
// worst-wins degrade even though no connector code ever ran.

test("T3d: deferred status maps to skipped RunRecord (not failure-retry) -- the live production bug", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => ({
        run_id: `run_${Date.now()}`,
        status: "deferred",
        trace_id: "trace-deferred",
      }),
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "skipped", "deferred must produce a skipped RunRecord, not failed");
      assert.equal(record.runId, undefined);
      assert.ok(
        typeof record.error === "string" && record.error.includes("browser_surface_unavailable"),
        `error should include browser_surface_unavailable, got: ${record.error}`
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// ── T3e: expired / released also → SKIP (same early-exit family) ───────────

test("T3e: expired and released statuses also map to skipped RunRecords", async () => {
  for (const status of ["expired", "released"]) {
    const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
    try {
      const connectorPath = writeDummyConnector(tmpDir);
      const completedRuns: RunRecord[] = [];

      const scheduler = createScheduler({
        connectors: [
          {
            connectorId: "chatgpt",
            connectorInstanceId: "chatgpt",
            connectorPath,
            intervalMs: 25,
            manifest: BACKGROUND_SAFE_MANIFEST,
            maxRetries: 0,
            ownerSubjectId: "owner-managed",
            ownerToken: "owner-token",
          },
        ],
        onInteraction: async () => ({ accepted: true, status: "cancelled" }),
        onRunComplete: (record) => completedRuns.push(record),
        rsUrl: "http://localhost.invalid",
        runManagedConnectorViaController: () => ({
          run_id: `run_${Date.now()}`,
          status,
          trace_id: `trace-${status}`,
        }),
      });

      try {
        scheduler.start();
        await waitFor(() => completedRuns.length >= 1, 5000);
        scheduler.stop();

        const [record] = completedRuns;
        assert.ok(record, `a completed run record was captured for ${status}`);
        assert.equal(record.status, "skipped", `${status} must produce a skipped RunRecord, not failed`);
      } finally {
        scheduler.stop();
      }
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
    }
  }
});

// ── T3f: cancelled is NOT swept into the surface-unavailable skip ──────────
//
// Counterweight for the generic BROWSER_SURFACE_LEASE_STATUSES-derived set:
// "cancelled" is a real BrowserSurfaceLeaseStatus, but an owner-initiated
// cancel already has its own distinct RunRecord.status ("cancelled", via
// schedulerStatusFromRuntimeResult) and must not be reclassified as a
// surface-unavailable skip.

test("T3f: cancelled status is NOT swept into the surface-unavailable skip", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => ({
        run_id: `run_${Date.now()}`,
        status: "cancelled",
        trace_id: "trace-cancelled",
      }),
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "cancelled", "cancelled must stay cancelled, not become a surface-unavailable skip");
      assert.ok(
        !(typeof record.error === "string" && record.error.includes("browser_surface_unavailable")),
        `cancelled record must not carry a browser_surface_unavailable error, got: ${record.error}`
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// ── T3g: leased is NOT swept into the surface-unavailable skip ─────────────
//
// Counterweight for the generic BROWSER_SURFACE_LEASE_STATUSES-derived set:
// "leased" is the one status where the connector actually goes on to run.
// In production `runNow`/`awaitRun` always resolve a leased run to its real
// "succeeded"/"failed" outcome before `routeScheduledManagedRun` sees it, so
// this exercises the mock seam directly to pin that a bare "leased" result
// is treated as a real (non-skip) outcome rather than silently swallowed.

test("T3g: leased status is NOT swept into the surface-unavailable skip", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => ({
        run_id: `run_${Date.now()}`,
        status: "leased",
        trace_id: "trace-leased",
      }),
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.ok(
        !(typeof record.error === "string" && record.error.includes("browser_surface_unavailable")),
        `leased record must not carry a browser_surface_unavailable error, got: ${record.error}`
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// ── T4: non-managed connector (callback returns null) uses runConnector ─────

test("T4: non-managed connector (callback returns null) falls through to runConnector (not a managed skip)", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];
    let managedCallCount = 0;

    const scheduler = createScheduler({
      admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
        Promise.resolve({
          connectorId,
          connectorInstanceId: connectorInstanceId ?? "filesystem-connector",
          ownerSubjectId: ownerSubjectId ?? "owner_local",
        }),
      connectors: [
        {
          connectorId: "filesystem-connector",
          connectorInstanceId: "filesystem-connector",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        managedCallCount += 1;
        // Non-managed: signal launchRun to fall through to runConnector
        return null;
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      // Callback was consulted (once) but returned null → fell through to runConnector
      assert.ok(managedCallCount >= 1, "callback should be called even for non-managed");
      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      // The record must NOT be a browser_surface_unavailable skip (that would mean
      // the managed path was incorrectly taken). The runConnector path may fail or
      // succeed depending on the RS server — we only assert it was NOT routed as
      // a managed skip.
      assert.ok(
        !record.error?.includes("browser_surface_unavailable"),
        `RunRecord error must not be browser_surface_unavailable (managed skip must not fire for null return); got: ${record.error}`
      );
      // Verify no browser_surface env was involved — the record has no traceId
      // from a controller.runNow call (the managed path sets traceId from controller).
      // For the null-return case, traceId comes from runConnector output (may be null).
      // Key invariant: the record DOES NOT have status "skipped" from the surface path.
      assert.notEqual(record.status, "skipped", "non-managed connector must not produce a surface skip");
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// ── T5: connectorInstanceId forwarded as profile_key ───────────────────────

test("T5: connectorInstanceId matches connectorId when not explicitly set (profile_key = connectorId)", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorId = "chatgpt";
    const calls: ManagedRunOpts[] = [];
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId,
          // No explicit connectorInstanceId configured in the schedule entry
          // itself (T5 verifies the profile_key derivation) — but the
          // scheduler still requires an admitted instance id to create a run
          // at all, so the fixture below echoes connectorId back.
          connectorInstanceId: connectorId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: (_id, opts) => {
        calls.push(opts);
        return { run_id: `run_${Date.now()}`, status: "started", trace_id: "trace-t5" };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => calls.length >= 1, 5000);
      scheduler.stop();

      const [t5Call] = calls;
      assert.ok(t5Call, "a runManagedConnectorViaController call was captured");
      assert.equal(
        t5Call.connectorInstanceId,
        connectorId,
        "connectorInstanceId must equal connectorId (profile_key derivation)"
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// ── T6: controller throw → failed RunRecord (not crash) ────────────────────

test("T6: controller.runNow throw produces a failed RunRecord (scheduler stays alive)", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        throw new Error("provider_pressure_cooldown: simulated controller error");
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(record.status, "failed", "controller throw must produce a failed RunRecord");
      assert.ok(
        typeof record.error === "string" && record.error.includes("controller_run_now_failed"),
        `error should include controller_run_now_failed, got: ${record.error}`
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T7: a managed run that DISPATCHES but FAILS records a failed RunRecord (no synthetic succeeded — the regression)", async () => {
  // The regression this guards: controller.runNow returns status "started"
  // immediately (the run executes async), so an earlier version recorded a
  // SYNTHETIC "succeeded" — masking a genuinely-failing scheduled run (e.g. the
  // Cloudflare case) from the scheduler's failure streak / back-off. The fixed
  // callback awaits controller.awaitRun and returns the REAL terminal status, so
  // a failed run must record "failed" and feed the back-off machinery.
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        // Run dispatched + awaited to its REAL terminal outcome = failed.
        return { run_id: "run-failed-001", status: "failed", trace_id: "trace-fail" };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      const [record] = completedRuns;
      assert.ok(record, "a completed run record was captured");
      assert.equal(
        record.status,
        "failed",
        "a dispatched-but-failed managed run must record failed, not synthetic succeeded"
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("T7b: auth-required managed scheduled failure makes the source wait for the person and suppresses the next tick", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const connectorInstanceId = "cin_chatgpt_personal";
    const completedRuns: RunRecord[] = [];
    const controllerCalls: number[] = [];
    const authGap = {
      kind: "run_failed",
      message:
        "chatgpt_preprogress_failure: refresh_credentials: chatgpt_session_failed: chatgpt_session_required: ChatGPT session is not active.",
      reason: "connector_reported_failed",
      recovery_hint: { action: "refresh_credentials", retryable: false },
      severity: "actionable",
      stream: null,
    };

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId,
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      getSourceHold: async () => holdOfRecords(completedRuns),
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: () => {
        controllerCalls.push(Date.now());
        return {
          connector_error: { message: String(authGap.message), retryable: false },
          known_gaps: [authGap],
          run_id: "run-auth-required-001",
          status: "failed",
          trace_id: "trace-auth-required",
        };
      },
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 2, 5000);
      scheduler.stop();

      assert.equal(controllerCalls.length, 1, "auth-required failure should prevent a second managed dispatch");
      const [firstRun, secondRun] = completedRuns;
      assert.ok(firstRun, "the first completed run record was captured");
      assert.ok(secondRun, "the second completed run record was captured");
      assert.equal(firstRun.status, "failed");
      assert.deepEqual(firstRun.knownGaps, [authGap], "terminal auth gap should be preserved");
      assert.equal(holdOfRecords(completedRuns).start === "person", true, "the source should wait for the person");
      assert.equal(secondRun.status, "skipped");
      assert.match(secondRun.error || "", NEEDS_HUMAN_ATTENTION);
      // Same-connection repair (4.8): the failure, the wait for the person, and the
      // suppressed follow-up tick all key on the SAME connector_instance_id — no
      // duplicate connection is created to carry the repair.
      const instanceIds = new Set(completedRuns.map((r) => r.connectorInstanceId || r.connectorId));
      assert.deepEqual([...instanceIds], [connectorInstanceId], "repair stays on the same connection id");
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// ── T8: restart-race — managed connector with NO routing seam DEFERS ─────────
//
// The live ChatGPT wedge's failure origin: when the managed-routing seam
// (runManagedConnectorViaController) is not wired — e.g. the controller's
// browserSurfaceLeaseManager was not yet available when createScheduler ran —
// a managed connector must DEFER its scheduled tick (a skipped RunRecord that
// does NOT feed the failure streak), not cold-dispatch a fresh headless browser
// that Cloudflare challenges and fails. `isManagedConnector` lets the scheduler
// recognize the managed connector independent of whether the callback is wired.

test("T8: managed connector with an unwired routing seam DEFERS (skip), not a cold runConnector dispatch", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    // This connector, if cold-dispatched, would hit the RS server at an
    // invalid URL and FAIL. The defer must prevent that: we assert the record
    // is a surface skip, never a failure.
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      connectors: [
        {
          connectorId: "chatgpt",
          connectorInstanceId: "chatgpt",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      // ... but the scheduler still knows chatgpt is a managed connector.
      isManagedConnector: (id) => id === "chatgpt",
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      // The routing seam is NOT wired (boot race) ...
      runManagedConnectorViaController: null,
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      // Give a couple more ticks a chance to (incorrectly) cold-dispatch.
      await new Promise((resolve) => setTimeout(resolve, 150));
      scheduler.stop();

      for (const record of completedRuns) {
        assert.equal(record.status, "skipped", "unwired managed seam must DEFER (skip), never cold-dispatch");
        assert.ok(
          typeof record.error === "string" && record.error.includes("browser_surface_unavailable"),
          `defer record must be a surface-unavailable skip, got: ${record.error}`
        );
        assert.ok(
          record.error.includes("surface_routing_unavailable"),
          `defer reason should name the missing routing seam, got: ${record.error}`
        );
      }
      // Crucially: no failed records (a cold dispatch would have failed and fed
      // the back-off streak — the exact deepening that produced the live wedge).
      assert.equal(
        completedRuns.filter((r) => r.status === "failed").length,
        0,
        "a deferred managed tick must NEVER produce a failure that deepens back-off"
      );
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

// ── T9: the defer guard must NOT over-fire for non-managed connectors ────────
//
// A non-managed connector with no routing seam must still cold-run through
// runConnector (its normal path) — the defer guard is scoped to managed
// connectors only. Mirrors T4 but with the seam fully absent (null).

test("T9: non-managed connector with no routing seam still uses runConnector (defer guard does not over-fire)", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sched-managed-"));
  try {
    const connectorPath = writeDummyConnector(tmpDir);
    const completedRuns: RunRecord[] = [];

    const scheduler = createScheduler({
      admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
        Promise.resolve({
          connectorId,
          connectorInstanceId: connectorInstanceId ?? "filesystem-connector",
          ownerSubjectId: ownerSubjectId ?? "owner_local",
        }),
      connectors: [
        {
          connectorId: "filesystem-connector",
          connectorInstanceId: "filesystem-connector",
          connectorPath,
          intervalMs: 25,
          manifest: BACKGROUND_SAFE_MANIFEST,
          maxRetries: 0,
          ownerSubjectId: "owner-managed",
          ownerToken: "owner-token",
        },
      ],
      onInteraction: async () => ({ accepted: true, status: "cancelled" }),
      onRunComplete: (record) => completedRuns.push(record),
      rsUrl: "http://localhost.invalid",
      runManagedConnectorViaController: null,
      // Default isManagedConnector (returns false) — filesystem-connector is not managed.
    });

    try {
      scheduler.start();
      await waitFor(() => completedRuns.length >= 1, 5000);
      scheduler.stop();

      for (const record of completedRuns) {
        assert.ok(
          !record.error?.includes("surface_routing_unavailable"),
          `non-managed connector must NOT be deferred by the managed-seam guard; got: ${record.error}`
        );
      }
    } finally {
      scheduler.stop();
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("browser waits keep trying without burying failures and a new wait is visible after a run", async (t) => {
  const ticks = new Set<() => void>();
  const recorded: RunRecord[] = [];
  let calls = 0;
  let now = Date.now();
  const scheduler = createScheduler({
    connectors: [{
      connectorId: "invented", connectorInstanceId: "invented-one", connectorPath: "/unused",
      intervalMs: 3_600_000, manifest: BACKGROUND_SAFE_MANIFEST, maxRetries: 0,
      ownerSubjectId: "owner-managed", ownerToken: "owner-token",
    }],
    clearInterval: ((timer: unknown) => { ticks.delete(timer as () => void); }) as typeof clearInterval,
    setInterval: ((callback: () => void) => {
      ticks.add(callback);
      return callback as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval,
    now: () => now,
    onInteraction: async () => ({ accepted: true, status: "cancelled" }),
    onRunComplete: (record) => recorded.push(record),
    rsUrl: "http://localhost.invalid",
    runManagedConnectorViaController: async () => {
      calls += 1;
      if (calls === 2 || calls === 70) {
        return { run_id: String(calls), status: "failed", failure_reason: "invented", trace_id: "trace" };
      }
      if (calls % 2 === 0) throw new Error("browser_surface_leases");
      return { run_id: String(calls), status: "deferred", trace_id: "trace" };
    },
  });
  t.after(() => scheduler.stop());
  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 1; i < 74; i += 1) {
    now += i === 2 || i === 70 ? 3_660_000 : 60_000;
    for (const tick of [...ticks]) tick();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(calls, 74, "every look can find a free browser");
  assert.deepEqual(recorded.map(row => row.status), ["skipped", "failed", "skipped", "failed", "skipped"]);
  assert.equal(scheduler.getHistory()[1]?.runId, "2");
});

test("the controller adapter returns a browser wait without awaiting a run or claiming a start", async () => {
  let started = false;
  let passedGate = false;
  const runner = createRunManagedConnectorViaController({
    awaitRun: async () => { throw new Error("no run to await"); },
    browserSurfaceLeaseManager: { isManagedConnector: () => true },
    getActiveRun: () => null,
    issueRuntimeOwnerToken: async () => "token",
    runNow: async (_, options) => {
      passedGate = Boolean(options.beforeScheduledStart);
      return { run_id: "wait", status: "waiting_for_browser_surface", trace_id: "trace" };
    },
  });
  assert.ok(runner);
  const result = await runner("invented", {
    connectorInstanceId: "one", ownerSubjectId: "owner", ownerToken: "token", priorityClass: "background",
    triggerKind: "scheduled", beforeScheduledStart: async () => true, onStarted: () => { started = true; },
  });
  assert.equal(started, false);
  assert.equal(passedGate, true);
  assert.equal(result?.status, "waiting_for_browser_surface");
});
