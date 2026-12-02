import assert from "node:assert/strict";
import test, { mock } from "node:test";

let mutations = 0;
mock.module("next/cache", { namedExports: { revalidatePath() {} } });
mock.module("next/navigation", { namedExports: { redirect() { throw new Error("unexpected redirect"); } } });
mock.module("../../lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("../../lib/ref-client.ts", { namedExports: { listConnectorSummaries: async () => ({ data: [] }) } });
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
