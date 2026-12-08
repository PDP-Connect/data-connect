// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";

// Risk: a connection action sends the owner back to the list at `/sources?...`,
// the retired address, while every other address in the console is
// `/data-sources`. Oracle: the address the action redirects to and the address
// it asks the sign-in gate to return to.

const redirects: string[] = [];
const gateReturns: string[] = [];
mock.module("next/cache", { namedExports: { revalidatePath() {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect(url: string) {
      redirects.push(url);
      throw new Error(`NEXT_REDIRECT ${url}`);
    },
  },
});
mock.module(new URL("../../lib/dashboard-access.ts", import.meta.url).href, {
  namedExports: {
    requireDashboardAccess: async (returnTo: string) => {
      gateReturns.push(returnTo);
    },
  },
});
mock.module(new URL("../../lib/operator-runs.ts", import.meta.url).href, { namedExports: new Proxy({}, { get: () => async () => ({}) }) });
mock.module(new URL("../../lib/ref-client.ts", import.meta.url).href, { namedExports: { listConnectorSummaries: async () => [] } });

test("the browser-session purge action returns to /data-sources, not the retired /sources", async () => {
  const { purgeBrowserProfileAction } = await import("./actions.ts");
  await assert.rejects(purgeBrowserProfileAction(new FormData()), /NEXT_REDIRECT/);
  assert.deepEqual(gateReturns, ["/data-sources"]);
  assert.equal(redirects.length, 1);
  const url = new URL(redirects[0] ?? "", "http://console.test");
  assert.equal(url.pathname, "/data-sources");
  assert.equal(url.searchParams.get("error"), "No connection was named, so no browser session was removed.");
});
