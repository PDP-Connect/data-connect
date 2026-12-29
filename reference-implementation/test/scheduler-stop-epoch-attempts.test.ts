// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Automatic-dispatch validity across the attempt boundary.
//
// `scheduler-stop-epoch.test.ts` covers the gaps before the first attempt. These
// tests cover what the review of that fix found still open: the direct route's
// durable active-run admission, retries on both routes (stop, stop-then-start,
// and a disabled schedule without any stop), side effects of an abandoned
// credential lookup, the managed-to-direct fallback, and the escalation push.
//
// One rule drives all of them: an automatic dispatch is valid only while the
// scheduler is running AND its schedule is still enabled in the store under the
// generation the dispatch was admitted with, re-checked immediately before every
// attempt starts.
//
// Every test awaits a deferred that the code under test must resolve, so each
// carries HANG_GUARD: a regression fails the test instead of hanging the file.
// Cleanup is registered with `t.after` (scheduler first, then the database): a
// timed-out test body never resumes, so a `finally` would not run.

import assert from "node:assert/strict";
import test, { mock, type TestContext } from "node:test";

import { BLOCKED_PROMOTION_THRESHOLD } from "../runtime/connection-health-policy.ts";
import type {
  HumanRequiredStateEscalationHandler,
  RunManagedConnectorViaController,
  RunRecord,
} from "../runtime/scheduler-domain-types.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createEscalationDelivery, createRunManagedConnectorViaController } from "../server/scheduler-manager-factory.ts";
import {
  BACKGROUND_SAFE_MANIFEST,
  buildStore,
  deferred,
  directScheduler,
  drain,
  eventOrQuiet,
  HANG_GUARD,
  OWNER,
  type ScheduleRow,
  storedFailures,
  writeConnector,
} from "./helpers/scheduler-stop-harness.ts";

// ── (a) direct route: durable active-run admission ─────────────────────────

for (const variant of ["stop", "disable"] as const) {
  test(`direct route: ${variant} while durable active-run admission is pending starts no connector`, HANG_GUARD, async (t) => {
    initDb(":memory:");
    const connector = writeConnector(t, "succeed");
    const upsertEntered = deferred<void>();
    const upsertGate = deferred<void>();
    const leaseCleared = deferred<void>();
    let row: ScheduleRow = { enabled: true };
    const { completed, scheduler } = directScheduler(
      connector.connectorPath,
      buildStore(() => row, {
        deleteActiveRun: () => leaseCleared.resolve(),
        upsertActiveRun: async () => {
          upsertEntered.resolve();
          await upsertGate.promise;
          return true;
        },
      })
    );
    t.after(() => scheduler.stop());
    t.after(() => closeDb());

    scheduler.start();
    await upsertEntered.promise;

    if (variant === "stop") {
      scheduler.stop();
    } else {
      row = { enabled: false };
    }
    upsertGate.resolve();
    // The lease is released on every exit path; with the bug this fires only
    // after the connector has run to completion.
    await leaseCleared.promise;
    await drain();

    assert.equal(connector.starts(), 0, "the connector must not start for an invalidated dispatch");
    assert.deepEqual(completed, [], "a dropped dispatch records no run, failure or skip");
  });
}

// ── (b) retries, on both routes ────────────────────────────────────────────

type Route = "direct" | "managed";

// Runs attempt 1 (retryable failure) until the retry back-off sleep is entered, with
// `setTimeout` mocked so the 1 s back-off is advanced by the test rather than waited
// for. The direct route runs a crashing connector; the managed route a controller
// callback that fails.
async function runToRetrySleep(t: TestContext, route: Route, row: () => ScheduleRow) {
  initDb(":memory:");
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const firstAttempt = deferred<void>();
  const secondAttempt = deferred<void>();
  const settled = deferred<void>();
  let attempts = 0;
  const attemptStarted = () => {
    attempts += 1;
    (attempts === 1 ? firstAttempt : secondAttempt).resolve();
  };
  let scheduler: ReturnType<typeof directScheduler>["scheduler"];
  if (route === "direct") {
    const connector = writeConnector(t, "crash");
    const harness = directScheduler(connector.connectorPath, buildStore(row, { deleteActiveRun: attemptStarted }));
    const originalComplete = harness.completed.push.bind(harness.completed);
    harness.completed.push = (...records: RunRecord[]) => {
      settled.resolve();
      return originalComplete(...records);
    };
    ({ scheduler } = harness);
  } else {
    const via: RunManagedConnectorViaController = async () => {
      attemptStarted();
      return { failure_reason: "boom", run_id: `run_${attempts}`, status: "failed", trace_id: "trace" };
    };
    ({ scheduler } = directScheduler("/nonexistent/connector.mjs", buildStore(row), {
      isManagedConnector: () => true,
      onRunComplete: () => settled.resolve(),
      runManagedConnectorViaController: via,
    }));
  }
  t.after(() => scheduler.stop());
  t.after(() => closeDb());
  scheduler.start();
  await firstAttempt.promise;
  await drain();
  assert.equal(attempts, 1, "attempt 1 ran and the dispatch is now in its retry back-off");
  // Either the dispatch was dropped and recorded (`settled`) or, if it wrongly
  // retried, attempt 2 ran; the test then fails on the attempt count instead of
  // hanging in the next, still-mocked, back-off.
  return {
    attempts: () => attempts,
    outcome: Promise.race([settled.promise, secondAttempt.promise]),
    scheduler,
    secondAttempt: secondAttempt.promise,
  };
}

for (const route of ["direct", "managed"] as const) {
  test(`${route} route: stop() then start() during the retry back-off does not resurrect the old attempt`, HANG_GUARD, async (t) => {
    const { attempts, outcome, scheduler } = await runToRetrySleep(t, route, () => ({ enabled: true }));

    scheduler.stop();
    scheduler.start();
    mock.timers.tick(1000);
    await outcome;

    assert.equal(attempts(), 1, "the old dispatch must not start attempt 2 after a stop/start");
  });

  test(`${route} route: a schedule disabled during the retry back-off is not retried, even without a stop`, HANG_GUARD, async (t) => {
    let row: ScheduleRow = { enabled: true };
    const { attempts, outcome } = await runToRetrySleep(t, route, () => row);

    row = { enabled: false };
    mock.timers.tick(1000);
    await outcome;

    assert.equal(attempts(), 1, "a disabled schedule must not be retried");
  });

  test(`${route} route: a live, still-enabled schedule still retries`, HANG_GUARD, async (t) => {
    const { attempts, secondAttempt } = await runToRetrySleep(t, route, () => ({ enabled: true }));

    mock.timers.tick(1000);
    await secondAttempt;

    assert.equal(attempts(), 2, "an enabled schedule on a live scheduler keeps retrying");
  });
}

// ── (c) abandoned credential lookup: no side effects ───────────────────────

test("an abandoned credential lookup that rejects after stop() stamps no last-run time and records nothing", HANG_GUARD, async (t) => {
  const lookupEntered = deferred<void>();
  const lookupGate = deferred<void>();
  const stamps: number[] = [];
  const { completed, scheduler } = directScheduler(
    "/nonexistent/connector.mjs",
    buildStore(() => ({ enabled: true }), { upsertLastRunTime: () => stamps.push(1) }),
    {
      resolveStaticSecretRunEnv: async () => {
        lookupEntered.resolve();
        await lookupGate.promise;
        throw Object.assign(new Error("credential revoked"), { code: "credential_revoked" });
      },
    }
  );
  t.after(() => scheduler.stop());

  scheduler.start();
  await lookupEntered.promise;
  scheduler.stop();
  lookupGate.resolve();
  await drain();

  assert.deepEqual(stamps, [], "an abandoned dispatch must not advance the cadence");
  assert.deepEqual(completed, []);
});

// ── (d) managed-to-direct fallback after a stop ────────────────────────────

test("a managed callback that resolves null after stop() drops the dispatch instead of recording a failed run", HANG_GUARD, async (t) => {
  const viaEntered = deferred<void>();
  const viaGate = deferred<null>();
  const stamps: number[] = [];
  const { completed, scheduler } = directScheduler(
    "/nonexistent/connector.mjs",
    buildStore(() => ({ enabled: true }), { upsertLastRunTime: () => stamps.push(1) }),
    {
      isManagedConnector: () => true,
      runManagedConnectorViaController: async () => {
        viaEntered.resolve();
        return await viaGate.promise;
      },
    }
  );
  t.after(() => scheduler.stop());

  scheduler.start();
  await viaEntered.promise;
  scheduler.stop();
  viaGate.resolve(null);
  await drain();

  assert.deepEqual(completed, [], "no attempt ran, so no run record may be finalized");
  assert.deepEqual(stamps, [], "no attempt ran, so the cadence must not advance");
});

// ── store read failure at final admission ──────────────────────────────────

test("a failed schedule read at final admission drops the dispatch", HANG_GUARD, async (t) => {
  const reads = deferred<void>();
  const calls: string[] = [];
  const { completed, scheduler } = directScheduler(
    "/nonexistent/connector.mjs",
    buildStore(undefined, {
      getSchedule: () => {
        reads.resolve();
        throw new Error("store unavailable");
      },
    }),
    {
      isManagedConnector: () => true,
      runManagedConnectorViaController: (id) => {
        calls.push(id);
        return { run_id: "run_x", status: "succeeded", trace_id: "trace" };
      },
    }
  );
  t.after(() => scheduler.stop());

  scheduler.start();
  await reads.promise;
  await drain();

  assert.deepEqual(calls, [], "an unreadable schedule is fail-closed");
  assert.deepEqual(completed, []);
});

// ── (e) escalation push ────────────────────────────────────────────────────

for (const variant of ["stop", "disable"] as const) {
  test(`an escalation raised by an automatic dispatch is not deliverable after ${variant === "stop" ? "stop()" : "a disable"}`, HANG_GUARD, async (t) => {
    const raised = deferred<Parameters<HumanRequiredStateEscalationHandler>[0]>();
    let row: ScheduleRow = { enabled: true };
    const { scheduler } = directScheduler(
      "/nonexistent/connector.mjs",
      buildStore(() => row, { listRunHistory: () => storedFailures(BLOCKED_PROMOTION_THRESHOLD) }),
      {
        onHumanRequiredStateEscalation: (info) => raised.resolve(info),
      }
    );
    t.after(() => scheduler.stop());

    scheduler.start();
    const info = await raised.promise;
    assert.ok(info.shouldDeliver, "an automatic escalation carries a delivery guard");
    assert.equal(await info.shouldDeliver(), true, "deliverable while the dispatch is valid");

    if (variant === "stop") {
      scheduler.stop();
    } else {
      row = { enabled: false };
    }
    assert.equal(await info.shouldDeliver(), false, "not deliverable once the dispatch is invalid");
  });
}

test("a stopped dispatch raises no escalation after a restart, and the new dispatch raises its own once", HANG_GUARD, async (t) => {
  const probeEntered = deferred<void>();
  const probeGate = deferred<void>();
  let probes = 0;
  const raised = new Array<Parameters<HumanRequiredStateEscalationHandler>[0]>();
  const { scheduler } = directScheduler(
    "/nonexistent/connector.mjs",
    buildStore(() => ({ enabled: true }), { listRunHistory: () => storedFailures(BLOCKED_PROMOTION_THRESHOLD) }),
    {
      getSourcePressureGaps: async () => {
        probes += 1;
        if (probes === 1) {
          probeEntered.resolve();
          await probeGate.promise;
        }
        return [];
      },
      onHumanRequiredStateEscalation: (info) => {
        raised.push(info);
      },
    }
  );
  t.after(() => scheduler.stop());

  scheduler.start();
  await probeEntered.promise;
  scheduler.stop();
  await drain();
  assert.equal(raised.length, 0, "a stopped scheduler must not raise an escalation");

  scheduler.start();
  await drain();
  probeGate.resolve();
  await drain();

  assert.equal(raised.length, 1, "only the dispatch of the running scheduler raises it");
  assert.equal(await raised[0]?.shouldDeliver?.(), true);
});

// ── (g) credential failure: decide before any side effect ──────────────────

test("a credential failure never stamps the cadence without its record", HANG_GUARD, async (t) => {
  const stamps: number[] = [];
  let failed = false;
  let readsAfterFailure = 0;
  const { completed, scheduler } = directScheduler(
    "/nonexistent/connector.mjs",
    buildStore(undefined, {
      getSchedule: () => {
        if (failed) {
          readsAfterFailure += 1;
          if (readsAfterFailure > 1) {
            throw new Error("store unavailable");
          }
        }
        return { enabled: true };
      },
      upsertLastRunTime: () => stamps.push(1),
    }),
    {
      resolveStaticSecretRunEnv: () => {
        failed = true;
        return Promise.reject(Object.assign(new Error("credential revoked"), { code: "credential_revoked" }));
      },
    }
  );
  t.after(() => scheduler.stop());

  scheduler.start();
  await drain();

  assert.ok(readsAfterFailure >= 1, "the failure path consulted the schedule");
  // The failure's effects and its record are applied together or not at all.
  assert.equal(stamps.length, completed.length, "a cadence stamp needs the matching failure record");
});

// ── (h) outer emissions follow the durable schedule ────────────────────────

const WEDGE_CEILING_MS = 30;

for (const enabledAtDeadline of [true, false]) {
  test(`a wedged preflight ${enabledAtDeadline ? "records" : "does not record"} the wedge when the schedule is ${enabledAtDeadline ? "enabled" : "disabled"} at the deadline`, HANG_GUARD, async (t) => {
    // The liveness ceiling is the only timer the test waits on, so it is
    // advanced by hand instead of slept through.
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
    const readinessEntered = deferred<void>();
    const readAfterDeadline = deferred<void>();
    const row = { enabled: true };
    let deadlineElapsed = false;
    const { completed, scheduler } = directScheduler(
      "/nonexistent/connector.mjs",
      buildStore(undefined, {
        getSchedule: () => {
          if (deadlineElapsed) {
            readAfterDeadline.resolve();
          }
          return row;
        },
      }),
      {
        dispatchLivenessCeilingMs: WEDGE_CEILING_MS,
        readinessChecker: async () => {
          readinessEntered.resolve();
          await new Promise<never>(() => undefined);
          return { ready: true };
        },
      }
    );
    t.after(() => scheduler.stop());

    scheduler.start();
    await readinessEntered.promise;
    row.enabled = enabledAtDeadline;
    deadlineElapsed = true;
    mock.timers.tick(WEDGE_CEILING_MS);
    // The wedge path revalidates the dispatch with one schedule read; its record
    // (or its absence) settles in the turns that follow.
    await readAfterDeadline.promise;
    await drain();

    assert.equal(
      completed.filter((record) => record.failureReason === "scheduler_dispatch_wedged").length,
      enabledAtDeadline ? 1 : 0
    );
  });
}

// ── (i) escalation push through the real factory consumer ──────────────────

for (const variant of ["stop", "disable", "none"] as const) {
  test(`factory escalation consumer: ${variant} while the verdict projection is pending ${variant === "none" ? "delivers the push" : "sends no push"}`, HANG_GUARD, async (t) => {
    const projectionEntered = deferred<void>();
    const projectionGate = deferred<void>();
    const handled = deferred<Promise<void>>();
    let listed = 0;
    let row: ScheduleRow = { enabled: true };
    const deliver = createEscalationDelivery({
      controller: {} as Parameters<typeof createEscalationDelivery>[0]["controller"],
      logger: { warn: () => undefined },
      ownerSubjectId: OWNER,
      project: async () => {
        projectionEntered.resolve();
        await projectionGate.promise;
        return {
          connectionUrl: "/sources/x",
          connectorDisplayName: "X",
          renderedVerdict: {
            channel: "attention",
            required_actions: [{ audience: "owner", satisfied_when: { kind: "owner_action" } }],
          },
        };
      },
      webPushConfig: {
        enabled: true,
        privateKey: "k",
        publicKey: "p",
        subject: "mailto:test@example.invalid",
        unavailableReason: null,
      },
      webPushSubscriptionStore: {
        listActiveRaw: () => {
          listed += 1;
          return [];
        },
      } as unknown as Parameters<typeof createEscalationDelivery>[0]["webPushSubscriptionStore"],
    });
    const { scheduler } = directScheduler(
      "/nonexistent/connector.mjs",
      buildStore(() => row, { listRunHistory: () => storedFailures(BLOCKED_PROMOTION_THRESHOLD) }),
      {
        onHumanRequiredStateEscalation: (info) => {
          handled.resolve(Promise.resolve(deliver(info)).then(() => undefined));
        },
      }
    );
    t.after(() => scheduler.stop());

    scheduler.start();
    await projectionEntered.promise;
    if (variant === "stop") {
      scheduler.stop();
    } else if (variant === "disable") {
      row = { enabled: false };
    }
    projectionGate.resolve();
    const settled = await handled.promise;
    await settled;

    assert.equal(listed, variant === "none" ? 1 : 0);
  });
}

// ── (j) managed route: no-start outcomes follow the durable dispatch ───────

// The controller call is pending while the surface is acquired and admitted.
// If it then ends WITHOUT having started a run, what it reports is a no-start
// outcome of the dispatch (a skip, or a failure plus the cadence stamp), not the
// outcome of an attempt. Recording it is a side effect, so it needs the dispatch
// to still be valid. A run the controller did start is an attempt and always
// finalizes (see the control below).

interface NoStartOutcome {
  readonly name: string;
  /** The record a dispatch that is still valid writes for it; null when it writes none. */
  readonly recorded: RegExp | null;
  /** Settles the pending controller call. */
  readonly settle: () => { run_id: string; status: string; trace_id: string };
  /** Whether recording it also advances the cadence. */
  readonly stamps: boolean;
}

const NO_START_OUTCOMES: readonly NoStartOutcome[] = [
  {
    name: "a surface-unavailable status",
    recorded: /^browser_surface_unavailable: waiting_for_browser_surface$/,
    settle: () => ({ run_id: "run_none", status: "waiting_for_browser_surface", trace_id: "trace" }),
    stamps: false,
  },
  {
    name: "a surface start failure",
    recorded: /^browser_surface_failed: surface_failed$/,
    settle: () => ({ run_id: "run_none", status: "surface_failed", trace_id: "trace" }),
    stamps: true,
  },
  {
    name: "a run_already_active rejection",
    // Another run of the source is not a skipped sync.
    recorded: null,
    settle: () => {
      throw Object.assign(new Error("Connector already has an active run"), { code: "run_already_active" });
    },
    stamps: false,
  },
  {
    name: "a rejection before the run started",
    recorded: /^controller_run_now_failed: surface acquisition failed$/,
    settle: () => {
      throw new Error("surface acquisition failed");
    },
    stamps: true,
  },
];

for (const outcome of NO_START_OUTCOMES) {
  for (const how of ["stop", "disable", "none"] as const) {
    const title =
      how === "none"
        ? `managed route: ${outcome.name} ${outcome.recorded ? "is recorded" : "records nothing"} while the dispatch is valid`
        : `managed route: ${outcome.name} after ${how === "stop" ? "stop()" : "a disable"} records nothing and does not advance the cadence`;
    test(title, HANG_GUARD, async (t) => {
      const viaEntered = deferred<void>();
      const viaGate = deferred<void>();
      const recorded = deferred<void>();
      const stamps: number[] = [];
      let row: ScheduleRow = { enabled: true };
      const { completed, scheduler } = directScheduler(
        "/nonexistent/connector.mjs",
        buildStore(() => row, { upsertLastRunTime: () => stamps.push(1) }),
        {
          isManagedConnector: () => true,
          onRunComplete: () => recorded.resolve(),
          runManagedConnectorViaController: async () => {
            viaEntered.resolve();
            await viaGate.promise;
            return outcome.settle();
          },
        },
        { maxRetries: 0 }
      );
      t.after(() => scheduler.stop());

      scheduler.start();
      await viaEntered.promise;
      if (how === "stop") {
        scheduler.stop();
      } else if (how === "disable") {
        row = { enabled: false };
      }
      viaGate.resolve();
      await eventOrQuiet(recorded.promise);

      if (how === "none" && outcome.recorded) {
        assert.equal(completed.length, 1, "a valid dispatch records its no-start outcome");
        assert.match(completed[0]?.error ?? "", outcome.recorded);
        assert.equal(stamps.length, outcome.stamps ? 1 : 0);
      } else {
        assert.deepEqual(
          { records: completed.map((record) => record.error), stamps: stamps.length },
          { records: [], stamps: 0 },
          "no run started, so the dispatch records nothing and does not advance the cadence"
        );
      }
    });
  }
}

for (const how of ["stop", "disable"] as const) {
  test(`managed route: a run the controller started finalizes after ${how === "stop" ? "stop()" : "a disable"}`, HANG_GUARD, async (t) => {
    const viaEntered = deferred<void>();
    const viaGate = deferred<void>();
    const recorded = deferred<void>();
    const stamps: number[] = [];
    let row: ScheduleRow = { enabled: true };
    const { completed, scheduler } = directScheduler(
      "/nonexistent/connector.mjs",
      buildStore(() => row, { upsertLastRunTime: () => stamps.push(1) }),
      {
        isManagedConnector: () => true,
        onRunComplete: () => recorded.resolve(),
        runManagedConnectorViaController: async () => {
          viaEntered.resolve();
          await viaGate.promise;
          return { failure_reason: "boom", run_id: "run_started", status: "failed", trace_id: "trace" };
        },
      },
      { maxRetries: 0 }
    );
    t.after(() => scheduler.stop());

    scheduler.start();
    await viaEntered.promise;
    if (how === "stop") {
      scheduler.stop();
    } else {
      row = { enabled: false };
    }
    viaGate.resolve();
    await eventOrQuiet(recorded.promise);

    assert.deepEqual(
      completed.map((record) => [record.status, record.runId]),
      [["failed", "run_started"]],
      "an attempt that started is finalized even though the dispatch has since been invalidated"
    );
    assert.equal(stamps.length, 1, "a started attempt advances the cadence");
  });
}

// The shipped adapters, not a bare callback: `controller.runNow` is what is
// pending while the surface is acquired.

type AdapterController = Parameters<typeof createRunManagedConnectorViaController>[0];

function adapterController(hooks: {
  awaitRun?: () => Promise<string>;
  runNow: () => Promise<{ run_id: string; status: string; trace_id: string }>;
}): AdapterController {
  return {
    awaitRun: hooks.awaitRun ?? (() => Promise.resolve("succeeded")),
    browserSurfaceLeaseManager: { isManagedConnector: () => true },
    runNow: hooks.runNow,
  } as unknown as AdapterController;
}

for (const how of ["stop", "disable"] as const) {
  for (const ending of ["surface_failed", "rejection"] as const) {
    test(`factory managed adapter: controller.runNow ending in ${ending === "rejection" ? "a rejection" : "surface_failed"} after ${how === "stop" ? "stop()" : "a disable"} records nothing`, HANG_GUARD, async (t) => {
      const runNowEntered = deferred<void>();
      const runNowGate = deferred<void>();
      const recorded = deferred<void>();
      const stamps: number[] = [];
      let row: ScheduleRow = { enabled: true };
      const runner = createRunManagedConnectorViaController(
        adapterController({
          runNow: async () => {
            runNowEntered.resolve();
            await runNowGate.promise;
            if (ending === "rejection") {
              throw new Error("surface acquisition failed");
            }
            return { run_id: "run_surface", status: "surface_failed", trace_id: "trace" };
          },
        })
      );
      const { completed, scheduler } = directScheduler(
        "/nonexistent/connector.mjs",
        buildStore(() => row, { upsertLastRunTime: () => stamps.push(1) }),
        {
          isManagedConnector: () => true,
          onRunComplete: () => recorded.resolve(),
          runManagedConnectorViaController: runner ?? null,
        },
        { maxRetries: 0 }
      );
      t.after(() => scheduler.stop());

      scheduler.start();
      await runNowEntered.promise;
      if (how === "stop") {
        scheduler.stop();
      } else {
        row = { enabled: false };
      }
      runNowGate.resolve();
      await eventOrQuiet(recorded.promise);

      assert.deepEqual(
        { records: completed.map((record) => record.error), stamps: stamps.length },
        { records: [], stamps: 0 },
        "no run started, so an invalidated dispatch records nothing and does not advance the cadence"
      );
    });
  }

  test(`factory managed adapter: a run that started still finalizes when awaiting it rejects after ${how === "stop" ? "stop()" : "a disable"}`, HANG_GUARD, async (t) => {
    const awaitEntered = deferred<void>();
    const awaitGate = deferred<void>();
    const recorded = deferred<void>();
    const stamps: number[] = [];
    let row: ScheduleRow = { enabled: true };
    const runner = createRunManagedConnectorViaController(
      adapterController({
        awaitRun: async () => {
          awaitEntered.resolve();
          await awaitGate.promise;
          throw new Error("terminal read failed");
        },
        runNow: () => Promise.resolve({ run_id: "run_started", status: "started", trace_id: "trace" }),
      })
    );
    const { completed, scheduler } = directScheduler(
      "/nonexistent/connector.mjs",
      buildStore(() => row, { upsertLastRunTime: () => stamps.push(1) }),
      {
        isManagedConnector: () => true,
        onRunComplete: () => recorded.resolve(),
        runManagedConnectorViaController: runner ?? null,
      },
      { maxRetries: 0 }
    );
    t.after(() => scheduler.stop());

    scheduler.start();
    await awaitEntered.promise;
    if (how === "stop") {
      scheduler.stop();
    } else {
      row = { enabled: false };
    }
    awaitGate.resolve();
    await eventOrQuiet(recorded.promise);

    assert.deepEqual(
      completed.map((record) => record.error),
      ["controller_run_now_failed: terminal read failed"],
      "the run was started, so its failure is recorded even though the dispatch was invalidated"
    );
    assert.equal(stamps.length, 1);
  });
}

test("a failed policy read at launch releases the source for the next tick", HANG_GUARD, async (t) => {
  initDb(":memory:");
  const connector = writeConnector(t, "succeed");
  let tick!: () => void;
  let settled = deferred<void>();
  let reads = 0;
  const { completed, scheduler } = directScheduler(connector.connectorPath, buildStore(() => ({ enabled: true })), {
    setInterval: ((callback: () => void) => { tick = callback; return callback; }) as unknown as typeof setInterval,
    clearInterval: () => undefined,
    onRunSettledForTest: () => settled.resolve(),
    readRegisteredManifest: async () => {
      reads += 1;
      if (reads === 1) return null;
      if (reads === 3) throw new Error("registry unavailable after preparation");
      return BACKGROUND_SAFE_MANIFEST;
    },
  });
  t.after(() => scheduler.stop());
  t.after(() => closeDb());
  scheduler.start();
  await settled.promise;
  assert.equal(connector.starts(), 0);
  settled = deferred<void>();
  tick();
  await settled.promise;
  assert.equal(reads, 3);
  assert.equal(connector.starts(), 0);
  assert.equal(completed.length, 0, "no attempt or skip is due for a missing policy");
  settled = deferred<void>();
  tick();
  await settled.promise;
  assert.equal(connector.starts(), 1);
});
