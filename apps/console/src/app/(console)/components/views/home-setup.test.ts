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
    grants: "/grants",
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
});
