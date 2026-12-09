// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
mock.module(new URL("./settings/admin-page-guard.ts", import.meta.url).href, { exports: { readIsInvitedPerson: async () => false } });
mock.module("next/headers", { exports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: () => undefined }) } });

import { ReferenceServerUnreachableError } from "./lib/reference-server-unreachable.ts";

// Which of Home's reads fail, and how: "down" is no answer at all, "refused" is an answer that says it failed.
const failing: Record<string, "down" | "refused" | undefined> = {};
const list = () => ({ data: [], has_more: false });
const read = <T,>(name: string, value: T) => async (): Promise<T> => {
  if (failing[name] === "down") throw new ReferenceServerUnreachableError("Cannot reach authorization server", new Error("ECONNREFUSED"));
  if (failing[name] === "refused") throw new Error("500");
  return value;
};
mock.module(new URL("./lib/data-source.ts", import.meta.url).href, { exports: { liveDashboardDataSource: {
  getDatasetSummary: read("summary", null),
  listTraces: read("traces", list()),
  listPendingApprovals: read("approvals", list()),
  listExploreTimeline: read("timeline", { data: [], has_more: false }),
  listConnectorSummaries: read("sources", { object: "list", data: [], has_more: false }),
} } });
let serverAddressReads = 0;
mock.module(new URL("./lib/ref-client.ts", import.meta.url).href, { exports: {
  listAppAccess: async () => list(),
  listAppLastReads: async () => [],
  listOwnerIssuedClients: async () => list(),
  getServerAddress: async () => {
    serverAddressReads++;
    return { same_wifi_paused: "no_network", you_run_this_server: true };
  },
} });
mock.module(new URL("./apps/load-apps.ts", import.meta.url).href, { exports: { loadApps: async () => ({ apps: [] }) } });
mock.module(new URL("./sources/add/add-source-catalog-read.ts", import.meta.url).href, { exports: { readAddSourceCatalog: async () => ({ catalog: [], catalogTransientlyUnavailable: false, existingConnectionIds: {}, lifecycleFor: () => null }) } });
mock.module(new URL("./history/day-cut-client.tsx", import.meta.url).href, { exports: { DayCut: () => null } });
mock.module(new URL("./lib/owner-token.ts", import.meta.url).href, { exports: { referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init), getReferencePublicOrigin: async () => "https://console.example", ReferenceServerUnreachableError } });
mock.module(new URL("./lib/show-on-today.ts", import.meta.url).href, { exports: { readTodayKindChoices: async () => ({ hidden: [], state: "ready" }) } });
mock.module("@pdpp/operator-ui/explore/explore-data-assembler", { exports: { presentTimelineRecords: async () => [] } });
mock.module(new URL("./components/recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

const page = import("./page.tsx");

async function standing(result: Awaited<ReturnType<Awaited<typeof page>["default"]>>) {
  const home = result.props.children.props.children;
  const fragment = await home.type(home.props);
  // The page body is the fragment's last child; notices such as the stay-on notice come before it.
  return fragment.props.children.at(-1);
}

async function homeData(failures: Record<string, "down" | "refused">) {
  for (const key of Object.keys(failing)) delete failing[key];
  Object.assign(failing, failures);
  const { default: Page } = await page;
  const result: any = await Page({ searchParams: Promise.resolve({}) });
  return (await standing(result)).props.data;
}

test("Home does not read or project a Same Wi-Fi pause", async () => {
  serverAddressReads = 0;
  const data = await homeData({});
  assert.equal(serverAddressReads, 0);
  assert.doesNotMatch(JSON.stringify(data) ?? "", /same_wifi_paused|Same Wi-Fi only|network DataConnect can use/);
});

test("Home says it could not reach the server when its reads got no answer at all", async () => {
  const data = await homeData({ summary: "down", approvals: "down", sources: "down" });
  assert.equal(data.serverUnreachable, true);
});

test("Home does not say the server is unreachable when it answered some read, or answered with a failure", async () => {
  assert.equal((await homeData({ summary: "down", approvals: "down" })).serverUnreachable, false, "the source read got an answer");
  assert.equal((await homeData({ summary: "refused", approvals: "refused", sources: "refused" })).serverUnreachable, false, "an answer that says it failed is not 'no answer'");
});
