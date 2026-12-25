// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A scheduled run of a connector that needs no managed browser surface does not
 * go through `controller.runNow`: the scheduler calls the runtime directly. It
 * has to meet the same rule as a manual run: the code that starts is the
 * version installed when it starts, and an update that lands first refuses the
 * launch.
 *
 * These tests drive `createRunExecutor(...).launchRun` (the seam the scheduler
 * calls) against the real runtime, a real controller for admission and the
 * lifecycle lock, and real connector child processes.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import { projectRunAutomationPolicy } from "../runtime/run-automation-policy.ts";
import {
  createRunExecutor,
  type RunExecutorDeps,
  type RunExecutorRuntimeState,
} from "../runtime/scheduler/run-executor.ts";
import type { ConnectorSchedule, RunRecord } from "../runtime/scheduler-domain-types.ts";
import { withConnectorLifecycleLock } from "../server/connector-lifecycle-lock.ts";
import { closeDb, initDb } from "../server/db.ts";

const CONNECTOR_ID = "scheduler-direct-launch-authority";
const CONNECTOR_INSTANCE_ID = "cin_scheduler_direct_launch_authority";
const MANIFEST = { streams: [{ name: "items" }] };
const CHANGED_BEFORE_LAUNCH = /changed before launch/;
const LAUNCH_AUTHORITY_REQUIRED = /withLaunchAuthority is required/;
const SCHEDULED_POLICY = projectRunAutomationPolicy({ refreshPolicy: null, triggerKind: "scheduled" });

/** A connector version: on START it writes the mode it was started in to `marker`, then finishes. */
function writeVersion(tmpDir: string, name: string): { marker: string; path: string } {
  const marker = join(tmpDir, `${name}.started`);
  const path = join(tmpDir, `${name}.mjs`);
  writeFileSync(
    path,
    `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "START") return;
  writeFileSync(${JSON.stringify(marker)}, message.collection_mode);
  process.stdout.write(JSON.stringify({ records_emitted: 0, status: "succeeded", type: "DONE" }) + "\\n");
  process.exit(0);
});
`,
    "utf8"
  );
  return { marker, path };
}

function withTmpDir(fn: (tmpDir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-scheduler-launch-authority-"));
    closeDb();
    initDb(join(tmpDir, "test.db"));
    __resetControllerInteractionStateForTests();
    try {
      await fn(tmpDir);
    } finally {
      __resetControllerInteractionStateForTests();
      closeDb();
      rmSync(tmpDir, { force: true, recursive: true });
    }
  };
}

interface Harness {
  completions: RunRecord[];
  installed: { path: string };
  launchRun: ReturnType<typeof createRunExecutor>["launchRun"];
}

/**
 * An executor wired the way `createReferenceSchedulerManager` wires it: the
 * controller admits each direct launch. `installed.path` is what the install
 * store would report; `admitRunConnection` runs once for the executor and once
 * for the runtime, which is the gap between admission and spawn.
 */
function makeHarness(
  installedPath: string,
  options: { savedState?: unknown; withAdmission?: boolean; duringRuntimeAdmission?: () => Promise<void> } = {}
): Harness {
  const { savedState = null, withAdmission = true, duringRuntimeAdmission } = options;
  const installed = { path: installedPath };
  const controller = createController({
    connectorPathResolver: () => installed.path,
    logger: { error: () => undefined, warn: () => undefined },
  });
  const completions: RunRecord[] = [];
  let admissions = 0;
  const runtime: RunExecutorRuntimeState = {
    announcedBackoffClass: new Map(),
    announcedBlockedClass: new Map(),
    history: [],
    running: true,
  };
  const deps: RunExecutorDeps = {
    ...(withAdmission
      ? {
          admitLaunch: ({ connectorId, connectorInstanceId = connectorId }) =>
            controller.admitLaunch(connectorId, { connectorInstanceId, manifest: MANIFEST }),
        }
      : {}),
    admitRunConnection: async ({ connectorId, connectorInstanceId, ownerSubjectId }) => {
      admissions += 1;
      if (admissions === 2) {
        await duringRuntimeAdmission?.();
      }
      return {
        connectorId,
        connectorInstanceId: connectorInstanceId ?? CONNECTOR_INSTANCE_ID,
        ownerSubjectId: ownerSubjectId ?? "owner_local",
      };
    },
    getState: async () => savedState as Awaited<ReturnType<RunExecutorDeps["getState"]>>,
    isManagedConnector: () => false,
    markNeedsHuman: () => undefined,
    maxRunWallClockMs: 0,
    onInteraction: async () => ({ status: "cancelled" }),
    onRunComplete: (record) => {
      completions.push(record);
    },
    persistLastRunTime: () => undefined,
    recordAndNotify: (record) => {
      runtime.history.push(record);
      completions.push(record);
      return record;
    },
    referenceBaseUrl: null,
    registerRunCancellation: null,
    resolveStaticSecretRunEnv: null,
    rsUrl: "http://localhost.invalid",
    runManagedConnectorViaController: null,
    runtime,
    schedulerStore: null,
    setState: async () => undefined,
  };
  return { completions, installed, launchRun: createRunExecutor(deps).launchRun };
}

/** The schedule as built earlier: it captured `connectorPath`. */
function schedule(connectorPath: string): ConnectorSchedule {
  return {
    connectorId: CONNECTOR_ID,
    connectorInstanceId: CONNECTOR_INSTANCE_ID,
    connectorPath,
    intervalMs: 60_000,
    manifest: MANIFEST,
    maxRetries: 0,
    ownerSubjectId: "owner_local",
    ownerToken: "owner-token",
  };
}

test(
  "a scheduled direct launch starts the version installed now, not the path captured when the schedule was built",
  withTmpDir(async (tmpDir) => {
    const v1 = writeVersion(tmpDir, "v1");
    const v2 = writeVersion(tmpDir, "v2");
    const harness = makeHarness(v2.path);

    const record = await harness.launchRun(schedule(v1.path), false, SCHEDULED_POLICY);

    assert.equal(record.status, "succeeded");
    assert.equal(existsSync(v2.marker), true, "the installed version ran");
    assert.equal(existsSync(v1.marker), false, "the version captured at schedule build did not");
  })
);

test(
  "an update that lands between admission and spawn refuses the scheduled launch and starts no child",
  withTmpDir(async (tmpDir) => {
    const v1 = writeVersion(tmpDir, "v1");
    const v2 = writeVersion(tmpDir, "v2");
    const harness: Harness = makeHarness(v1.path, {
      duringRuntimeAdmission: () =>
        // The update publishes v2 under the lifecycle lock while the runtime is still admitting.
        withConnectorLifecycleLock("unused", CONNECTOR_ID, () => {
          harness.installed.path = v2.path;
          return Promise.resolve();
        }),
    });

    const record = await harness.launchRun(schedule(v1.path), false, SCHEDULED_POLICY);

    assert.equal(record.status, "failed");
    assert.match(record.error ?? "", CHANGED_BEFORE_LAUNCH);
    assert.equal(existsSync(v1.marker), false, "the replaced version did not start");
    assert.equal(existsSync(v2.marker), false, "the refused run did not start the new one either");
  })
);

test(
  "a scheduler built without a launch admission cannot start a connector",
  withTmpDir(async (tmpDir) => {
    const v1 = writeVersion(tmpDir, "v1");
    const harness = makeHarness(v1.path, { withAdmission: false });

    const record = await harness.launchRun(schedule(v1.path), false, SCHEDULED_POLICY);

    assert.equal(record.status, "failed");
    assert.match(record.error ?? "", LAUNCH_AUTHORITY_REQUIRED);
    assert.equal(existsSync(v1.marker), false, "no child started without a launch authority");
  })
);

for (const { mode, name, savedState } of [
  { mode: "full_refresh", name: "with nothing saved", savedState: null },
  // The store answers {}, not null, for a source that has never saved a position.
  { mode: "full_refresh", name: "with an empty saved position", savedState: {} },
  { mode: "incremental", name: "with a saved position", savedState: { items: { cursor: "1" } } },
]) {
  test(
    `a scheduled run ${name} starts as ${mode}`,
    withTmpDir(async (tmpDir) => {
      const version = writeVersion(tmpDir, "v1");
      const harness = makeHarness(version.path, { savedState });

      const record = await harness.launchRun(schedule(version.path), false, SCHEDULED_POLICY);

      assert.equal(record.status, "succeeded");
      assert.equal(readFileSync(version.marker, "utf8"), mode);
    })
  );
}
