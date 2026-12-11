// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDemoInputs } from "./standing-demo-data.ts";
import { buildHomeViewModel } from "./standing-view-model.ts";
Object.assign(globalThis, { React });
mock.module("./skip-setup.tsx", { namedExports: { SkipSetup: () => null } });
test("first-answer: empty first-run keeps Add a data source current", async () => {
  const { HomeSetup } = await import("./home-setup.tsx");
  const hrefs = {
    addSource: "/sources/add",
    connect: "/connect",
    deployment: "/deployment",
    deploymentTokens: "/deployment/tokens",
    grant: (id: string) => `/grants/${id}`,
    approval: (id: string) => `/grants/approvals/${id}`, grants: "/grants",
    source: (id: string) => `/sources/${id}`,
    sources: "/sources",
  };
  const inputs = buildDemoInputs("calm", hrefs);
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

function homeData() {
  return buildHomeViewModel(buildDemoInputs("calm", {
    addSource: "/sources/add", connect: "/connect", deployment: "/deployment",
    deploymentTokens: "/deployment/tokens", grant: (id) => `/grants/${id}`,
    approval: (id: string) => `/grants/approvals/${id}`, grants: "/grants", source: (id) => `/sources/${id}`, sources: "/sources",
  }));
}
for (const [count, state, expected] of [
  [1204, "known", "1,204 records"], [1, "known", "1 record"],
  [0, "known_zero", "0 records"], [0, "unknown", null],
] as const) {
  test(`source rows show units or omit unknown counts: ${count}/${state}`, async () => {
    const { HomeSetup } = await import("./home-setup.tsx");
    const { StandingOverview } = await import("./standing-overview.tsx");
    const data = homeData();
    data.needs = [];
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
  data.needs = Array.from({ length: 2 }, (_, i) => ({
    id: `need-${i}`, name: "Needs sign-in", kind: "source" as const, href: "/sources/need",
    source: source.source, status: { ...source.status, tone: "attention" as const, needsYou: true },
    actionHref: "/sources/need", actionLabel: null, detail: null, iconId: "steam", syncNote: null,
  }));
  const html = renderToStaticMarkup(React.createElement(HomeSetup, { data }));
  assert.match(html, /href="\/sources"[^>]*>[\s\S]*?7 data sources/);
  assert.match(html, /data-tone="attention"[\s\S]*?2 need you/);
  assert.doesNotMatch(html, /Needs sign-in/);
  assert.match(html, /Add another/);
  assert.match(html, /data-state="current" aria-current="step"[^>]*>[\s\S]*?Connect your assistant/);
  for (const count of [1, 2]) {
    data.dataSources = data.dataSources.slice(0, count);
    data.needs = [];
    const small = renderToStaticMarkup(React.createElement(HomeSetup, { data }));
    assert.ok(small.includes(source.name));
    assert.doesNotMatch(small, /\d data sources/);
  }
});
