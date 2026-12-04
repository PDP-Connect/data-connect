// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
// Every test runs as a person who never skipped setup, which is what an owner who just opened Home is: the skip cookie hides the first-paint state under test. Only the test of the skip itself sets it.
let setupSkipped = false;
mock.module("next/headers", { exports: { cookies: async () => ({ get: (name: string) => name === "dc-setup-skipped" && setupSkipped ? { value: "1" } : undefined }) } });

// Each test sets what the server answers and which apps read stays open until `release()`.
let sources: unknown[] = [];
let appsGate: Promise<void> = Promise.resolve();
let appsFail = false;
let appAccessReads = 0;
let approvalReads = 0;
let appNames: string[] = [];
let sourceReadFails = false;
const list = () => ({ data: [], has_more: false });
const liveSource = {
  getDatasetSummary: async () => null,
  listTraces: async () => { await appsGate; return list(); },
  listPendingApprovals: async () => { approvalReads++; return list(); },
  listExploreTimeline: async () => ({ data: [], has_more: false }),
};
mock.module(new URL("./lib/data-source.ts", import.meta.url).href, { exports: { liveDashboardDataSource: liveSource } });
const refClient = {
  listAppAccess: async () => { appAccessReads++; await appsGate; if (appsFail) throw new Error("apps unavailable"); return list(); },
  listAppLastReads: async () => [],
  listOwnerIssuedClients: async () => list(),
};
mock.module(new URL("./lib/ref-client.ts", import.meta.url).href, { exports: refClient });
mock.module(new URL("./grants/load-apps.ts", import.meta.url).href, { exports: {
  loadApps: async (_demo: unknown, reads: { appAccess?: Promise<unknown>; approvals?: Promise<unknown> }) => {
    // Mirrors the real loadApps: it reads for itself only what the caller did not hand it.
    await (reads.appAccess ?? refClient.listAppAccess()); await (reads.approvals ?? liveSource.listPendingApprovals());
    return { apps: appNames.map((name) => ({ name, hrefId: name, clientIds: [name], state: "reading", lastRead: null, sourceAccess: [], sources: [] })) };
  },
} });
mock.module(new URL("./components/connector-summary-page.tsx", import.meta.url).href, { exports: {
  loadConnectorSummaryPage: async () => sourceReadFails ? { kind: "error", message: "Could not load this page." } : { kind: "ok", items: sources, hasMore: false },
} });
mock.module(new URL("./sources/add/add-source-catalog-read.ts", import.meta.url).href, { exports: { readAddSourceCatalog: async () => ({ catalog: [], catalogTransientlyUnavailable: false, existingConnectionIds: {}, lifecycleFor: () => null }) } });
mock.module(new URL("./history/day-cut-client.tsx", import.meta.url).href, { exports: { DayCut: () => null } });
mock.module(new URL("./lib/owner-token.ts", import.meta.url).href, { exports: { getReferencePublicOrigin: async () => "https://console.example", ReferenceServerUnreachableError: class extends Error {} } });
mock.module(new URL("./lib/show-on-today.ts", import.meta.url).href, { exports: { readTodayKindChoices: async () => ({ hidden: [], state: "ready" }) } });
mock.module("@pdpp/operator-ui/explore/explore-data-assembler", { exports: { presentTimelineRecords: async () => [] } });
mock.module(new URL("./components/recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

const demoInputs = import("./components/views/standing-demo-data.ts");
const HREFS = { addSource: "/sources/add", approval: (id: string) => `/a/${id}`, connect: "/connect", deployment: "/d", deploymentTokens: "/d/t", grant: (id: string) => `/grants/${id}`, grants: "/grants", source: (id: string) => `/sources/${id}`, sources: "/sources" };
const page = import("./page.tsx");

async function reset() {
  const { buildDemoInputs } = await demoInputs;
  sources = buildDemoInputs("calm", HREFS).sourcePage.sources;
  appsFail = false; appAccessReads = 0; approvalReads = 0; appNames = [];
  appsGate = Promise.resolve(); setupSkipped = false; sourceReadFails = false;
}
function gateApps() {
  let release!: () => void;
  appsGate = new Promise<void>((resolve) => { release = resolve; });
  return release;
}
// The Standing overview is the second child of the shell; its appsSlot is the Suspense around the Apps section.
function standing(result: any) { return result.props.children[1]; }
async function appsHtml(result: any) {
  const slot = standing(result).props.appsSlot;
  const section = slot.props.children;
  return renderToStaticMarkup(await section.type(section.props));
}

test("Home paints while the apps reads are still open, and the Apps place is held, not empty", async () => {
  const { default: Page } = await page;
  await reset();
  const release = gateApps();
  let settled = false;
  const pending = Page({ searchParams: Promise.resolve({}) }).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, true, "Home must not wait for the apps reads");
  const result = await pending;
  const slot = standing(result).props.appsSlot;
  assert.ok(slot, "the Apps section has its own render boundary");
  const fallback = renderToStaticMarkup(slot.props.fallback);
  assert.match(fallback, /aria-busy="true"/);
  assert.match(fallback, /rr-home-apps__pending/);
  assert.match(fallback, /Apps that can read your data/);
  assert.doesNotMatch(fallback, /No app can read your data yet/, "never says there are no apps while it is loading");
  release();
  await slot.props.children.props.apps;
});

test("the access list and the approvals are each read once for the whole of Home", async () => {
  const { default: Page } = await page;
  await reset();
  const result = await Page({ searchParams: Promise.resolve({}) });
  await appsHtml(result);
  assert.equal(appAccessReads, 1);
  assert.equal(approvalReads, 1);
});

test("when the apps reads arrive, the Apps section lists the apps", async () => {
  const { default: Page } = await page;
  await await reset(); appNames = ["Atlas"];
  const html = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  assert.match(html, /Atlas/);
});

test("a failed apps read says so in the Apps section and leaves the rest of Home alone", async () => {
  const { default: Page } = await page;
  await await reset(); appsFail = true;
  const result = await Page({ searchParams: Promise.resolve({}) });
  const overview = standing(result).props.data;
  assert.equal(overview.dataSourceError, false);
  assert.ok(overview.dataSources.length > 0, "data sources are still shown");
  const html = await appsHtml(result);
  assert.match(html, /Couldn’t check app access\./);
  assert.doesNotMatch(html, /No app can read your data yet/);
});

test("an install with no data source waits for the apps reads, since first run depends on them", async () => {
  const { default: Page } = await page;
  await await reset(); sources = []; appNames = ["Atlas"];
  const release = gateApps();
  let settled = false;
  const pending = Page({ searchParams: Promise.resolve({}) }).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "with no data source, what Home says depends on the apps reads");
  release();
  const result = await pending;
  assert.equal(standing(result).props.appsSlot, undefined);
  assert.equal(standing(result).props.data.firstRun, false, "an app exists, so this is not a first run");
});

test("each person's Home shows only that person's apps", async () => {
  const { default: Page } = await page;
  await await reset(); appNames = ["Ana's app"];
  const first = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  appNames = ["Ben's app"];
  const second = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  assert.match(first, /Ana&#x27;s app/);
  assert.doesNotMatch(first, /Ben/);
  assert.match(second, /Ben&#x27;s app/);
  assert.doesNotMatch(second, /Ana/);
});

const FILLED_LINK = /<a[^>]*class="[^"]*pdpp-btn(?![^"]*pdpp-btn--ghost)[^"]*"[^>]*>[^<]*<\/a>/g;

test("with sources and no apps, the Apps section's own call is the one primary button, to /connect", async () => {
  const { default: Page } = await page;
  await reset(); appNames = [];
  const html = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  const filled = html.match(FILLED_LINK) ?? [];
  assert.equal(filled.length, 1);
  assert.match(filled[0]!, /href="\/connect"/);
  assert.match(filled[0]!, />Connect your assistant</);
  assert.doesNotMatch(html, />Connect an app</, "the quiet link is replaced, not repeated");
});

/** Where a line of text sits in its section: the chain of tags and classes, and each step's index among its siblings. */
function placeOf(html: string, text: string): string {
  const { document } = new JSDOM(html).window;
  let node: Element | null = [...document.querySelectorAll("p")].find((p) => p.textContent === text) ?? null;
  assert.ok(node, `"${text}" is on the page`);
  const steps: string[] = [];
  while (node && node.tagName !== "SECTION") {
    steps.push(`${node.tagName}.${node.className}#${[...(node.parentElement?.children ?? [])].indexOf(node)}`);
    node = node.parentElement;
  }
  return steps.join(" < ");
}

test("with no apps, the sentence comes first and the primary button under it, in the place the loading line held", async () => {
  const { default: Page } = await page;
  await reset(); appNames = [];
  const result = await Page({ searchParams: Promise.resolve({}) });
  const html = await appsHtml(result);
  assert.ok(html.indexOf("No app can read your data yet.") < html.indexOf("Connect your assistant"), "sentence, then button");
  const heading = html.slice(0, html.indexOf("rr-g-group__body"));
  assert.doesNotMatch(heading, /Connect your assistant/, "the button is not in the heading row");
  assert.doesNotMatch(heading, />Connect an app</, "no quiet link in the heading row for the no-apps state");
  const fallback = renderToStaticMarkup(standing(result).props.appsSlot.props.fallback);
  assert.equal(placeOf(html, "No app can read your data yet."), placeOf(fallback, "Checking app access…"), "the line does not move when the answer arrives");
});

test("a person with apps sees no primary button in the Apps section", async () => {
  const { default: Page } = await page;
  await reset(); appNames = ["Atlas"];
  const html = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  assert.equal((html.match(FILLED_LINK) ?? []).length, 0);
  assert.match(html, />Connect an app</);
});

test("a failed apps read offers no primary button", async () => {
  const { default: Page } = await page;
  await reset(); appsFail = true;
  const html = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  assert.equal((html.match(FILLED_LINK) ?? []).length, 0);
});

// Home is the "Set up DataConnect" page only for a person with no data source: with one it is Today, apps or none.
async function homeBody(options: { apps: number; fail?: boolean }) {
  const { default: Page } = await page;
  await reset();
  appNames = Array.from({ length: options.apps }, (_, index) => `Assistant ${index}`);
  appsFail = options.fail === true;
  const result: any = await Page({ searchParams: Promise.resolve({}) });
  return { result, body: standing(result) };
}
async function homeSetupType() { return (await import("./components/views/home-setup.tsx")).HomeSetup; }
async function standingOverviewType() { return (await import("./components/views/standing-overview.tsx")).StandingOverview; }

test("a person with data sources and 44 apps sees Today, never Set up DataConnect", async () => {
  const { body } = await homeBody({ apps: 44 });
  assert.notEqual(body.type, await homeSetupType(), "Home showed the setup block to a person whose assistants already read their data");
  assert.equal(body.type, await standingOverviewType());
});

test("a person with data sources and no apps sees Today; the connect button waits in the Apps section until the read arrives", async () => {
  const { result, body } = await homeBody({ apps: 0 });
  assert.notEqual(body.type, await homeSetupType());
  const html = await appsHtml(result);
  assert.match(html, /No app can read your data yet\./);
  assert.match(html, /href="\/connect"[^>]*>Connect your assistant</);
});

test("while the apps read is pending, a person with data sources sees Today and only the Apps section's reserved space", async () => {
  const { default: Page } = await page;
  await reset(); appNames = ["Atlas"];
  const release = gateApps();
  const result = await Page({ searchParams: Promise.resolve({}) });
  try {
    const body = standing(result);
    assert.notEqual(body.type, await homeSetupType());
    const pending = renderToStaticMarkup(body.props.appsSlot.props.fallback);
    assert.match(pending, /Checking app access…/);
    assert.doesNotMatch(pending, /No app can read your data yet|Connect your assistant/);
  } finally { release(); }
});

test("a failed apps read, for a person with data sources, is Today with the couldn't-read line", async () => {
  const { result, body } = await homeBody({ apps: 0, fail: true });
  assert.notEqual(body.type, await homeSetupType());
  assert.match(await appsHtml(result), /Couldn’t check app access\./);
});

test("with no data source the setup page still shows, with the apps read first", async () => {
  const { default: Page } = await page;
  await reset(); sources = [];
  const result: any = await Page({ searchParams: Promise.resolve({}) });
  assert.equal(standing(result).type, await homeSetupType());
});

test("a person with no data source who skipped setup sees Today with the add-source action", async () => {
  const { default: Page } = await page;
  await reset(); setupSkipped = true; sources = [];
  const result: any = await Page({ searchParams: Promise.resolve({}) });
  assert.equal(standing(result).type, await standingOverviewType());
  assert.equal(standing(result).props.data.firstRun || standing(result).props.data.noSources, true);
});

test("a failed data source read shows Today and the source error without waiting for the slow apps read", async () => {
  const { default: Page } = await page;
  await reset(); sourceReadFails = true; appNames = ["Atlas"];
  const release = gateApps();
  let settled = false;
  const pending = Page({ searchParams: Promise.resolve({}) }).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(settled, true, "the source error waited for the apps reads");
    const body = standing(await pending);
    assert.equal(body.type, await standingOverviewType());
    assert.ok(body.props.appsSlot, "the Apps section streams after the first paint");
    assert.equal(body.props.data.dataSourceError, true);
    // The part of Today that is ready: its heading and the source error, with the streamed parts left out.
    const html = renderToStaticMarkup(React.createElement(body.type, { ...body.props, appsSlot: undefined, recordsSlot: undefined }));
    assert.match(html, /Today/);
    assert.match(html, /Couldn’t load data sources\./);
  } finally { release(); }
});
