// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
class Redirect extends Error { constructor(readonly target: string) { super(target); } }
const calls: string[] = [];
mock.module("next/navigation", { namedExports: { redirect: (target: string) => { throw new Redirect(target); } } });
mock.module("../lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("../lib/operator-approvals.ts", { namedExports: { denyPendingApproval: async (request: unknown) => {
  const key = JSON.stringify(request);
  if (calls.includes(key)) throw new Error("already decided");
  calls.push(key);
} } });
test("duplicate pending entries are denied once; distinct kinds remain distinct", async () => {
  const { denyPendingGroupAction } = await import("./deny-pending-group-action.ts");
  const approvalId = "appr_0123456789abcdef";
  const form = new FormData();
  form.set("deny_confirmation", "yes");
  form.set("requests", JSON.stringify([
    { kind: "consent", approvalId }, { kind: "consent", approvalId },
    { kind: "owner_device", approvalId },
  ]));
  await assert.rejects(() => denyPendingGroupAction(form), (err: unknown) => err instanceof Redirect && err.target === `/grants?refused_request=${approvalId}`);
  assert.equal(calls.length, 2);
});
