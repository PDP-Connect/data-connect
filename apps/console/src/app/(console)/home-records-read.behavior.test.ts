// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
mock.module(new URL("./settings/admin-page-guard.ts", import.meta.url).href, { exports: { readIsInvitedPerson: async () => false } });
let offsetCookie: string | undefined;
mock.module("next/headers", { exports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: (name: string) => name === "dc-day-offset" && offsetCookie !== undefined ? { value: offsetCookie } : undefined }) } });
let blocked = "";
let gate = Promise.resolve();
let timelineCalls = 0;
let presentations = 0;
let timelineFails = false;
let timelineEmpty = false;
let placeholderRows = 8;
const list = () => ({ data: [], has_more: false });
mock.module(new URL("./lib/data-source.ts", import.meta.url).href, { exports: { liveDashboardDataSource: {
  getDatasetSummary: async () => { if (blocked === "summary") await gate; return null; },
  listTraces: async () => list(), listPendingApprovals: async () => list(),
  listExploreTimeline: async (options: { limit: number }) => {
    timelineCalls++; assert.equal(options.limit, 33);
    if (blocked === "records") await gate;
    if (timelineFails) throw new Error("timeline unavailable");
    return { data: timelineEmpty ? [] : [{ record_id: "record-1" }], has_more: false };
  },
} } });
mock.module(new URL("./lib/ref-client.ts", import.meta.url).href, { exports: { listAppAccess: async () => list(), listAppLastReads: async () => [], listOwnerIssuedClients: async () => list() } });
mock.module(new URL("./apps/load-apps.ts", import.meta.url).href, { exports: { loadApps: async () => ({ apps: [] }) } });
mock.module(new URL("./components/connector-summary-page.tsx", import.meta.url).href, { exports: {
  loadConnectorSummaryPage: async () => { if (blocked === "sources") await gate; return { kind: "ok", items: [{ connection_id: "account-1" }], hasMore: false }; },
} });
mock.module(new URL("./sources/add/add-source-catalog-read.ts", import.meta.url).href, { exports: { readAddSourceCatalog: async () => { if (blocked === "catalog") { await gate; } return { catalog: [], catalogTransientlyUnavailable: false, existingConnectionIds: {}, lifecycleFor: () => null }; } } });
mock.module(new URL("./history/day-cut-client.tsx", import.meta.url).href, { exports: { DayCut: () => null } });
mock.module(new URL("./lib/owner-token.ts", import.meta.url).href, { exports: { referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init), getReferencePublicOrigin: async () => "https://console.example", ReferenceServerUnreachableError: class extends Error {} } });
mock.module(new URL("./lib/show-on-today.ts", import.meta.url).href, { exports: { readTodayKindChoices: async () => ({ hidden: [], state: "ready" }) } });
mock.module(new URL("./components/views/standing-view-model.ts", import.meta.url).href, { exports: {
  buildHomeViewModel: () => ({ firstRun: false, noSources: false, activeTokenCount: 1, recordPlaceholderRows: placeholderRows, dataSourceError: false, appError: false, summaryError: false }),
  homeHasVisibleSource: (sources: readonly unknown[]) => sources.length > 0,
  homeAppGroups: (reads: { projectedApps?: unknown[] }) => reads.projectedApps ?? [],
  homeActivityApps: (reads: { projectedApps?: unknown[] }) => reads.projectedApps ?? [],
} });
mock.module("@pdpp/operator-ui/explore/explore-data-assembler", { exports: {
  presentTimelineRecords: async (_rows: unknown[], sources: { connection_id: string }[]) => { presentations++; if (blocked === "presentation") await gate; assert.equal(sources[0]?.connection_id, "account-1"); return _rows.length ? [{ recordId: "record-1", connectorId: "steam", connectionId: "account-1", stream: "owned_games", displayAt: "2026-11-29T12:00:00Z", emittedAt: "2026-11-29T12:00:00Z", displayIsSemantic: false, feedRole: "row", preview: { author: "Practice author" } }] : []; },
} });
mock.module(new URL("./components/views/standing-overview.tsx", import.meta.url).href, { exports: { StandingOverview: ({ records = [], recordsFailed, recordsSlot }: { records?: unknown[]; recordsFailed: boolean; recordsSlot?: React.ReactNode }) => React.createElement("div", { "data-records": records.length, "data-failed": recordsFailed }, recordsSlot) } });
mock.module(new URL("./components/views/home-setup.tsx", import.meta.url).href, { exports: { HomeSetup: () => React.createElement("p", null, "Setup") } });
mock.module(new URL("./components/recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
async function homeOverview(result: Awaited<ReturnType<Awaited<typeof page>["default"]>>) {
  const home = result.props.children.props.children;
  const fragment = await home.type(home.props);
  // The page body is the fragment's last child; notices such as the stay-on notice come before it.
  return fragment.props.children.at(-1);
}

async function recordsHtml(result: Parameters<typeof homeOverview>[0]) {
  const overview = await homeOverview(result);
  const slot = overview.props.recordsSlot;
  if (!slot) return renderToStaticMarkup(result);
  const region = slot.props.children.props.children;
  const records = await region.type(region.props);
  return renderToStaticMarkup(await records.type(records.props));
}
const page = import("./page.tsx");
for (const delayed of ["summary", "sources"]) {
  test(`Home starts one newest-records read while ${delayed} is pending`, async () => {
    const { default: Page } = await page;
    blocked = delayed; timelineCalls = 0; presentations = 0; timelineFails = false;
    let release!: () => void;
    gate = new Promise<void>(resolve => { release = resolve; });
    const pending = Page({ searchParams: Promise.resolve({}) });
    let result!: Awaited<ReturnType<typeof Page>>;
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(timelineCalls, 1, "the independent record query must start before the standing read finishes");
      assert.equal(presentations, 0, "record labels still wait for the source list");
    } finally { release(); result = await pending; }
    const html = await recordsHtml(result);
    assert.equal(timelineCalls, 1);
    assert.equal(presentations, 1);
    assert.match(html, /href="\/data-sources\/account-1\/owned_games\/record-1"/);
  });
}
test("fictional Home demos never read live newest records", async () => {
  const { default: Page } = await page;
  blocked = ""; timelineCalls = 0; presentations = 0;
  const previous = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: "development" });
  try {
    await Page({ searchParams: Promise.resolve({ demo: "calm" }) });
    assert.equal(timelineCalls, 0);
    assert.equal(presentations, 0);
  } finally { if (previous === undefined) Reflect.deleteProperty(process.env, "NODE_ENV"); else Object.assign(process.env, { NODE_ENV: previous }); }
});
test("a failed newest-records read keeps the existing unavailable result", async () => {
  const { default: Page } = await page;
  blocked = ""; timelineCalls = 0; presentations = 0; timelineFails = true;
  try {
    const html = await recordsHtml(await Page({ searchParams: Promise.resolve({}) }));
    assert.equal(timelineCalls, 1);
    assert.equal(presentations, 0);
    assert.match(html, /Couldn’t load new records\./);
    assert.match(html, /Try again/);
  } finally { timelineFails = false; }
});

test("Home returns its standing sections while newest records remain pending", async () => {
  const { default: Page } = await page;
  blocked = "records"; timelineCalls = 0; presentations = 0; timelineFails = false;
  let release!: () => void;
  gate = new Promise<void>(resolve => { release = resolve; });
  let settled = false;
  const pending = Page({ searchParams: Promise.resolve({}) }).then(value => { settled = true; return value; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, true, "standing Home must render before the timeline resolves");
    const result = await pending;
    const standing = await homeOverview(result);
    assert.ok(standing.props.recordsSlot, "the timeline has its own render boundary");
    assert.match(renderToStaticMarkup(standing.props.recordsSlot.props.children.props.fallback), /aria-busy="true"/);
    assert.equal(presentations, 0);
    assert.match(renderToStaticMarkup(standing.props.recordsSlot.props.children.props.fallback), /class="rr-home-records__pending"/);
  } finally { release(); await pending; blocked = ""; }
});

test("an empty newest-records read renders the real empty copy", async () => {
  const { default: Page } = await page;
  blocked = ""; timelineFails = false; timelineEmpty = true;
  try {
    const html = await recordsHtml(await Page({ searchParams: Promise.resolve({}) }));
    assert.match(html, /Your newest records will appear here\./);
    assert.doesNotMatch(html, /Couldn’t load new records/);
  } finally { timelineEmpty = false; }
});

for (const count of [0, 3]) {
  test(`pending Home uses ${count} known rows without waiting for records`, async () => {
    const { default: Page } = await page;
    placeholderRows = count; blocked = "records"; timelineFails = count === 0;
    let release!: () => void;
    gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const result = await Page({ searchParams: Promise.resolve({}) });
      const fallback = (await homeOverview(result)).props.recordsSlot.props.children.props.fallback;
      if (count === 0) {
        const html = renderToStaticMarkup(fallback);
        assert.doesNotMatch(html, /class="rr-home-records__pending"/);
        assert.match(html, /Loading recent records/);
        assert.doesNotMatch(html, /Your newest records will appear here/);
        release();
        assert.match(await recordsHtml(result), /Couldn’t load new records/);
      } else assert.match(renderToStaticMarkup(fallback), /--home-record-rows:3/);
    } finally { release(); placeholderRows = 8; blocked = ""; timelineFails = false; }
  });
}

test("the first Home response shows relative time until the browser reports its offset", async (t) => {
  const { default: Page } = await page;
  const previousTimezone = process.env.TZ;
  process.env.TZ = "UTC";
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-29T12:46:00Z") });
  t.after(() => {
    offsetCookie = undefined;
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  });
  assert.equal(new Date().getTimezoneOffset(), 0);
  const render = async () => recordsHtml(await Page({ searchParams: Promise.resolve({}) }));
  const first = await render();
  assert.match(first, /New in your data/);
  assert.match(first, /46 minutes ago/);
  assert.match(first, /Practice author/);
  assert.doesNotMatch(first, /rr-g-record-day|12:00/);

  offsetCookie = "-360";
  const local = await render();
  assert.match(local, /rr-g-record-day">Today</);
  assert.match(local, /6:00\sAM/);
  assert.match(local, /Practice author/);
  assert.doesNotMatch(local, /46 minutes ago|12:00/);
});

type AsyncSlot = React.ReactElement<Record<string, unknown>, (props: Record<string, unknown>) => Promise<React.ReactElement>>;

async function activityText(overview: React.ReactElement<{ activitySlot: React.ReactElement<{ children: AsyncSlot }> }>) {
  const slot = overview.props.activitySlot.props.children;
  return renderToStaticMarkup(await slot.type(slot.props));
}

test("the subtitle counts today's records from the one newest-records read, and waits in its own boundary", async (t) => {
  const { default: Page } = await page;
  const previousTimezone = process.env.TZ;
  process.env.TZ = "UTC";
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-29T12:46:00Z") });
  t.after(() => {
    offsetCookie = undefined; blocked = "";
    if (previousTimezone === undefined) delete process.env.TZ; else process.env.TZ = previousTimezone;
  });
  blocked = ""; timelineCalls = 0; presentations = 0;
  offsetCookie = "0";
  const overview = await homeOverview(await Page({ searchParams: Promise.resolve({}) }));
  assert.equal(await activityText(overview), "1 new record today from 1 data source.");
  const region = overview.props.recordsSlot.props.children.props.children;
  const records = await region.type(region.props);
  assert.match(renderToStaticMarkup(await records.type(records.props)), /Practice author/, "the records section shows the record");
  assert.equal(timelineCalls, 1, "the subtitle and the records section share one read");
  assert.equal(presentations, 1, "and one presentation of it");
  // Until the browser reports its day, "today" is not known: no count is claimed.
  offsetCookie = undefined;
  assert.equal(await activityText(await homeOverview(await Page({ searchParams: Promise.resolve({}) }))), "");
});

test("a slow newest-records read holds only the subtitle's own line, not Home", async () => {
  const { default: Page } = await page;
  blocked = "records"; timelineCalls = 0; presentations = 0; timelineFails = false;
  let release!: () => void;
  gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const result = await Page({ searchParams: Promise.resolve({}) });
    const slot = (await homeOverview(result)).props.activitySlot;
    assert.match(renderToStaticMarkup(slot.props.fallback), /aria-busy="true"[^>]*>Checking recent activity…/);
  } finally { release(); blocked = ""; }
});

test("Home returns while the offered-source catalog is pending", async () => {
  const { default: Page } = await page;
  blocked = "catalog";
  let release!: () => void;
  gate = new Promise<void>(resolve => { release = resolve; });
  let settled = false;
  const pending = Page({ searchParams: Promise.resolve({}) }).then(value => { settled = true; return value; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, true, "Home must not await the optional catalog");
  } finally { release(); await pending; blocked = ""; }
});
