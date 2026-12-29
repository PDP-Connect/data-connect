// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
// Whether the signed-in person was invited to this server; only setup words read it.
let invited = false;
let roleReadFails = false;
mock.module(new URL("./settings/admin-page-guard.ts", import.meta.url).href, { exports: { readIsInvitedPerson: async () => {
  if (roleReadFails) throw new Error("role read failed");
  return invited;
} } });
// Every test runs as a person who never skipped setup, which is what an owner who just opened Home is: the skip cookie hides the first-paint state under test. Only the test of the skip itself sets it.
let setupSkipped = false;
mock.module("next/headers", { exports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: (name: string) => name === "dc-setup-skipped" && setupSkipped ? { value: "1" } : undefined }) } });

// What the server lists as full access: the scripts' own clients, and every live key. Null: the key list could not be read.
let fullClients: unknown[] = [];
let fullKeys: unknown[] | null = [];
mock.module(new URL("./settings/owner-sessions-data.ts", import.meta.url).href, { exports: {
  loadOwnerSessionInventory: async () => {
    if (fullKeys === null) throw new Error("key list unavailable");
    return { enabled: true, isAdmin: true, sessions: [], bearers: fullKeys };
  },
  personMayChangeInstall: async () => false,
} });

// Each test sets what the server answers and which apps read stays open until `release()`.
let sources: unknown[] = [];
let appsGate: Promise<void> = Promise.resolve();
let appsFail = false;
let appAccessReads = 0;
let approvalReads = 0;
let appNames: string[] = [];
let sourceReadFails = false;
let summaryGate: Promise<void> = Promise.resolve();
let summaryFail = false;
let summaryReads = 0;
let markSummaryStarted = () => {};
let todayChoicesGate: Promise<void> = Promise.resolve();
let todayChoicesFail = false;
const list = () => ({ data: [], has_more: false });
const liveSource = {
  getDatasetSummary: async () => {
    summaryReads++;
    markSummaryStarted();
    await summaryGate;
    if (summaryFail) throw new Error("summary unavailable");
    return null;
  },
  listTraces: async () => { await appsGate; return list(); },
  listPendingApprovals: async () => { approvalReads++; return list(); },
  listExploreTimeline: async () => ({ data: [], has_more: false }),
};
mock.module(new URL("./lib/data-source.ts", import.meta.url).href, { exports: { liveDashboardDataSource: liveSource } });
const refClient = {
  listAppAccess: async () => { appAccessReads++; await appsGate; if (appsFail) throw new Error("apps unavailable"); return list(); },
  listAppLastReads: async () => [],
  listOwnerIssuedClients: async () => ({ ...list(), data: fullClients }),
};
mock.module(new URL("./lib/ref-client.ts", import.meta.url).href, { exports: refClient });
mock.module(new URL("./apps/load-apps.ts", import.meta.url).href, { exports: {
  loadApps: async (_demo: unknown, reads: { appAccess?: Promise<unknown>; approvals?: Promise<unknown> }) => {
    // Mirrors the real loadApps: it reads for itself only what the caller did not hand it.
    await (reads.appAccess ?? refClient.listAppAccess()); await (reads.approvals ?? liveSource.listPendingApprovals());
    return { apps: appNames.map((name) => ({ name, hrefId: name, clientIds: [name], state: "reading", lastRead: null, sourceAccess: [], sources: [] })) };
  },
} });
mock.module(new URL("./components/connector-summary-page.tsx", import.meta.url).href, { exports: {
  loadConnectorSummaryPage: async () => sourceReadFails ? { kind: "error", message: "Could not load this page." } : { kind: "ok", items: sources, hasMore: false },
} });
mock.module(new URL("./sources/add/add-source-catalog-read.ts", import.meta.url).href, { exports: { readAddSourceCatalog: async () => ({ catalog: addCatalog, catalogTransientlyUnavailable: false, existingConnectionIds: {}, lifecycleFor: addLifecycle }) } });
mock.module(new URL("./history/day-cut-client.tsx", import.meta.url).href, { exports: { DayCut: () => null } });
mock.module(new URL("./lib/owner-token.ts", import.meta.url).href, { exports: { referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init), getReferencePublicOrigin: async () => "https://console.example", ReferenceServerUnreachableError: class extends Error {} } });
mock.module(new URL("./lib/show-on-today.ts", import.meta.url).href, { exports: { readTodayKindChoices: async () => { await todayChoicesGate; return todayChoicesFail ? { state: "unavailable" } : { hidden: [], state: "ready" }; } } });
mock.module("@pdpp/operator-ui/explore/explore-data-assembler", { exports: { presentTimelineRecords: async () => [] } });
mock.module(new URL("./components/recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

let addCatalog: readonly unknown[] = [];
let addLifecycle: (entry: { connectorKey: string }) => unknown = () => null;
const demoInputs = import("./components/views/standing-demo-data.ts");
const HREFS = { addSource: "/sources/add", approval: (id: string) => `/a/${id}`, connect: "/connect", deployment: "/d", deploymentTokens: "/d/t", grant: (id: string) => `/apps/${id}`, grants: "/apps", source: (id: string) => `/sources/${id}`, sources: "/sources" };
const page = import("./page.tsx");

async function reset() {
  fullClients = [];
  fullKeys = [];
  const { buildDemoInputs } = await demoInputs;
  sources = buildDemoInputs("calm", HREFS).sourcePage.sources;
  appsFail = false; appAccessReads = 0; approvalReads = 0; appNames = [];
  appsGate = Promise.resolve(); summaryGate = Promise.resolve(); todayChoicesGate = Promise.resolve(); setupSkipped = false; sourceReadFails = false; invited = false; roleReadFails = false;
  todayChoicesFail = false;
  summaryFail = false;
  summaryReads = 0;
  markSummaryStarted = () => {};
}
function gateSummary() {
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markSummaryStarted = resolve; });
  summaryGate = new Promise<void>((resolve) => { release = resolve; });
  const waitForStart = () => Promise.race([
    started,
    new Promise<never>((_resolve, reject) => setImmediate(() => reject(new Error("the summary read never started")))),
  ]);
  return { release, waitForStart };
}
function gateTodayChoices() {
  let release!: () => void;
  todayChoicesGate = new Promise<void>((resolve) => { release = resolve; });
  return release;
}
function gateApps() {
  let release!: () => void;
  appsGate = new Promise<void>((resolve) => { release = resolve; });
  return release;
}
// Resolve Home's server boundary and return its overview or setup page.
async function standing(result: Awaited<ReturnType<Awaited<typeof page>["default"]>>) {
  const suspense = result.props.children;
  const home = suspense.props.children;
  const fragment = await home.type(home.props);
  const children = fragment.props.children;
  // The page body is the fragment's last child; notices such as the stay-on notice come before it.
  return Array.isArray(children) ? children.at(-1) : children;
}
async function appsHtml(result: Parameters<typeof standing>[0]) {
  const slot = (await standing(result)).props.appsSlot;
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
  const slot = (await standing(result)).props.appsSlot;
  assert.ok(slot, "the Apps section has its own render boundary");
  const fallback = renderToStaticMarkup(slot.props.fallback);
  assert.match(fallback, /aria-busy="true"/);
  assert.match(fallback, /rr-home-apps__pending/);
  assert.match(fallback, /Apps that can read your data/);
  assert.doesNotMatch(fallback, /No app can read your data yet/, "never says there are no apps while it is loading");
  release();
  await slot.props.children.props.apps;
});

test("Home returns its heading and labelled reserved regions before the summary read finishes", async () => {
  const { default: Page } = await page;
  await reset();
  const { release, waitForStart } = gateSummary();
  let settled = false;
  const pending = Page({ searchParams: Promise.resolve({}) }).then((value) => { settled = true; return value; });
  try {
    await waitForStart();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, true, "the Home shell must paint while the summary read is pending");
    const html = renderToStaticMarkup(await pending);
    assert.match(html, /<h1[^>]*>Home</);
    assert.match(html, /Needs you/);
    assert.match(html, /Data sources/);
    assert.match(html, /Apps that can read your data/);
    assert.match(html, /id="home-pending"/);
    assert.match(html, /Checking today’s overview…/);
    assert.doesNotMatch(html, /No app can read your data yet|Set up DataConnect/);
  } finally {
    release();
  }
  assert.match(await appsHtml(await pending), /No app can read your data yet/);
  assert.equal(summaryReads, 1);
});

test("known source and app rows do not wait for the dataset summary", async () => {
  const { default: Page } = await page;
  for (const fail of [false, true]) {
    await reset();
    const { buildDemoInputs } = await demoInputs;
    const named = buildDemoInputs("calm", HREFS).sourcePage.sources.find((source) => source.display_name === "Spotify");
    assert.ok(named);
    sources = [{ ...named, total_records_state: "unknown", stream_records: [] }]; appNames = ["Atlas"];
    summaryFail = fail;
    const { release, waitForStart } = gateSummary();
    const result = await Page({ searchParams: Promise.resolve({}) });
    const pending = standing(result);
    let settled = false;
    void pending.then(() => { settled = true; }, () => {});
    try {
      await waitForStart();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(summaryReads, 1);
      assert.equal(approvalReads, 1);
      assert.equal(appAccessReads, 1);
      assert.equal(settled, true, "known Home rows waited for dataset summary");
      const body = await pending;
      assert.equal(body.type, await standingOverviewType());
      const apps = body.props.appsSlot.props.children;
      const appsContent = await apps.type(apps.props);
      const summarySlot = body.props.summarySlot;
      assert.ok(summarySlot, "the summary has its own render boundary");
      const before = renderToStaticMarkup(React.createElement(body.type, {
        ...body.props, appsSlot: appsContent, summarySlot: summarySlot.props.fallback, recordsSlot: null,
      }));
      assert.match(before, /Spotify/);
      assert.doesNotMatch(before, /1 data source[ <·]/);
      assert.match(before, /Atlas/);
      assert.doesNotMatch(before, /Set up DataConnect|No app can read your data yet|No data sources yet|Couldn.t load the Home summary/);
      const feedback = summarySlot.props.children;
      release();
      const summaryContent = await feedback.type(feedback.props);
      const after = renderToStaticMarkup(React.createElement(body.type, {
        ...body.props, appsSlot: appsContent, summarySlot: summaryContent, recordsSlot: null,
      }));
      assert.match(after, /Spotify/);
      assert.match(after, /Atlas/);
      if (fail) {
        assert.match(after, /<p class="rr-g-second">Couldn’t update this page\. <a[^>]*>Try again<\/a><\/p>/);
        assert.doesNotMatch(after, /Couldn’t load the Home summary/);
        assert.match(after, /href="\/"[^>]*>Try again/);
      } else {
        assert.doesNotMatch(after, /Couldn’t load the Home summary/);
      }
      assert.equal(summaryReads, 1);
    } finally {
      release();
      await pending.catch(() => {});
    }
  }
});

test("a page containing only hidden setup attempts still waits for the summary", async () => {
  const { default: Page } = await page;
  await reset();
  const { buildDemoInputs } = await demoInputs;
  const source = buildDemoInputs("calm", HREFS).sourcePage.sources[0]!;
  const hidden = { ...source, revoked_at: "2026-11-24T00:00:00Z", source_visibility: "setup_failed" as const };
  sources = [hidden];
  const { release, waitForStart } = gateSummary();
  let settled = false;
  const pending = standing(await Page({ searchParams: Promise.resolve({}) }));
  void pending.then(() => { settled = true; }, () => {});
  try {
    await waitForStart();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(summaryReads, 1);
    assert.equal(settled, false);
  } finally {
    release();
    await pending.catch(() => {});
  }
  assert.equal((await pending).type, await homeSetupType());
});

test("a setup source keeps the same visibility while the summary is held", async (t) => {
  const { default: Page } = await page;
  await reset();
  const { buildDemoInputs } = await demoInputs;
  const source = buildDemoInputs("calm", HREFS).sourcePage.sources[0]!;
  assert.ok(source.owner_state);
  const observedAt = Date.parse("2026-11-24T12:00:00Z");
  const expiresAt = observedAt + 1_000;
  t.mock.timers.enable({ apis: ["Date"], now: observedAt });
  sources = [{
    ...source,
    connection_health: {
      ...source.connection_health,
      conditions: [{ type: "CredentialsValid", status: "true", current: true, expires_at: new Date(expiresAt).toISOString() }],
    },
    last_run: null,
    last_successful_run: null,
    owner_state: { ...source.owner_state, resolver: "setup_in_progress" },
    stream_records: [],
    total_records: 0,
    total_records_state: "known_zero",
  }];
  const { release, waitForStart } = gateSummary();
  try {
    const result = await Page({ searchParams: Promise.resolve({}) });
    await waitForStart();
    const home = result.props.children.props.children;
    const context = await home.props.contextRead;
    assert.ok(context.summaryRead, "the source has valid credentials when Home observes it");
    t.mock.timers.setTime(expiresAt + 1);
    const body = await standing(result);
    assert.equal(body.type, await standingOverviewType(), "Home showed setup after rechecking the source at a different time");
    assert.ok(body.props.summarySlot, "the summary remains pending");
  } finally {
    release();
  }
});

test("Apps fills while the Home records region waits for its own choices read", async () => {
  const { default: Page } = await page;
  await reset(); appNames = ["Atlas"];
  const release = gateTodayChoices();
  let choices: Promise<unknown> | undefined;
  try {
    const result = await Page({ searchParams: Promise.resolve({}) });
    const body = await standing(result);
    assert.ok(body.props.recordsSlot, "records stay pending while the choices for Home are unread");
    const recordsRegion = body.props.recordsSlot.props.children.props.children;
    let choicesSettled = false;
    choices = recordsRegion.type(recordsRegion.props).then((value: unknown) => { choicesSettled = true; return value; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(choicesSettled, false, "the preferences read reached its held response");
    const apps = body.props.appsSlot.props.children.props.apps;
    await apps;
    const appsSection = body.props.appsSlot.props.children;
    const appsMarkup = renderToStaticMarkup(await appsSection.type(appsSection.props));
    assert.match(appsMarkup, /Atlas/, "Apps renders while the read of the choices for Home is still held");
    assert.equal(choicesSettled, false);
    const fallback = renderToStaticMarkup(body.props.recordsSlot.props.children.props.fallback);
    assert.match(fallback, /New in your data/);
    assert.match(fallback, /aria-busy="true"/);
    assert.doesNotMatch(fallback, /Your newest records will appear here\./);
    assert.doesNotMatch(fallback, /Nothing new to show today\./);
  } finally {
    release();
  }
  await choices;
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
  const overview = (await standing(result)).props.data;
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
  const result = await Page({ searchParams: Promise.resolve({}) });
  let settled = false;
  const pending = standing(result).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "with no data source, what Home says depends on the apps reads");
  release();
  const body = await pending;
  assert.equal(body.props.appsSlot, undefined);
  assert.equal(body.props.data.firstRun, false, "an app exists, so this is not a first run");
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

// A filled button: the pdpp-btn token without the ghost variant (an outlined Try again is not a primary button).
const FILLED_LINK = /<a[^>]*class="(?![^"]*pdpp-btn--ghost)[^"]*\bpdpp-btn\b(?!-)[^"]*"[^>]*>[^<]*<\/a>/g;

test("with sources and no apps, the Apps section's own call is the one primary button, to /connect", async () => {
  const { default: Page } = await page;
  await reset(); appNames = [];
  const html = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  const filled = html.match(FILLED_LINK) ?? [];
  assert.equal(filled.length, 1);
  assert.match(filled[0]!, /href="\/connect"/);
  assert.match(filled[0]!, />Connect an app</);
  assert.equal(html.match(/>Connect an app</g)?.length, 1, "the quiet link is replaced, not repeated");
});

/** Where a line of text sits in its section: the chain of tags and classes, and each step's index among its siblings. */
function placeOf(html: string, text: string): string {
  const { document } = new JSDOM(html).window;
  // Compare where the pending content sits, ignoring the timed fallback around it.
  for (const wrapper of document.querySelectorAll(".rr-g-bounded-loading")) {
    wrapper.replaceWith(...(wrapper.querySelector(".rr-g-bounded-loading__pending")?.childNodes ?? []));
  }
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
  assert.ok(html.indexOf("No app can read your data yet.") < html.indexOf("Connect an app"), "sentence, then button");
  const heading = html.slice(0, html.indexOf("rr-g-group__body"));
  assert.doesNotMatch(heading, /Connect an app/, "the button is not in the heading row");
  assert.doesNotMatch(heading, />Connect an app</, "no quiet link in the heading row for the no-apps state");
  const fallback = renderToStaticMarkup((await standing(result)).props.appsSlot.props.fallback);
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

// Home is the "Set up DataConnect" page only for a person with no data source: with one it is the usual page, apps or none.
async function homeBody(options: { apps: number; fail?: boolean }) {
  const { default: Page } = await page;
  await reset();
  appNames = Array.from({ length: options.apps }, (_, index) => `Assistant ${index}`);
  appsFail = options.fail === true;
  const result = await Page({ searchParams: Promise.resolve({}) });
  return { result, body: await standing(result) };
}
async function homeSetupType() { return (await import("./components/views/home-setup.tsx")).HomeSetup; }
async function standingOverviewType() { return (await import("./components/views/standing-overview.tsx")).StandingOverview; }

test("a person with data sources and 44 apps sees Home, never Set up DataConnect", async () => {
  const { body } = await homeBody({ apps: 44 });
  assert.notEqual(body.type, await homeSetupType(), "Home showed the setup block to a person whose assistants already read their data");
  assert.equal(body.type, await standingOverviewType());
});

test("a person with data sources and no apps sees Home; the connect button waits in the Apps section until the read arrives", async () => {
  const { result, body } = await homeBody({ apps: 0 });
  assert.notEqual(body.type, await homeSetupType());
  const html = await appsHtml(result);
  assert.match(html, /No app can read your data yet\./);
  assert.match(html, /href="\/connect"[^>]*>Connect an app</);
});

test("while the apps read is pending, a person with data sources sees Home and only the Apps section's reserved space", async () => {
  const { default: Page } = await page;
  await reset(); appNames = ["Atlas"];
  const release = gateApps();
  const result = await Page({ searchParams: Promise.resolve({}) });
  try {
    const body = await standing(result);
    assert.notEqual(body.type, await homeSetupType());
    const pending = renderToStaticMarkup(body.props.appsSlot.props.fallback);
    assert.match(pending, /Checking app access…/);
    assert.doesNotMatch(pending, /No app can read your data yet/);
    assert.doesNotMatch(pending, /class="pdpp-btn[^"]*"[^>]*>Connect an app</, "no button until the answer arrives");
  } finally { release(); }
});

test("a failed apps read, for a person with data sources, is Home with the couldn't-read line", async () => {
  const { result, body } = await homeBody({ apps: 0, fail: true });
  assert.notEqual(body.type, await homeSetupType());
  assert.match(await appsHtml(result), /Couldn’t check app access\./);
});

test("with no data source the setup page still shows, with the apps read first", async () => {
  const { default: Page } = await page;
  await reset(); sources = [];
  const result = await Page({ searchParams: Promise.resolve({}) });
  assert.equal((await standing(result)).type, await homeSetupType());
});

test("the setup page shows the marks of data sources that Add offers, and of no other", async () => {
  const { amazon, claudeCode, installed, ynab } = await import("./sources/add/add-flow-fixtures.ts");
  const { default: Page } = await page;
  await reset(); sources = [];
  addCatalog = [{ ...amazon, publicTier: "supported" }, { ...ynab, publicTier: "development" }, { ...claudeCode, publicTier: "supported" }];
  addLifecycle = (entry) => installed(entry.connectorKey);
  try {
    const setup = await standing(await Page({ searchParams: Promise.resolve({}) }));
    const slot = setup.props.offeredSourcesSlot.props.children;
    const marks = (await slot.type(slot.props)).props.children as { props: { connectorId: string } }[];
    assert.deepEqual(marks.map((mark) => mark.props.connectorId).sort(), [amazon.connectorKey, claudeCode.connectorKey].sort());
  } finally { addCatalog = []; addLifecycle = () => null; }
});

test("the setup page is told whether the person was invited to this server", async () => {
  const { default: Page } = await page;
  for (const asInvited of [false, true]) {
    await reset(); sources = []; invited = asInvited;
    const setup = await standing(await Page({ searchParams: Promise.resolve({}) }));
    assert.equal(setup.type, await homeSetupType());
    assert.equal(setup.props.invited, asInvited);
  }
});

test("when the role read fails, Home gives the error page: never the setup words for an invited person, never an administrator's", async () => {
  const { default: Page } = await page;
  await reset(); sources = []; roleReadFails = true;
  await assert.rejects(standing(await Page({ searchParams: Promise.resolve({}) })), /role read failed/);
});

test("a person with no data source who skipped setup sees Home with the add-source action", async () => {
  const { default: Page } = await page;
  await reset(); setupSkipped = true; sources = [];
  const result = await Page({ searchParams: Promise.resolve({}) });
  assert.equal((await standing(result)).type, await standingOverviewType());
  assert.equal((await standing(result)).props.data.firstRun || (await standing(result)).props.data.noSources, true);
});

test("a failed data source read shows Home and the source error without waiting for the slow apps read", async () => {
  const { default: Page } = await page;
  await reset(); sourceReadFails = true; appNames = ["Atlas"];
  const release = gateApps();
  let settled = false;
  const pending = Page({ searchParams: Promise.resolve({}) }).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(settled, true, "the source error waited for the apps reads");
    const body = await standing(await pending);
    assert.equal(body.type, await standingOverviewType());
    assert.ok(body.props.appsSlot, "the Apps section streams after the first paint");
    assert.equal(body.props.data.dataSourceError, true);
    // The part of Home that is ready: its heading and the source error, with the streamed parts left out.
    const html = renderToStaticMarkup(React.createElement(body.type, { ...body.props, appsSlot: undefined, recordsSlot: undefined }));
    assert.match(html, /<h1[^>]*>Home</);
    assert.match(html, /Couldn’t load data sources\./);
  } finally { release(); }
});

test("Home counts the scripts Apps lists under Full access: not a small approval, and with the key the console was given", async () => {
  await reset();
  appNames = ["Atlas"];
  // An app with one small approval holds a live token, which is not full access.
  fullClients = [{ client_id: "Atlas", client_name: "Atlas", created_at: "2026-12-01T12:00:00Z", active_token_count: 1, full_access_tokens: [] }];
  const { default: Page } = await page;
  const small = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  assert.match(small, /Atlas/);
  assert.doesNotMatch(small, /full access/);

  fullKeys = [{ id: "console-key", clientId: "dataconnect-console", label: "DataConnect web pages", createdAt: "2026-12-01T12:00:00Z", expiresAt: null }];
  assert.match(await appsHtml(await Page({ searchParams: Promise.resolve({}) })), />1 script or tool has full access</);

  // Two keys of one script are one row on Apps, so one script here.
  fullKeys = [...fullKeys, { id: "console-key-2", clientId: "dataconnect-console", label: "DataConnect web pages", createdAt: "2026-12-02T12:00:00Z", expiresAt: null }];
  assert.match(await appsHtml(await Page({ searchParams: Promise.resolve({}) })), />1 script or tool has full access</);

  // A read that may have missed some gives no number.
  fullKeys = null;
  const unknown = await appsHtml(await Page({ searchParams: Promise.resolve({}) }));
  assert.match(unknown, /Atlas/);
  assert.doesNotMatch(unknown, /full access/);
});

test("Home hides new records when the choices for Home cannot load, says why and offers Try again", async () => {
  const { default: Page } = await page;
  await reset(); todayChoicesFail = true;
  const body = await standing(await Page({ searchParams: Promise.resolve({}) }));
  const region = body.props.recordsSlot.props.children.props.children;
  const { document } = new JSDOM(renderToStaticMarkup(await region.type(region.props))).window;
  assert.equal(document.querySelector("p")?.textContent, "New records are hidden because your choices for Home couldn’t load.");
  assert.equal(document.querySelector("button")?.textContent, "Try again");
  assert.ok(![...document.querySelectorAll("h2")].some((heading) => heading.textContent === "New in your data"));
});
