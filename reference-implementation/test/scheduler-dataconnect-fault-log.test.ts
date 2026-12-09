// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A run that ends because of a fault inside DataConnect is told to the person as "a fault in DataConnect, not in
// {Source}" (console `lib/sync-cause.ts`), and they are asked to do nothing about it. So the server log must carry what
// a bug report needs: the code, the connector and instance, and the recorded message. A run that ends for any other
// reason is not logged here.

import assert from "node:assert/strict";
import test from "node:test";
import type { RunRecord } from "../runtime/scheduler-domain-types.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { createScheduler } from "./helpers/bundled-launch-admission.ts";

const OWNER_SCOPE = personScopeFromCheckedSubject("owner-fault-log", "owner_session");

interface Logged {
  fields: Record<string, unknown>;
  message: string;
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (condition()) {
      return;
    }
    // biome-ignore lint/performance/noAwaitInLoops: bounded poll loop matches this suite's sibling fixtures.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test("a wedged dispatch is logged with its code, connector, instance and message", async (t) => {
  const errors: Logged[] = [];
  const completed: RunRecord[] = [];
  const scheduler = createScheduler({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? connectorId,
        ownerSubjectId: ownerSubjectId ?? "owner_local",
      }),
    connectors: [
      {
        connectorId: "fault-log-connector",
        connectorInstanceId: "fault-log-instance",
        connectorPath: "/tmp/unreachable-connector-must-never-spawn.mjs",
        intervalMs: 25,
        manifest: { capabilities: { refresh_policy: { background_safe: true } } },
        maxRetries: 0,
        ownerToken: "owner-token",
        scope: OWNER_SCOPE,
      },
    ],
    dispatchLivenessCeilingMs: 50,
    getState: async () => null,
    logger: {
      error: (fields, message) => errors.push({ fields, message }),
      info: () => undefined,
      warn: () => undefined,
    },
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
    onRunComplete: (record) => completed.push(record),
    readinessChecker: () => new Promise(() => undefined),
    rsUrl: "http://localhost.invalid",
  });
  t.after(() => scheduler.stop());
  scheduler.start();

  await waitFor(() => errors.length > 0, 3000);
  scheduler.stop();
  const [logged] = errors;
  assert.ok(logged);
  assert.equal(logged.fields.connector_id, "fault-log-connector");
  assert.equal(logged.fields.connector_instance_id, "fault-log-instance");
  assert.equal(logged.fields.terminal_reason, "scheduler_dispatch_wedged");
  assert.equal(logged.fields.failure_reason, "scheduler_dispatch_wedged");
  assert.equal(logged.fields.phase, "run_failed_in_dataconnect");
  assert.match(logged.message, /pre-launch dispatch gate did not settle/);
  assert.ok(completed.some((record) => record.terminalReason === "scheduler_dispatch_wedged"), "the record still reaches the observer");
});
