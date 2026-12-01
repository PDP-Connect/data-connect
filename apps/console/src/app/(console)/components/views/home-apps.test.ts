// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDemoInputs } from "./standing-demo-data.ts";
import { StandingOverview } from "./standing-overview.tsx";
import { buildHomeViewModel } from "./standing-view-model.ts";

const PRACTICE_APP_0_RE = /Practice app 0/;
const PRACTICE_APP_2_RE = /Practice app 2/;
const PRACTICE_APP_3_PRIVATE_SOURCE_NAME_RE = /Practice app 3/;
const ALL_APPS_RE = /All 8 apps/;
const HAS_NOT_READ_ANYTHING_YET_RE = /Has not read anything yet/;
const EIGHT_APPS_CAN_READ_YOUR_DATA_RE = /Apps that can read your data/;

const HREFS = {
    addSource: "/sources/add",
    connect: "/connect",
    deployment: "/deployment",
    deploymentTokens: "/deployment/tokens",
    grant: (id: string) => `/grants/${id}`,
    approval: (id: string) => `/grants/approvals/${id}`, grants: "/grants",
    source: (id: string) => `/sources/${id}`,
    sources: "/sources",
  };
const AGE_ON_OWN_LINE = />Library and Photos<\/p>\s*<p[^>]*>oldest: 100 days ago<\/p>/;

Object.assign(globalThis, { React });
// First-answer brief Part C: name the group and show the sources an app can read.
test("Home shows three app names and reading times, then links to the remaining apps", () => {
  const data = buildHomeViewModel(buildDemoInputs("calm", HREFS));
  data.apps = Array.from({ length: 8 }, (_, index) => ({
    id: `app-${index}`,
    clientId: `app-${index}`,
    href: `/grants/app-${index}`,
    name: `Practice app ${index}`,
    reads: "9 data sources",
    lastRead: index === 0 ? null : `${index} hours ago`,
  }));
  data.allAppsLink = "All 8 apps";
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { data }));
  assert.match(html, PRACTICE_APP_0_RE);
  assert.match(html, PRACTICE_APP_2_RE);
  assert.doesNotMatch(html, PRACTICE_APP_3_PRIVATE_SOURCE_NAME_RE);
  assert.match(html, ALL_APPS_RE);
  assert.match(html, HAS_NOT_READ_ANYTHING_YET_RE);
  assert.match(html, EIGHT_APPS_CAN_READ_YOUR_DATA_RE);
  assert.ok(html.includes("9 data sources · read 2 hours ago"));
  // First-answer brief C: adjacent shared groups own the gap between records and sources.
  assert.match(html, /rr-g-group[\s\S]*New in your data[\s\S]*rr-g-group[\s\S]*Data sources/);
});

test("a grouped action row puts the oldest age below its source names", () => {
  const data = buildHomeViewModel(buildDemoInputs("calm", HREFS));
  data.needsVisible = true;
  data.needs = [{
    actionHref: "/sources", actionLabel: "Review", detail: "Library and Photos", groupSize: 2,
    href: "/sources", iconId: "library", id: "group:install", kind: "group",
    name: "2 data sources need installing again.", syncNote: "oldest: 100 days ago",
  }];
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { data }));
  assert.match(html, AGE_ON_OWN_LINE);
});
