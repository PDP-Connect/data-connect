// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A scheduled run deletes its stored active-run row once, at its end. If that delete failed, the source must still sync
 * at its next time; while the other run really lives, it must not.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { emitSpineEvent } from "../lib/spine.ts";
import { createController } from "../runtime/controller.ts";
import { closeDb, initDb } from "../server/db.ts";
import { getDefaultSchedulerStore } from "../server/stores/scheduler-store.ts";
import {
  admit,
  buildStore,
  CONNECTOR_ID,
  deferred,
  directScheduler,
  HANG_GUARD,
  INSTANCE_ID,
  OWNER,
  writeConnector,
} from "./helpers/scheduler-stop-harness.ts";
import { seedBackgroundSafeConnection } from "./helpers/seed-enabled-schedule.ts";

for (const ended of [true, false]) {
  test(`a stored row whose run ${ended ? "has ended no longer blocks" : "still lives blocks"} the schedule`, HANG_GUARD, async (t) => {
    initDb(":memory:");
    seedBackgroundSafeConnection(CONNECTOR_ID, INSTANCE_ID, OWNER);
    const rows = getDefaultSchedulerStore();
    const controller = createController({
      admitRunConnection: admit,
      connectorPathResolver: () => "/nonexistent/connector.mjs",
      logger: { error: () => undefined, warn: () => undefined },
      ownerSubjectId: OWNER,
      schedulerStore: rows,
    });
    // The controller clears what an earlier process left before it lists anything.
    await controller.liveActiveRunId(INSTANCE_ID);
    assert.equal(
      await rows.upsertActiveRun({
        connector_id: CONNECTOR_ID,
        connector_instance_id: INSTANCE_ID,
        run_generation: 1,
        run_id: "run_before",
        scenario_id: "scenario",
        started_at: "2026-08-29T00:05:00.000Z",
        trace_id: "trace",
      }),
      true
    );
    if (ended) {
      await emitSpineEvent({
        actor_id: CONNECTOR_ID,
        actor_type: "runtime",
        data: { connector_instance_id: INSTANCE_ID, reason: "connector_reported_failed" },
        event_type: "run.failed",
        object_id: "run_before",
        object_type: "run",
        run_id: "run_before",
        status: "failed",
      });
    }
    const asked = deferred<void>();
    const done = deferred<void>();
    const { connectorPath, starts } = writeConnector(t, "succeed");
    const store = {
      ...buildStore(() => ({ enabled: true })),
      deleteActiveRun: rows.deleteActiveRun,
      upsertActiveRun: rows.upsertActiveRun,
    };
    const { scheduler } = directScheduler(connectorPath, store as never, {
      liveActiveRunId: async (instance) => {
        const holder = await controller.liveActiveRunId(instance);
        asked.resolve();
        return holder;
      },
      onRunComplete: () => done.resolve(),
    });
    t.after(() => {
      scheduler.stop();
      closeDb();
    });
    scheduler.start();
    await asked.promise;
    if (ended) {
      await done.promise;
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(starts(), ended ? 1 : 0);
    assert.deepEqual((await rows.listActiveRuns()).map((row) => row.run_id), ended ? [] : ["run_before"]);
  });
}
