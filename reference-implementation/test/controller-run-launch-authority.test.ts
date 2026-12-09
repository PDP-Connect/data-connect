// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A run is admitted against one installed version, then the runtime does
 * asynchronous setup before it starts the connector's code. An update that
 * lands in that window must not let the old code start. The check and the
 * spawn happen under the connector lifecycle lock that install and update
 * take, so an update lands either before the check (the run is refused) or
 * after the spawn.
 *
 * The controller tests drive it with a stand-in for the runtime that waits,
 * then asks to launch the way the runtime does. The runtime tests use the real
 * runtime and a real child process.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import { type RuntimeRunConnectorOptions, runConnector } from "../runtime/index.ts";
import { getRunTerminalEvent } from "../lib/spine.ts";
import { withConnectorLifecycleLock } from "../server/connector-lifecycle-lock.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { type ConnectorRunSummary, projectConnectorSummaryConnectionHealth } from "../server/ref-control.ts";

const CHANGED_BEFORE_LAUNCH = /changed before launch/;
const LAUNCH_AUTHORITY_REQUIRED = /withLaunchAuthority is required/;
const CONNECTOR_ID = "launch-authority-fixture";
const MANIFEST = {
  connector_id: CONNECTOR_ID,
  name: "Launch Authority Fixture",
  streams: [
    {
      name: "items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
  version: "1.0.0",
};

async function freshDb(t: TestContext): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-launch-authority-"));
  closeDb();
  initDb(join(directory, "pdpp.sqlite"));
  await createPeopleStore().adoptInstallOwner("owner_local");
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  });
}

/** The installed version a run would start, and the update that replaces it. */
function installedVersion() {
  let path = "/installed/v1/connector.mjs";
  let reads = 0;
  const readHooks = new Map<number, () => void>();
  return {
    path: () => {
      reads += 1;
      readHooks.get(reads)?.();
      return path;
    },
    /** Run `hook` during the n-th read of the installed version (1 is the admission read). */
    onRead: (n: number, hook: () => void) => {
      readHooks.set(n, hook);
    },
    /** Publish a new version the way install and update do: under the lifecycle lock. */
    update: (nextPath: string, beforePublish: () => Promise<void> = async () => undefined) =>
      withConnectorLifecycleLock("unused", CONNECTOR_ID, async () => {
        await beforePublish();
        path = nextPath;
      }),
  };
}

/**
 * A controller whose runtime stand-in waits at `setup`, then starts the
 * connector the way `runConnector` does: through `withLaunchAuthority` when
 * the controller supplies one.
 */
function controllerWithSetupWindow(installed: ReturnType<typeof installedVersion>, hasPendingConnectorSwap?: () => Promise<boolean>) {
  const launched: string[] = [];
  let finishSetup!: () => void;
  const setup = new Promise<void>((resolve) => {
    finishSetup = resolve;
  });
  let setupReached!: () => void;
  const reachedSetup = new Promise<void>((resolve) => {
    setupReached = resolve;
  });
  const controller = createController({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? "cin_launch_authority",
        ownerSubjectId: ownerSubjectId ?? "owner_local",
      }),
    connectorPathResolver: () => installed.path(),
    ...(hasPendingConnectorSwap ? { hasPendingConnectorSwap } : {}),
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: async (launchOptions: RuntimeRunConnectorOptions) => {
      setupReached();
      await setup;
      const launch = () => {
        launched.push(launchOptions.connectorPath);
      };
      await (launchOptions.withLaunchAuthority ? launchOptions.withLaunchAuthority(launch) : launch());
      return { records_emitted: 0, status: "succeeded" };
    },
  });
  return { controller, finishSetup, launched, reachedSetup };
}

function startRun(controller: ReturnType<typeof createController>, runId: string) {
  return controller.runNow(CONNECTOR_ID, {
    connectorInstanceId: "cin_launch_authority",
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId,
  });
}

test("an update that lands between selection and spawn does not start the old code", async (t) => {
  await freshDb(t);
  const installed = installedVersion();
  const { controller, finishSetup, launched, reachedSetup } = controllerWithSetupWindow(installed);

  await startRun(controller, "run_update_before_spawn");
  await reachedSetup;
  await installed.update("/installed/v2/connector.mjs");
  finishSetup();
  await controller.drainActiveRuns(1000);

  assert.deepEqual(launched, [], "no child started from the replaced version");
  const terminal = await getRunTerminalEvent("run_update_before_spawn", "owner_local");
  assert.equal(terminal?.status, "failed");
  assert.equal(terminal?.data?.reason, "implementation_changed_before_launch");
});

test("an update still publishing when the run reaches the spawn is waited for, then the old code is refused", async (t) => {
  await freshDb(t);
  const installed = installedVersion();
  const { controller, finishSetup, launched, reachedSetup } = controllerWithSetupWindow(installed);

  await startRun(controller, "run_update_during_spawn");
  await reachedSetup;
  // The update holds the lifecycle lock and has not yet published the new version.
  let publish!: () => void;
  const publishing = new Promise<void>((resolve) => {
    publish = resolve;
  });
  const update = installed.update("/installed/v2/connector.mjs", () => publishing);
  finishSetup();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(launched, [], "the launch waits while an update holds the lock");
  publish();
  await update;
  await controller.drainActiveRuns(1000);
  assert.deepEqual(launched, [], "after the update commits, the replaced version is refused");
});

test("a run queued before an interrupted update is settled does not start, and the next one does", async (t) => {
  await freshDb(t);
  const installed = installedVersion();
  let pending = true;
  const { controller, finishSetup, launched, reachedSetup } = controllerWithSetupWindow(installed, () => Promise.resolve(pending));

  // The update was saved and the app restarted; the settlement of its record has not run yet.
  await startRun(controller, "run_before_settlement");
  await reachedSetup;
  finishSetup();
  await controller.drainActiveRuns(1000);
  assert.deepEqual(launched, [], "no child started while the update record is unsettled");
  const terminal = await getRunTerminalEvent("run_before_settlement", "owner_local");
  assert.equal(terminal?.status, "failed");
  assert.equal(terminal?.data?.reason, "refused_before_launch", "stored as a refusal, not as a launch that failed");
  const stored = getDb().prepare("SELECT status, terminal_reason FROM run_history WHERE run_id = 'run_before_settlement'").get() as { status: string; terminal_reason: string | null } | undefined;
  assert.deepEqual(stored && { status: stored.status, terminal_reason: stored.terminal_reason }, { status: "failed", terminal_reason: "refused_before_launch" }, "the run history keeps the reason the verifier skips");

  pending = false;
  const second = controllerWithSetupWindow(installed, () => Promise.resolve(pending));
  await startRun(second.controller, "run_after_settlement");
  await second.reachedSetup;
  second.finishSetup();
  await second.controller.drainActiveRuns(1000);
  assert.deepEqual(second.launched, ["/installed/v1/connector.mjs"]);
});

test("with no update the run starts the installed version once", async (t) => {
  await freshDb(t);
  const installed = installedVersion();
  const { controller, finishSetup, launched, reachedSetup } = controllerWithSetupWindow(installed);

  await startRun(controller, "run_no_update");
  await reachedSetup;
  finishSetup();
  await controller.drainActiveRuns(1000);

  assert.deepEqual(launched, ["/installed/v1/connector.mjs"]);
});

function cancelRun(controller: ReturnType<typeof createController>, runId: string) {
  const owner = controller.getActiveRunOwnerSubjectId(runId);
  assert.ok(owner, "the run is active");
  return controller.cancelRun(runId, owner);
}


/**
 * What Sync history shows for a run that was stopped before it started: a
 * stopped run, not a failed one, and one that does not make the connection
 * look unhealthy (the same treatment as a stop after the connector started).
 */
async function assertShownAsStopped(runId: string) {
  const terminal = await getRunTerminalEvent(runId, "owner_local");
  assert.equal(terminal?.status, "cancelled");
  assert.equal(terminal?.data?.reason, "owner_cancelled");
  const row = getDb()
    .prepare("SELECT status, terminal_reason, failure_reason, records_emitted FROM run_history WHERE run_id = ?")
    .get(runId) as
    | { failure_reason: string | null; records_emitted: number | null; status: string; terminal_reason: string | null }
    | undefined;
  assert.deepEqual(
    row && { ...row },
    { failure_reason: null, records_emitted: 0, status: "cancelled", terminal_reason: "owner_cancelled" },
    "Sync history lists the run as cancelled by the owner, with no failure"
  );
  const now = "2026-05-19T12:00:00.000Z";
  const provedAt = "2026-05-19T11:55:00.000Z";
  const proof: ConnectorRunSummary = {
    collection_facts: null,
    event_count: 3,
    failure_reason: null,
    finished_at: provedAt,
    first_at: "2026-05-19T11:54:00.000Z",
    known_gaps: [],
    last_at: provedAt,
    recovery_only: false,
    run_id: "run_earlier_success",
    started_at: "2026-05-19T11:54:00.000Z",
    status: "succeeded",
    terminal_reason: null,
  };
  const health = projectConnectorSummaryConnectionHealth({
    freshness: { captured_at: provedAt, last_attempted_at: provedAt, status: "current" },
    lastRun: {
      ...proof,
      failure_reason: row?.failure_reason ?? null,
      finished_at: now,
      last_at: now,
      run_id: runId,
      status: "cancelled",
      terminal_reason: row?.terminal_reason ?? null,
    },
    lastSuccessfulRun: proof,
    nowIso: now,
    outbox: { axis: "idle" },
    refreshPolicy: { maximum_staleness_seconds: 3600 },
    schedule: { enabled: true },
  });
  assert.equal(health.state, "healthy", "a stop before the start is not shown as a broken connection");
}

test("a run cancelled while an update holds the lock does not start when the lock is released", async (t) => {
  await freshDb(t);
  const installed = installedVersion();
  const { controller, finishSetup, launched, reachedSetup } = controllerWithSetupWindow(installed);

  await startRun(controller, "run_cancel_while_locked");
  await reachedSetup;
  let publish!: () => void;
  const publishing = new Promise<void>((resolve) => {
    publish = resolve;
  });
  // The update holds the lock and republishes the same version, so only the
  // cancellation can keep the run from starting.
  const update = installed.update("/installed/v1/connector.mjs", () => publishing);
  finishSetup();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await cancelRun(controller, "run_cancel_while_locked");
  publish();
  await update;
  await controller.drainActiveRuns(1000);

  assert.deepEqual(launched, [], "the cancelled run starts no child after the lock is released");
  await assertShownAsStopped("run_cancel_while_locked");
});

test("a run cancelled while the installed version is re-read does not start", async (t) => {
  await freshDb(t);
  const installed = installedVersion();
  const { controller, finishSetup, launched, reachedSetup } = controllerWithSetupWindow(installed);

  await startRun(controller, "run_cancel_during_reread");
  await reachedSetup;
  // Read 1 admitted the run; read 2 is the launch check, under the lock.
  installed.onRead(2, () => {
    cancelRun(controller, "run_cancel_during_reread").catch(() => undefined);
  });
  finishSetup();
  await controller.drainActiveRuns(1000);

  assert.deepEqual(launched, [], "the cancel that landed under the lock is honored before the spawn");
  await assertShownAsStopped("run_cancel_during_reread");
});

const CHILD = `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  if (JSON.parse(line).type !== 'START') return;
  process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
  process.exit(0);
});
`;

function childRunOptions(
  connectorPath: string,
  withLaunchAuthority?: RuntimeRunConnectorOptions["withLaunchAuthority"]
) {
  return {
    admitRunConnection: ({ connectorId }: { connectorId: string }) =>
      Promise.resolve({ connectorId, connectorInstanceId: "cin_launch_authority", ownerSubjectId: "owner-1" }),
    connectorId: CONNECTOR_ID,
    connectorInstanceId: "cin_launch_authority",
    connectorPath,
    manifest: MANIFEST as unknown as RuntimeRunConnectorOptions["manifest"],
    onInteraction: null,
    onProgress: () => undefined,
    ownerSubjectId: "owner-1",
    ownerToken: "test-token",
    persistState: false,
    rsUrl: "http://127.0.0.1:9/launch-authority-rs",
    state: null,
    ...(withLaunchAuthority ? { withLaunchAuthority } : {}),
  } as unknown as RuntimeRunConnectorOptions;
}

test("runtime: a refused launch starts no child", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-launch-authority-child-"));
  const marker = join(directory, "started");
  const connectorPath = join(directory, "connector.mjs");
  writeFileSync(
    connectorPath,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x');`
  );
  initDb(":memory:");
  try {
    await assert.rejects(
      runConnector(
        childRunOptions(connectorPath, () =>
          Promise.reject(new Error("Connector implementation changed before launch"))
        )
      ),
      CHANGED_BEFORE_LAUNCH
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(existsSync(marker), false, "the connector executable never ran");
  } finally {
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("runtime: an authorized launch runs the connector to completion", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-launch-authority-child-"));
  const connectorPath = join(directory, "connector.mjs");
  writeFileSync(connectorPath, CHILD);
  initDb(":memory:");
  let guarded = 0;
  try {
    const result = (await runConnector(
      childRunOptions(connectorPath, (launch) => {
        guarded += 1;
        return Promise.resolve(launch());
      })
    )) as { status: string };
    assert.equal(result.status, "succeeded");
    assert.equal(guarded, 1);
  } finally {
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("runtime: a call without a launch authority is refused and starts no child", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-launch-authority-child-"));
  const marker = join(directory, "started");
  const connectorPath = join(directory, "connector.mjs");
  writeFileSync(
    connectorPath,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x');`
  );
  initDb(":memory:");
  try {
    await assert.rejects(runConnector(childRunOptions(connectorPath)), LAUNCH_AUTHORITY_REQUIRED);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(existsSync(marker), false, "the connector executable never ran");
  } finally {
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  }
});
