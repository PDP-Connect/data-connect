// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
let mutations = 0;
mock.module("next/navigation", { namedExports: { redirect() { throw new Error("unexpected redirect"); } } });
mock.module("../../../lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("../../../lib/ref-client.ts", { namedExports: { GrantPackageRevokePartialFailureError: class extends Error {}, getGrantPackage: async () => null, revokeGrantPackage: async () => { mutations++; } } });
test("missing package access is refused in place without revoking", async () => {
  const { revokePackageAction } = await import("./revoke-action.ts");
  const form = new FormData();
  form.set("package_id", "missing");
  form.set("confirm_revoke", "yes");
  form.set("pdpp_disposition", "keep");
  assert.deepEqual(await revokePackageAction(form), { message: "That access was already removed." });
  assert.equal(mutations, 0);
});
