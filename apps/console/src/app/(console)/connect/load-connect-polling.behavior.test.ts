// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

const historyRequests: { first: string; last: string }[] = [];
mock.module("server-only", { namedExports: {} });
mock.module("../lib/ref-client.ts", {
  namedExports: {
    getPendingApprovalReview: () => Promise.reject(new Error("no pending requests in this fixture")),
    listAppAccess: () => Promise.resolve({ data: [] }),
    listPendingApprovals: () => Promise.resolve({ data: [] }),
    listAppHistory: (input: { first: string; last: string }) => {
      historyRequests.push(input);
      return Promise.resolve({ mode: "days", data: [] });
    },
  },
});
mock.module("./load-server-address.ts", {
  namedExports: { loadServerAddress: async () => ({ kind: "public", address: "https://public.example", mcpUrl: "https://public.example/mcp" }) },
});
mock.module("../lib/data-source.ts", {
  namedExports: { liveDashboardDataSource: { listConnectorSummaries: () => Promise.resolve({ data: [] }) } },
});
mock.module("../lib/rs-client.ts", { namedExports: { listConnectorManifests: () => Promise.resolve([]) } });
mock.module("../history/server-day.ts", { namedExports: { readPersonLanguage: async () => "en-US", readPersonOffset: () => Promise.resolve(0) } });
mock.module("../apps/load-source-names.ts", {
  namedExports: { loadSourceInventory: () => Promise.resolve({ names: new Map(), archived: new Set() }), loadSourceNames: () => Promise.resolve(new Map()) },
});
mock.module("../apps/app-access.ts", { namedExports: { groupGrantAccessByApp: () => [] } });
const loader = import("./load-connect.ts");

test("connect approval refreshes do not repeat an all-time app-history scan", async (t) => {
  const { loadConnect } = await loader;
  historyRequests.length = 0;
  assert.equal((await loadConnect(undefined, "chatgpt")).readFailed, false);
  const initialScans = historyRequests.length;
  assert.equal((await loadConnect(undefined, "chatgpt")).readFailed, false);
  assert.equal((await loadConnect(undefined, "chatgpt")).readFailed, false);
  const repeatedAllTimeScans = historyRequests.slice(initialScans).filter((request) => request.first === "1970-01-01");
  t.diagnostic(
    `initial history scans: ${initialScans}; all-time scans on two refreshes: ${repeatedAllTimeScans.length}`
  );
  assert.equal(repeatedAllTimeScans.length, 0, "approval refreshes must not reload all-time reading history");
});
