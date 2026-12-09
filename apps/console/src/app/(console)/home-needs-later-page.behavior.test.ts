// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
mock.module(new URL("./settings/admin-page-guard.ts", import.meta.url).href, { exports: { readIsInvitedPerson: async () => false } });
// The skip cookie is absent: a person who never skipped setup opens Home.
mock.module("next/headers", { exports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: () => undefined }) } });

// The install has more data sources than one page of the summary read. The one that needs the person sorts last.
const PAGE_LIMIT = 100;
let installed: unknown[] = [];
let pagesRead = 0;
let requestedLimits: number[] = [];
const list = () => ({ data: [], has_more: false });
mock.module(new URL("./lib/data-source.ts", import.meta.url).href, { exports: { liveDashboardDataSource: {
  getDatasetSummary: async () => null,
  listTraces: async () => list(),
  listPendingApprovals: async () => list(),
  listExploreTimeline: async () => ({ data: [], has_more: false }),
  listConnectorSummaries: async ({ cursor, limit }: { cursor?: string; limit: number }) => {
    pagesRead++; requestedLimits.push(limit);
    const start = cursor ? Number(cursor) : 0;
    const end = Math.min(start + Math.min(limit, PAGE_LIMIT), installed.length);
    return { object: "list", data: installed.slice(start, end), has_more: end < installed.length, ...(end < installed.length ? { next_cursor: String(end) } : {}) };
  },
} } });
mock.module(new URL("./lib/ref-client.ts", import.meta.url).href, { exports: { listAppAccess: async () => list(), listAppLastReads: async () => [], listOwnerIssuedClients: async () => list() } });
mock.module(new URL("./apps/load-apps.ts", import.meta.url).href, { exports: { loadApps: async () => ({ apps: [] }) } });
mock.module(new URL("./sources/add/add-source-catalog-read.ts", import.meta.url).href, { exports: { readAddSourceCatalog: async () => ({ catalog: [], catalogTransientlyUnavailable: false, existingConnectionIds: {}, lifecycleFor: () => null }) } });
mock.module(new URL("./history/day-cut-client.tsx", import.meta.url).href, { exports: { DayCut: () => null } });
mock.module(new URL("./lib/owner-token.ts", import.meta.url).href, { exports: { referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init), getReferencePublicOrigin: async () => "https://console.example", ReferenceServerUnreachableError: class extends Error {} } });
mock.module(new URL("./lib/show-on-today.ts", import.meta.url).href, { exports: { readTodayKindChoices: async () => ({ hidden: [], state: "ready" }) } });
mock.module("@pdpp/operator-ui/explore/explore-data-assembler", { exports: { presentTimelineRecords: async () => [] } });
mock.module(new URL("./components/recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

const demo = import("./components/views/standing-demo-data.ts");
const model = import("./components/views/standing-view-model.ts");
const page = import("./page.tsx");
const HREFS = { addSource: "/sources/add", approval: (id: string) => `/a/${id}`, connect: "/connect", deployment: "/d", deploymentTokens: "/d/t", grant: (id: string) => `/apps/${id}`, grants: "/apps", source: (id: string) => `/sources/${id}`, sources: "/sources" };

async function standing(result: Awaited<ReturnType<Awaited<typeof page>["default"]>>) {
  const home = result.props.children.props.children;
  const fragment = await home.type(home.props);
  // The page body is the fragment's last child; notices such as the stay-on notice come before it.
  return fragment.props.children.at(-1);
}

async function install(quietCount: number) {
  const { buildDemoInputs } = await demo;
  const { buildHomeViewModel } = await model;
  const needing = buildHomeViewModel({ ...(buildDemoInputs("alarm", HREFS)), language: "en-US" }).needingSources;
  assert.ok(needing[0], "the alarm sample has a source that needs the person");
  const quiet = buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" }).dataSources;
  assert.ok(quiet[0], "the calm sample has a source that needs nothing");
  const fillers = Array.from({ length: quietCount }, (_, index) => ({ ...quiet[index % quiet.length]!.source, connection_id: `quiet-${index}` }));
  // The page reads the real clock; the demo's dates are fixed, and a need older than a week is folded out of Needs you.
  const justNow = new Date().toISOString();
  const demoSource = needing[0].source;
  const late = {
    ...demoSource,
    connection_id: "needs-you-last",
    last_run: demoSource.last_run && { ...demoSource.last_run, finished_at: justNow, last_at: justNow, started_at: justNow },
    owner_state: demoSource.owner_state && { ...demoSource.owner_state, evidence_as_of: justNow },
    scheduled_failure_streak: 0,
  };
  assert.equal(buildHomeViewModel({ ...{ ...buildDemoInputs("calm", HREFS), sourcePage: { hasMore: false, kind: "ok", sources: fillers } }, language: "en-US" }).needingSources.length, 0, "the fillers need nothing");
  installed = [...fillers, late];
  pagesRead = 0; requestedLimits = [];
  return { lateName: needing[0].name };
}

test("a source that needs you on the last page of the summary read is in Needs you, and the count is right", async () => {
  const { default: Page } = await page;
  const { lateName } = await install(250);
  const result: any = await Page({ searchParams: Promise.resolve({}) });
  const data = (await standing(result)).props.data;
  assert.equal(pagesRead, 3, "251 sources are 3 pages of 100: Home reads all of them");
  assert.ok(requestedLimits.every((limit) => limit === PAGE_LIMIT));
  assert.equal(data.needingSources.length, 1);
  assert.equal(data.needsVisible, true);
  assert.equal(data.needs[0]?.name, lateName);
  assert.equal(data.needs[0]?.source?.connection_id, "needs-you-last");
  assert.equal(data.dataSourceCount, "251", "the count is every source read, not the first page's length");
  assert.equal(data.partialSourceCount, null);
});

test("when the install is larger than Home's page cap, Home says it checked only part and never that nothing needs you", async () => {
  const { default: Page } = await page;
  await install(1100);
  const result: any = await Page({ searchParams: Promise.resolve({}) });
  const data = (await standing(result)).props.data;
  assert.equal(pagesRead, 10, "Home stops at its cap of 10 pages");
  assert.equal(data.partialSourceCount, 1000);
  assert.equal(data.dataSourceCount, null, "a count of a cut-short read is not stated");
});
