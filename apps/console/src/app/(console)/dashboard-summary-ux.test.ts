// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PAGE_FILE = `${HERE}page.tsx`;
const OVERVIEW_FILE = `${HERE}components/views/standing-overview.tsx`;
const SETUP_FILE = `${HERE}components/views/home-setup.tsx`;
const MODEL_FILE = `${HERE}components/views/standing-view-model.ts`;
const LOADING_FILE = `${HERE}loading.tsx`;

const STANDING_OVERVIEW_RENDER = /<StandingOverview\b/;
const HOME_READS = [/listAppAccess\(\)/, /listTraces\(\{ limit: 6 \}\)/, /listPendingApprovals\(\)/, /listOwnerIssuedClients\(\)/];
const BOUNDED_SOURCE_READ =
  /loadHomeSourcePages\(pageState,[\s\S]*listConnectorSummaries\(\{ \.\.\.opts, includeFleetHealth: false, sourcesVisibility: true \}\)/;
const SOFT_READS = /function safeRead[\s\S]*rethrowControlFlow\(err\)[\s\S]*return \{ issue, unreachable: err instanceof ReferenceServerUnreachableError, value: fallback \}/;
const NO_RETIRED_READS = /getFleetHealthVerdict|getGrantPackageCount|listWebPushSubscriptions/;
const STATUS_ATTRS = /data-source-id=\{[^}]+\} data-status-row=\{[^}]+\}/;
const SOURCE_STATUS_PRIMITIVE = /<SourceStatusText/;
const ERROR_WORDS = /function ReadFailure[\s\S]*<TryAgainLink[\s\S]*\{message\}/;
const SYNC_CONTROL = /SyncNowButton|runConnectorNowAction/;

test("Home uses the existing reads, limits, and soft-failure boundary", async () => {
  const page = await readFile(PAGE_FILE, "utf8");

  // DIRECTION.md, Home: the requested route still composes the new pure view model.
  assert.match(page, STANDING_OVERVIEW_RENDER);
  // DIRECTION.md, Home: permissions and recent reads keep their existing bounds.
  for (const read of HOME_READS) assert.match(page, read);
  // Home at scale: one bounded page uses the same source inventory as Data sources.
  assert.match(page, BOUNDED_SOURCE_READ);
  // DIRECTION.md, Home: reads retain a soft fallback and rethrow control flow.
  assert.match(page, SOFT_READS);
  // DIRECTION.md, Home: the Home title no longer depends on fleet or deployment summary reads.
  assert.doesNotMatch(page, NO_RETIRED_READS);
});

test("Home renders Needs you, Data sources, then Apps that can read your data", async () => {
  const overview = await readFile(OVERVIEW_FILE, "utf8");
  const needs = overview.indexOf("label={NEEDS_YOU}");
  const sources = overview.indexOf("Data sources");
  const apps = overview.indexOf('label="Apps that can read your data"');

  // DIRECTION.md, Home: the page leads with the items that need the person.
  assert.ok(needs >= 0 && needs < sources);
  // DIRECTION.md, Home: data sources follow Needs you.
  assert.ok(sources < apps);
  // DIRECTION.md, Home § Data sources: status words use the shared component and carry row/source attributes.
  assert.match(overview, SOURCE_STATUS_PRIMITIVE);
  // DIRECTION.md, Home § Data sources: every rendered status can be compared to the server row.
  assert.match(overview, STATUS_ATTRS);
  // DIRECTION.md, Home: the affected section offers the exact retry copy.
  assert.match(overview, ERROR_WORDS);
  // Lead decision (deputy-fixes-1 E3): no sync starts from Home; every row action opens the data source's page.
  assert.doesNotMatch(overview, SYNC_CONTROL);
  assert.match(overview, /<NeedsYou [^>]*entries=\{data\.needs\.map\(\(need\) => homeNeedEntry\(need, firstWaiting\?\.id, notificationOffer\)\)\}/);
  // Home source actions lead to the source; the shared list handles button emphasis.
  assert.match(overview, /<NeedActionLink href=\{need.actionHref\} label=\{need.actionLabel === "Review" \? need.reviewLabel \?\? `Review \$\{need.name\}` : undefined\}>\{need.actionLabel\}/);
  // Lead decision (deputy-fixes-1 E2): the packages list is linked from /apps, not Home.
  assert.doesNotMatch(overview, /Packages/);
});

// SkipSetup needs a mounted app router; the first-run facts are outside it.
mock.module("./components/views/skip-setup.tsx", { namedExports: { SkipSetup: () => null } });
// Drawn, not read from the source (DIRECTION.md first-run facts, first-answer brief B).
test("first run uses bundled marks and copy that does not guess the installation host", async () => {
  const React = await import("react");
  (globalThis as { React?: unknown }).React = React;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { JSDOM } = await import("jsdom");
  const { HomeSetup } = await import("./components/views/home-setup.tsx");
  const { buildDemoInputs } = await import("./components/views/standing-demo-data.ts");
  const { buildHomeViewModel } = await import("./components/views/standing-view-model.ts");
  const hrefs = {
    addSource: "/sources/add", connect: "/connect", deployment: "/deployment", deploymentTokens: "/deployment/tokens",
    grant: (id: string) => `/apps/${id}`, approval: (id: string) => `/apps/approvals/${id}`, grants: "/apps",
    source: (id: string) => `/sources/${id}`, sources: "/sources",
  };
  const inputs = buildDemoInputs("calm", hrefs);
  inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
  const data = buildHomeViewModel({ ...inputs, language: "en-US" });
  const { document } = new JSDOM(renderToStaticMarkup(React.createElement(HomeSetup, { data }))).window;
  const text = document.body.textContent ?? "";
  // The setup sentence uses the safe computer-you-choose wording.
  assert.match(text, /DataConnect keeps a copy of your own data on a computer you choose\./);
  // The logo row shows exactly the services this install's catalog offers.
  const marks = [...document.querySelectorAll(".rr-g-buttons > *")];
  assert.equal(marks.length, data.offeredSources.length);
  // The only setup button opens source setup.
  const links = [...document.querySelectorAll("a")].filter((link) => link.textContent === "Add a data source");
  assert.equal(links.length, 1);
  assert.equal(links[0]?.getAttribute("href"), data.addSourceHref);
});

test("the page keeps the seeded demos and route-level loading skeleton", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  const model = await readFile(MODEL_FILE, "utf8");
  const loading = await readFile(LOADING_FILE, "utf8");

  // DIRECTION.md, PAGE-RULES 8 (seeded demos): demos remain gated to non-production requests.
  assert.match(page, /process\.env\.NODE_ENV !== "production"/);
  // DIRECTION.md, PAGE-RULES 8 (seeded demos): calm, alarm and decide fixtures share the live Home input shape.
  assert.match(model, /export (?:interface|type) HomeInputs\b/);
  // DIRECTION.md, Home: Home uses the shared shell and route skeleton.
  // Every other route now has its own loading file, so the root one is Home's: a title bar and rows with a logo each.
  assert.match(loading, /RecordroomShellWithPalette[\s\S]*<h1[\s\S]*<Bar/);
  assert.match(loading, /<LoadingRegion[^>]*label="this page"/);
  assert.doesNotMatch(loading, /ListLoadingSkeleton/);
});

test("the first-run Home title sits where the loading screen's title bar sits", async () => {
  // First-answer brief B: HomeSetup replaces the FirstRun view, keeping the shared TaskPage head.
  const setup = await readFile(SETUP_FILE, "utf8");
  assert.match(setup, /<TaskPage\b/, "the first visit is a TaskPage");
});
