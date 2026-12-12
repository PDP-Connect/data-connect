// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

mock.module("server-only", { exports: {} });
mock.module("next/headers", { exports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) } });

let lastReadsInput: Record<string, unknown> | undefined;
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  exports: {
    listAppAccess: async () => ({ data: [], has_more: false }),
    listPendingApprovals: async () => ({ data: [], has_more: false }),
    listAppLastReads: async (input: Record<string, unknown>) => {
      lastReadsInput = input;
      return [];
    },
    findApprovalOutcome: async () => null,
  },
});
mock.module(new URL("./load-source-names.ts", import.meta.url).href, { exports: { loadSourceInventory: async () => ({ names: new Map(), archived: [] }) } });
mock.module(new URL("./load-grant-connector-manifests.ts", import.meta.url).href, { exports: { loadGrantConnectorManifests: async () => ({ manifests: [], unavailable: false }) } });
mock.module(new URL("../history/server-day.ts", import.meta.url).href, { exports: { readReportedPersonClock: async () => null } });

test("the apps list reads what each app did up to the instant its whole projection uses as now", async (t) => {
  const { loadApps } = await import("./load-apps.ts");
  t.mock.method(Date, "now", () => Date.parse("2026-11-25T12:00:00.000Z"));
  const result = await loadApps();
  assert.equal(lastReadsInput?.as_of, "2026-11-25T12:00:00.000Z");
  assert.equal(result.now, Date.parse("2026-11-25T12:00:00.000Z"));
});
