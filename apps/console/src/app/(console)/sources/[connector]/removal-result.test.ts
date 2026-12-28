// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";

let status = "active";
let revokeResult: { status: string } = { status: "revoked" };
let deleteResult: { deletedRecordCount?: number; status: string } = { status: "deleted" };
let deletes: unknown[] = [];
let deleteResults: { activeRunId?: string; status: string }[] = [];
class Redirected extends Error {
  readonly href: string;
  constructor(href: string) { super(href); this.href = href; }
}
mock.module("next/headers", { namedExports: { headers: async () => new Headers() } });
mock.module("next/cache", { namedExports: { revalidatePath() {} } });
mock.module("next/navigation", { namedExports: { redirect(href: string) { throw new Redirected(href); } } });
mock.module("../../lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("../../lib/ref-client.ts", { namedExports: { listConnectorSummaries: async () => ({
  data: [{ connection_id: "cin_test", connector_display_name: "Northwind", connector_id: "northwind", display_name: "Northwind", status }],
}) } });
const names = ["cancelRun", "deleteConnection", "deleteConnectionSchedule", "deleteConnectorSchedule", "pauseConnection", "pauseConnectionSchedule", "pauseConnectorSchedule", "purgeConnectionBrowserProfile", "reactivateConnection", "resetConnectionState", "resumeConnection", "resumeConnectionSchedule", "resumeConnectorSchedule", "runConnectionNow", "runConnectorNow", "saveConnectionSchedule", "saveConnectorSchedule", "setConnectionDisplayName"];
mock.module("../../lib/operator-runs.ts", { namedExports: {
  ...Object.fromEntries(names.map(name => [name, async () => { throw new Error(`unexpected ${name}`); }])),
  cancelRun: async () => ({}),
  revokeConnection: async () => revokeResult,
  deleteConnection: async (id: string, options: unknown) => { deletes.push([id, options]); return deleteResults.shift() ?? deleteResult; },
} });

const keepRecords = () => remove({ confirm_revoke: "yes", remove_choice: "keep" });

function erase(fields: Record<string, string>): Promise<URL> {
  deletes = [];
  return remove({ confirm_delete: "cin_test", remove_choice: "erase", ...fields });
}

async function answer(fields: Record<string, string>): Promise<string | void> {
  const { removeConnectionInPlaceAction } = await import("./actions.ts");
  const form = new FormData();
  form.set("connection_id", "cin_test");
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return await removeConnectionInPlaceAction(form);
}

async function remove(fields: Record<string, string>): Promise<URL> {
  try {
    await answer(fields);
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

test("a paused source the server did not disconnect is not called disconnected", async () => {
  status = "paused";
  revokeResult = { status: "already_revoked" };
  const result = await keepRecords();
  assert.equal(result.searchParams.get("message"), null);
  assert.equal(result.searchParams.get("error"), "Northwind was not disconnected. Nothing was changed. Try again.");
});

test("a source shown as empty is deleted only if the server still finds it empty", async () => {
  status = "draft";
  deleteResult = { deletedRecordCount: 0, status: "deleted" };
  const deleted = await erase({ nothing_to_erase: "yes" });
  assert.deepEqual(deletes, [["cin_test", { onlyIfEmpty: true }]]);
  assert.equal(deleted.searchParams.get("error"), null);

  deleteResult = { status: "has_records" };
  // The answer goes to the open form, which then asks for the name. A redirect would draw the same form again.
  assert.equal(
    await answer({ confirm_delete: "cin_test", nothing_to_erase: "yes", remove_choice: "erase" }),
    "Northwind has saved records, or records that could not be saved, so it was not removed. Nothing was erased. Choose below what to do with them.",
  );
});

test("a source with records is erased only with its name typed", async () => {
  status = "draft";
  deleteResult = { deletedRecordCount: 3, status: "deleted" };
  deletes = [];
  // An unfinished setup has no page to redirect to, so the refusal comes back in place.
  assert.match(String(await answer({ confirm_delete: "cin_test", remove_choice: "erase", typed_name: "North" })), /Nothing was erased/);
  assert.deepEqual(deletes, []);
  await erase({ typed_name: "Northwind" });
  assert.deepEqual(deletes, [["cin_test", { onlyIfEmpty: false }]]);
});

test("a refused delete of an unfinished setup says why where it was asked", async () => {
  status = "draft";
  deleteResult = { status: "default_account" };
  assert.equal(
    await answer({ confirm_delete: "cin_test", nothing_to_erase: "yes", remove_choice: "erase" }),
    "This data source can’t be erased from here. Remove it and keep its records to stop syncing."
  );
});

test("a delete refused after its sync was stopped says the sync was stopped", async (t) => {
  // The retry pauses between tries; run them at once.
  t.mock.method(globalThis, "setTimeout", ((run: () => void) => { queueMicrotask(run); return 0; }) as never);
  status = "active";
  deleteResults = [{ activeRunId: "run_1", status: "run_active" }, { status: "has_records" }];
  assert.match(
    String(await answer({ cancel_run_id: "run_1", confirm_delete: "cin_test", nothing_to_erase: "yes", remove_choice: "erase" })),
    /^The sync was stopped\. Northwind has saved records/
  );
  deleteResults = [{ activeRunId: "run_1", status: "run_active" }, { status: "default_account" }];
  const refused = await erase({ cancel_run_id: "run_1", nothing_to_erase: "yes" });
  assert.match(refused.searchParams.get("error") ?? "", /^The sync was stopped\. This data source/);
});
