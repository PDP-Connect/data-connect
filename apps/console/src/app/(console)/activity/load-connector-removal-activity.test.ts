// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";

mock.module("../lib/owner-token.ts", { exports: {
  getOwnerToken: async () => "fixture-bearer",
  getRsInternalUrl: () => "http://127.0.0.1:3322",
} });

test("Activity reads removed choices with the person's own bearer and ignores a refused response", async (t) => {
  const { loadConnectorRemovalActivity } = await import("./load-connector-removal-activity.ts");
  const before = "2026-12-09T18:00:00.000Z";
  let answer = new Response(JSON.stringify({object:"connector_definition_removals",truncated:true,data:[
    {id:"event",actor_name:"Sam",display_name:"Example",occurred_at:"2026-12-09T17:55:00.000Z"},
  ]}));
  const fetchStub = t.mock.method(globalThis, "fetch", async () => answer);
  assert.deepEqual(await loadConnectorRemovalActivity(before), { truncated: true, removals: [
    {id:"event",actor:"Sam",source:"Example",at:"2026-12-09T17:55:00.000Z"},
  ] });
  const [address, init] = fetchStub.mock.calls[0]?.arguments as unknown as [string, RequestInit];
  const url = new URL(address);
  assert.equal(url.pathname,"/v1/owner/connector-install/definitions/activity");
  assert.equal(url.searchParams.get("before"),before);
  assert.equal(init.cache,"no-store");
  assert.equal(new Headers(init.headers).get("Authorization"),"Bearer fixture-bearer");
  // The admin check lives on the server; a member receives no rows or raw error.
  answer = new Response("not Activity data", {status:403});
  assert.deepEqual(await loadConnectorRemovalActivity(before), { truncated: false, removals: [] });
  assert.equal(answer.bodyUsed,false);
});
