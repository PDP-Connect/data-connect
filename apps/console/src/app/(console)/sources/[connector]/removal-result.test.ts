// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";

let status = "active";
let revokeResult: { status: string } = { status: "revoked" };
class Redirected extends Error {
  readonly href: string;
  constructor(href: string) { super(href); this.href = href; }
}
mock.module("next/cache", { namedExports: { revalidatePath() {} } });
mock.module("next/navigation", { namedExports: { redirect(href: string) { throw new Redirected(href); } } });
mock.module("../../lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("../../lib/ref-client.ts", { namedExports: { listConnectorSummaries: async () => ({
  data: [{ connection_id: "cin_test", connector_display_name: "Northwind", connector_id: "northwind", display_name: "Northwind", status }],
}) } });
const names = ["cancelRun", "deleteConnection", "deleteConnectionSchedule", "deleteConnectorSchedule", "pauseConnection", "pauseConnectionSchedule", "pauseConnectorSchedule", "purgeConnectionBrowserProfile", "reactivateConnection", "resetConnectionState", "resumeConnection", "resumeConnectionSchedule", "resumeConnectorSchedule", "runConnectionNow", "runConnectorNow", "saveConnectionSchedule", "saveConnectorSchedule", "setConnectionDisplayName"];
mock.module("../../lib/operator-runs.ts", { namedExports: {
  ...Object.fromEntries(names.map(name => [name, async () => { throw new Error(`unexpected ${name}`); }])),
  revokeConnection: async () => revokeResult,
} });

async function keepRecords(): Promise<URL> {
  const { removeConnectionInPlaceAction } = await import("./actions.ts");
  const form = new FormData();
  form.set("connection_id", "cin_test");
  form.set("remove_choice", "keep");
  form.set("confirm_revoke", "yes");
  try {
    await removeConnectionInPlaceAction(form);
  } catch (error) {
    if (error instanceof Redirected) return new URL(error.href, "http://console.test");
    throw error;
  }
  throw new Error("expected a redirect");
}

test("removing a source says what happened to the records and leaves apps to the question that was confirmed", async () => {
  status = "active";
  revokeResult = { status: "revoked" };
  const result = await keepRecords();
  assert.equal(result.searchParams.get("message"), "Northwind is disconnected. Your records are kept.");
  assert.equal(result.searchParams.get("error"), null);
});

test("a source whose first sync never finished is not called disconnected when the server refused", async () => {
  status = "draft";
  revokeResult = { status: "already_revoked" };
  const result = await keepRecords();
  assert.equal(result.searchParams.get("message"), null);
  assert.equal(result.searchParams.get("error"), "Northwind was not removed. Its first sync never finished, so you can only delete it.");
});

test("a source that was already disconnected is still reported as disconnected", async () => {
  status = "revoked";
  revokeResult = { status: "already_revoked" };
  const result = await keepRecords();
  assert.equal(result.searchParams.get("message"), "Northwind is disconnected. Your records are kept.");
});
