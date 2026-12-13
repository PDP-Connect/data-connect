// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDemoInputs, demoAppsReads } from "./standing-demo-data.ts";
import { buildHomeViewModel } from "./standing-view-model.ts";
Object.assign(globalThis, { React });
mock.module("./skip-setup.tsx", { namedExports: { SkipSetup: () => null } });
const homeHrefs = {
  addSource: "/sources/add",
  connect: "/connect",
  deployment: "/deployment",
  deploymentTokens: "/deployment/tokens",
  grant: (id: string) => `/apps/${id}`,
  approval: (id: string) => `/apps/approvals/${id}`, grants: "/apps",
  source: (id: string) => `/sources/${id}`,
  sources: "/sources",
};

test("first-answer: empty first-run keeps Add a data source current", async () => {
  const { HomeSetup } = await import("./home-setup.tsx");
  const inputs = buildDemoInputs("calm", homeHrefs);
  inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
  inputs.summary = null;
  inputs.summaryFailed = false;
  Object.assign(demoAppsReads(inputs), { appRegistrations: [], ownerClients: [] });
  inputs.approvals = [];
  const data = buildHomeViewModel({ ...(inputs), language: "en-US" });
  assert.equal(data.firstRun, true);
  assert.equal(data.noSources, false);
  const html = renderToStaticMarkup(React.createElement(HomeSetup, { data }));
  assert.match(html, /data-state="current" aria-current="step"[^>]*>[\s\S]*?Add a data source/);
  const { document } = new JSDOM(html).window;
  assert.equal(document.querySelector('a[href="/sources/add"]')?.textContent, "Add a data source");
  assert.match(html, /keeps a copy of your own data/);
  assert.doesNotMatch(html, /href="\/connect\?app=/);
  assert.doesNotMatch(html, /It reads only what you allow/);
});

test("the first setup step says where the copy is kept: a computer the owner chooses, or this server for someone invited", async () => {
  const { HomeSetup } = await import("./home-setup.tsx");
  const inputs = buildDemoInputs("calm", homeHrefs);
  inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
  const data = buildHomeViewModel({ ...(inputs), language: "en-US" });
  const owner = renderToStaticMarkup(React.createElement(HomeSetup, { data }));
  assert.match(owner, /DataConnect keeps a copy of your own data on a computer you choose\./);
  const invited = renderToStaticMarkup(React.createElement(HomeSetup, { data, invited: true }));
  assert.match(invited, /DataConnect keeps a copy of your own data on this server\./);
  assert.doesNotMatch(invited, /a computer you choose/);
});

test("skipping setup with no sources keeps the add-source action and hides the records section", async () => {
  const { StandingOverview } = await import("./standing-overview.tsx");
  const inputs = buildDemoInputs("calm", homeHrefs);
  inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
  inputs.summary = null;
  const data = buildHomeViewModel({ ...(inputs), language: "en-US" });
  for (const todayChoicesUnavailable of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data, todayChoicesUnavailable }));
    const { document } = new JSDOM(html).window;
    assert.equal(document.querySelector("h1")?.textContent, "Today");
    assert.equal(document.querySelector('a[href="/sources/add"]')?.textContent, "Add a data source");
    assert.ok(![...document.querySelectorAll("h2")].some(heading => heading.textContent === "New in your data"));
    assert.equal(document.body.textContent?.includes("Couldn’t load your Today choices."), todayChoicesUnavailable);
  }
});

function homeData() {
  return buildHomeViewModel({ ...(buildDemoInputs("calm", homeHrefs)), language: "en-US" });
}
for (const [count, state, expected] of [
  [1204, "known", "1,204 records"], [1, "known", "1 record"],
  [0, "known_zero", "0 records"], [0, "unknown", null],
] as const) {
  test(`source rows show units or omit unknown counts: ${count}/${state}`, async () => {
    const { StandingOverview } = await import("./standing-overview.tsx");
    const data = homeData();
    data.needingSources = [];
    data.setupSourceCount = 1;
    data.apps = [];
    data.dataSources = data.dataSources.slice(0, 1).map(row => ({ ...row, source: {
      ...row.source, total_records: count, total_records_state: state, stream_records: [],
    } }));
    const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
    if (expected) assert.ok(html.includes(expected));
    else assert.doesNotMatch(html, /Unknown|rr-g-row__time/);
  });
}

test("Home data source lines omit a final full stop", async () => {
  const { StandingOverview } = await import("./standing-overview.tsx");
  const data = homeData();
  const words = ["Synced just now.", "Synced 3 minutes ago", "Some records are missing. Last synced yesterday."];
  data.dataSources = data.dataSources.slice(0, words.length).map((row, i) => ({
    ...row,
    status: { ...row.status, words: words[i]! },
  }));
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  const { document } = new JSDOM(html).window;
  const sourceLines = [...document.querySelectorAll("[data-source-id][data-status-row]")].map((line) => line.textContent?.trim());
  assert.deepEqual(sourceLines, ["Synced just now", "Synced 3 minutes ago", "Some records are missing. Last synced yesterday"]);
  assert.ok(sourceLines.every((line) => line && !line.endsWith(".")));
});

test("the setup page is only for a person with no data source: add a source now, assistant and first question later", async () => {
  const { HomeSetup } = await import("./home-setup.tsx");
  const inputs = buildDemoInputs("calm", homeHrefs);
  inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
  const html = renderToStaticMarkup(React.createElement(HomeSetup, { data: buildHomeViewModel({ ...(inputs), language: "en-US" }) }));
  const { document } = new JSDOM(html).window;
  const steps = [...document.querySelectorAll("ol > li")];
  assert.deepEqual(steps.map(step => step.getAttribute("data-state")), ["current", "later", "later"]);
  assert.doesNotMatch(html, /href="\/connect\?app=/);
});

test("Home shows the name the source supplies in source rows", () => {
  const inputs = buildDemoInputs("calm", homeHrefs);
  const original = inputs.sourcePage.sources[0]!;
  inputs.sourcePage.sources = [{ ...original, connector_id: "example", connector_display_name: "Example", display_name: "example" }];
  const result = buildHomeViewModel({ ...(inputs), language: "en-US" });
  assert.ok(result.dataSources.some(row => row.name === "Example"));
});

test("the empty state says nothing needs you only when the server checks pass", async () => {
  const { StandingOverview } = await import("./standing-overview.tsx");
  const emptyHome = (serverChecksHeadline: string | null) => {
    const inputs = buildDemoInputs("calm", homeHrefs);
    inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
    inputs.summary = null;
    inputs.serverChecksHeadline = serverChecksHeadline;
    inputs.viewerCanSeeServerChecks = true;
    const data = buildHomeViewModel({ ...inputs, language: "en-US" });
    assert.equal(data.noSources, true);
    assert.equal(data.needsVisible, false);
    return renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  };
  assert.match(emptyHome("Everything is working."), /Nothing needs you · No data sources yet/);
  for (const [headline, words] of [
    ["1 check needs attention.", /1 check needs attention\./],
    ["DataConnect can’t work until 1 thing is fixed.", /can’t work until 1 thing is fixed/],
    [null, /Checking DataConnect…/],
  ] as const) {
    const html = emptyHome(headline);
    assert.doesNotMatch(html, /Nothing needs you/);
    assert.match(html, words);
    // Adding a source is still offered when the server is not ready or unknown.
    assert.match(html, /href="\/sources\/add"/);
  }
});
