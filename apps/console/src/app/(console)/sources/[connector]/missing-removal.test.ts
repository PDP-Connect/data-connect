// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";

let mutations = 0;
let readFailed = false;
let readSignal: AbortSignal | undefined;
mock.module("next/cache", { namedExports: { revalidatePath() {} } });
mock.module("next/navigation", { namedExports: { redirect() { throw new Error("unexpected redirect"); } } });
mock.module("../../lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("../../lib/ref-client.ts", { namedExports: { listConnectorSummaries: async (options: { connectionRouteId: string; signal?: AbortSignal }) => {
  assert.equal(options.connectionRouteId, "missing");
  readSignal = options.signal;
  if (readFailed) throw new DOMException("The operation timed out", "TimeoutError");
  return { data: [] };
} } });
const names = ["cancelRun", "deleteConnection", "deleteConnectionSchedule", "deleteConnectorSchedule", "pauseConnection", "pauseConnectionSchedule", "pauseConnectorSchedule", "purgeConnectionBrowserProfile", "reactivateConnection", "resetConnectionState", "resumeConnection", "resumeConnectionSchedule", "resumeConnectorSchedule", "revokeConnection", "runConnectionNow", "runConnectorNow", "saveConnectionSchedule", "saveConnectorSchedule", "setConnectionDisplayName"];
mock.module("../../lib/operator-runs.ts", { namedExports: Object.fromEntries(names.map(name => [name, async () => { mutations++; }])) });

test("missing connection refuses both removal choices in place", async () => {
  const { removeConnectionInPlaceAction } = await import("./actions.ts");
  for (const choice of ["keep", "erase"]) {
    const form = new FormData();
    form.set("connection_id", "missing");
    form.set("remove_choice", choice);
    form.set("confirm_revoke", "yes");
    form.set("confirm_delete", "missing");
    assert.equal(await removeConnectionInPlaceAction(form), "That access was already removed.");
  }
  assert.equal(mutations, 0);
});

test("a failed connection read does not claim it was removed", async () => {
  readFailed = true;
  try {
    const { removeConnectionInPlaceAction } = await import("./actions.ts");
    const form = new FormData();
    form.set("connection_id", "missing");
    assert.equal(await removeConnectionInPlaceAction(form), "Access could not be removed. Try again.");
    assert.equal(mutations, 0);
  } finally { readFailed = false; }
});

test("the Sources list does not send a revoke when its summary read times out", async () => {
  readFailed = true;
  try {
    const { revokeConnectionAction } = await import("./actions.ts");
    const form = new FormData();
    form.set("connection_id", "missing");
    form.set("confirm_revoke", "yes");
    const result = await revokeConnectionAction(form);
    assert.equal(mutations, 0);
    assert.equal(result, "summary_unavailable");
    assert.ok(readSignal instanceof AbortSignal);
  } finally { readFailed = false; }
});
