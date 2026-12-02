// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { sourceStatusWords } from "../../lib/source-status-words.ts";
import { buildDemoInputs } from "./standing-demo-data.ts";
import { buildHomeViewModel } from "./standing-view-model.ts";
Object.assign(globalThis, { React });
mock.module("./skip-setup.tsx", { namedExports: { SkipSetup: () => null } });
const homeHrefs = {
  addSource: "/sources/add",
  connect: "/connect",
  deployment: "/deployment",
  deploymentTokens: "/deployment/tokens",
  grant: (id: string) => `/grants/${id}`,
  approval: (id: string) => `/grants/approvals/${id}`, grants: "/grants",
  source: (id: string) => `/sources/${id}`,
  sources: "/sources",
};

test("first-answer: empty first-run keeps Add a data source current", async () => {
  const { HomeSetup } = await import("./home-setup.tsx");
  const inputs = buildDemoInputs("calm", homeHrefs);
  inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
  inputs.summary = null;
  inputs.summaryFailed = false;
  inputs.grants = [];
  inputs.appRegistrations = [];
  inputs.ownerClients = [];
  inputs.approvals = [];
  const data = buildHomeViewModel(inputs);
  assert.equal(data.firstRun, true);
  assert.equal(data.noSources, false);
  const html = renderToStaticMarkup(React.createElement(HomeSetup, { data }));
  assert.match(html, /data-state="current" aria-current="step"[^>]*>[\s\S]*?Add a data source/);
  assert.match(html, /keeps a copy of your own data/);
  assert.doesNotMatch(html, /href="\/connect\?app=/);
  assert.doesNotMatch(html, /It reads only what you allow/);
});

test("skipping setup with no sources keeps the add-source action and hides the records section", async () => {
  const { StandingOverview } = await import("./standing-overview.tsx");
  const inputs = buildDemoInputs("calm", homeHrefs);
  inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
  inputs.summary = null;
  inputs.grants = [];
  const data = buildHomeViewModel(inputs);
  for (const todayChoicesUnavailable of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(StandingOverview, { data, todayChoicesUnavailable }));
    const { document } = new JSDOM(html).window;
    assert.equal(document.querySelector('a[href="/sources/add"]')?.textContent, "Add a data source");
    assert.ok(![...document.querySelectorAll("h2")].some(heading => heading.textContent === "New in your data"));
    assert.equal(document.body.textContent?.includes("Couldn't load your Today choices."), todayChoicesUnavailable);
  }
});

function homeData() {
  return buildHomeViewModel(buildDemoInputs("calm", homeHrefs));
}
for (const [count, state, expected] of [
  [1204, "known", "1,204 records"], [1, "known", "1 record"],
  [0, "known_zero", "0 records"], [0, "unknown", null],
] as const) {
  test(`source rows show units or omit unknown counts: ${count}/${state}`, async () => {
    const { HomeSetup } = await import("./home-setup.tsx");
    const { StandingOverview } = await import("./standing-overview.tsx");
    const data = homeData();
    data.needingSources = [];
    data.setupSourceCount = 1;
    data.apps = [];
    data.dataSources = data.dataSources.slice(0, 1).map(row => ({ ...row, source: {
      ...row.source, total_records: count, total_records_state: state, stream_records: [],
    } }));
    for (const component of [HomeSetup, StandingOverview]) {
      const html = renderToStaticMarkup(React.createElement(component, { data }));
      if (expected) assert.ok(html.includes(expected));
      else assert.doesNotMatch(html, /Unknown|rr-g-row__time/);
    }
  });
}
test("completed setup summarizes more than two sources and preserves the current assistant step", async () => {
  const { HomeSetup } = await import("./home-setup.tsx");
  const data = homeData();
  const source = data.dataSources[0]!;
  data.dataSources = Array.from({ length: 5 }, (_, i) => ({ ...source, id: `source-${i}` }));
  data.needingSources = Array.from({ length: 2 }, (_, i) => ({
    ...source, id: `need-${i}`, name: "Needs sign-in", href: "/sources/need",
    status: { ...source.status, tone: "attention", needsYou: true },
  }));
  data.setupSourceCount = 7;
  data.needsVisible = true;
  data.needs = ["Needs sign-in", "Needs a code"].map((name, i) => ({
    actionHref: `/sources/need-${i}`, actionLabel: "Review", detail: null, href: `/sources/need-${i}`,
    iconId: "x", id: `need-${i}`, kind: "source" as const, name, syncNote: null,
  }));
  const html = renderToStaticMarkup(React.createElement(HomeSetup, { data }));
  assert.match(html, /href="\/sources"[^>]*>[\s\S]*?7 data sources/);
  assert.doesNotMatch(html, /2 need you/);
  // Both needs sit in the Needs you box above the steps, not inside a step.
  const stepsAt = html.indexOf("<ol");
  assert.ok(stepsAt > 0);
  for (const name of ["Needs sign-in", "Needs a code"]) {
    const at = html.indexOf(name);
    assert.ok(at >= 0 && at < stepsAt, `${name} is above the steps`);
  }
  assert.ok(html.indexOf("Review") < stepsAt);
  assert.match(html, /Add another/);
  assert.match(html, /data-state="current" aria-current="step"[^>]*>[\s\S]*?Connect your assistant/);
  for (const count of [1, 2]) {
    data.dataSources = data.dataSources.slice(0, count);
    data.needingSources = [];
    data.setupSourceCount = count;
    const small = renderToStaticMarkup(React.createElement(HomeSetup, { data }));
    assert.ok(small.includes(source.name));
    assert.doesNotMatch(small, /\d data sources/);
  }
});

test("setup links a failed source's shared status and next action to its source page", async () => {
  const { HomeSetup } = await import("./home-setup.tsx");
  const inputs = buildDemoInputs("calm", homeHrefs);
  const [original] = inputs.sourcePage.sources;
  assert.ok(original);
  const runAt = inputs.now.toISOString();
  const source = {
    ...original,
    connection_id: "example-source",
    connector_display_name: "Example",
    owner_state: undefined,
    schedule: null,
    last_run: {
      connector_error: { code: "upstream_unavailable", message: "Example answered 503", origin: null, retryable: true },
      event_count: 0,
      failure_reason: null,
      finished_at: runAt,
      first_at: runAt,
      last_at: runAt,
      run_id: "example-run",
      started_at: runAt,
      status: "failed",
    },
  };
  inputs.sourcePage.sources = [source];
  const status = sourceStatusWords(source, { now: inputs.now });
  assert.equal(status.words, "Example was not available.");
  assert.ok(status.action);
  assert.equal(status.action.label, "Try again");
  const data = buildHomeViewModel(inputs);
  const html = renderToStaticMarkup(React.createElement(HomeSetup, { data }));
  const { document } = new JSDOM(html).window;
  // What needs the person is above the steps, in the Needs you box, with its action as a button.
  const needs = document.querySelector("#home-needs-heading")?.closest("section");
  assert.ok(needs);
  assert.ok(needs.compareDocumentPosition(document.querySelector("ol")!) & 4, "Needs you comes before the steps");
  assert.equal(needs.querySelector("[data-status-row]")?.textContent, status.words);
  const button = needs.querySelector('a[href="/sources/example-source"]');
  assert.equal(button?.textContent, status.action.label);
  assert.equal(document.querySelector("ol")?.textContent?.includes(status.action.label), false, "never inside a checked step");
});

test("Home hides catalog package suffixes in source rows", () => {
  const inputs = buildDemoInputs("calm", homeHrefs);
  const original = inputs.sourcePage.sources[0]!;
  inputs.sourcePage.sources = [{ ...original, connector_id: "example", connector_display_name: "Example (Live Session)", display_name: "example" }];
  const result = buildHomeViewModel(inputs);
  assert.ok(result.dataSources.some(row => row.name === "Example"));
});
