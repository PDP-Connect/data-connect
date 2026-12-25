// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// "Sync again" turns a removed data source back on. Removing it deleted its saved sign-in, so the person must land
// where the sign-in is asked, for each way of signing in.

import assert from "node:assert/strict";
import test, { mock } from "node:test";

let setupKind: string | null = null;
mock.module("next/cache", { namedExports: { revalidatePath() {} } });
mock.module("next/navigation", { namedExports: { redirect(href: string) { throw new Error(`redirect:${href}`); } } });
mock.module("../../lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("../../lib/ref-client.ts", { namedExports: {
  getConnectionSetupStatus: async (connectionId: string) => {
    if (setupKind === null) throw new Error("unreadable");
    return { connection_id: connectionId, connector_id: "northwind", setup_kind: setupKind, status: "active" };
  },
  listConnectorSummaries: async () => ({ data: [] }),
} });
const names = ["cancelRun", "deleteConnection", "deleteConnectionSchedule", "deleteConnectorSchedule", "pauseConnection", "pauseConnectionSchedule", "pauseConnectorSchedule", "purgeConnectionBrowserProfile", "reactivateConnection", "resetConnectionState", "resumeConnection", "resumeConnectionSchedule", "resumeConnectorSchedule", "revokeConnection", "runConnectionNow", "runConnectorNow", "saveConnectionSchedule", "saveConnectorSchedule", "setConnectionDisplayName"];
mock.module("../../lib/operator-runs.ts", { namedExports: Object.fromEntries(names.map((name) => [name, async () => ({ status: "reactivated" })])) });

async function destination(kind: string | null): Promise<string> {
  setupKind = kind;
  const { reactivateConnectionAction } = await import("./actions.ts");
  const form = new FormData();
  form.set("connection_id", "cin_1");
  try {
    await reactivateConnectionAction(form);
  } catch (error) {
    return (error as Error).message.replace("redirect:", "");
  }
  return assert.fail("the action must redirect");
}

test("a password or key sign-in goes to the form that replaces it, on the same connection", async () => {
  assert.equal(await destination("static_secret"), "/connect/static-secret/northwind?connection_id=cin_1");
});

test("a browser sign-in goes to the repair page for the same connection", async () => {
  assert.match(await destination("browser_session"), /^\/connect\/browser-session\/northwind\?[^/]*=cin_1$/);
});

test("a source with nothing to sign in to goes to its own page", async () => {
  for (const kind of ["manual_upload", "unknown"]) {
    assert.match(await destination(kind), /^\/data-sources\/cin_1\?message=/);
  }
});

test("when the set-up cannot be read, the person lands on the source's page", async () => {
  assert.match(await destination(null), /^\/data-sources\/cin_1\?message=/);
});
