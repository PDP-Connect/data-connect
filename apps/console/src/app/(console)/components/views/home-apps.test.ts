// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadHomeSourcePages } from "../../lib/home-source-pages.ts";
import { buttonClass } from "../button.tsx";
import { buildDemoInputs } from "./standing-demo-data.ts";
import { StandingOverview } from "./standing-overview.tsx";
import { buildHomeViewModel } from "./standing-view-model.ts";

const PRACTICE_APP_0_RE = /Practice app 0/;
const PRACTICE_APP_2_RE = /Practice app 2/;
const PRACTICE_APP_3_PRIVATE_SOURCE_NAME_RE = /Practice app 3/;
const ALL_APPS_RE = /All 8 apps/;
const HAS_NOT_READ_ANYTHING_YET_RE = /has not read anything yet/;
const EIGHT_APPS_CAN_READ_YOUR_DATA_RE = /Apps that can read your data/;

const HREFS = {
    addSource: "/sources/add",
    connect: "/connect",
    deployment: "/deployment",
    deploymentTokens: "/deployment/tokens",
    grant: (id: string) => `/apps/${id}`,
    approval: (id: string) => `/apps/approvals/${id}`, grants: "/apps",
    source: (id: string) => `/sources/${id}`,
    sources: "/sources",
  };
Object.assign(globalThis, { React });

test("Home puts the app’s own words and the caution on separate lines under the request", () => {
  const inputs = buildDemoInputs("decide", HREFS);
  const [approval] = inputs.approvals;
  assert.ok(approval);
  for (const returnHost of [null, "callback.example", "localhost"]) {
    const data = buildHomeViewModel({
      ...inputs,
      approvals: [{ ...approval, client: { display_name: "Field Journal Assistant", registered_at: null, return_host: returnHost, verified_domain: null } }],
      language: "en-US",
    });
    const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
    const address = returnHost === null ? "No address given." : returnHost === "localhost" ? "After you approve, you come back to this computer." : "After you approve, you go back to callback.example.";
    assert.ok(html.includes(`<span class="rr-g-need-note"><bdi>Says it is Field Journal Assistant. ${address}</bdi></span>`), html);
    assert.ok(html.includes('<span class="rr-g-need-note">Approve only if you started this yourself a moment ago.</span>'), html);
    assert.match(html, /Asks to read [^<]*·[^<]*<span class="rr-g-need-note"><bdi>Says it is/);
  }
});

for (const identity of [
  { name: "Atlas Mortgage", verified: null, local: false, headlined: false, shown: "Says it is Atlas Mortgage." },
  { name: "Acme Notes", verified: "acme.example", local: false, headlined: true, shown: "Acme Notes · verified at acme.example" },
  { name: "Local Journal", verified: null, local: true, headlined: true, shown: "Local Journal · set up on this server" },
]) {
  test(`Home ${identity.headlined ? "names" : "does not name"} ${identity.name} in the request heading and Review link`, () => {
    const inputs = buildDemoInputs("decide", HREFS);
    const [approval] = inputs.approvals;
    assert.ok(approval);
    const data = buildHomeViewModel({
      ...inputs,
      approvals: [{ ...approval, client: {
        display_name: identity.name,
        registered_at: null,
        return_host: "callback.example",
        verified_domain: identity.verified,
        set_up_on_server: identity.local,
      } }],
      language: "en-US",
    });
    const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
    // A name the app gave about itself is the heading only when DataConnect vouches for the app.
    assert.ok(html.includes(identity.headlined ? `${identity.name} is asking to read your data` : "An app is asking to read your data"));
    assert.ok(html.includes(identity.headlined ? `aria-label="Review ${identity.name}"` : 'aria-label="Review this request"'));
    assert.ok(html.includes(identity.shown));
  });
}

test("Home names no app above a request whose app could not be checked", () => {
  const inputs = buildDemoInputs("decide", HREFS);
  const [approval] = inputs.approvals;
  assert.ok(approval);
  // The request names an app, but the list carried no facts about it.
  const data = buildHomeViewModel({
    ...inputs,
    approvals: [{ ...approval, client: null, client_id: "field-journal" }],
    language: "en-US",
  });
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  assert.ok(html.includes("An app is asking to read your data"), "the heading claims no name");
  assert.ok(html.includes('aria-label="Review this request"'), "the Review link claims no name");
  assert.match(html, /DataConnect can’t tell where you go after you approve\./);
  assert.doesNotMatch(html, /Could not check who is asking|aria-label="Review (?!this request)/);
  // The name the request gave appears only inside "Says it is <name>.", if the list knew one.
  assert.doesNotMatch(html.replace(/Says it is [^<]*?\./g, ""), /Field Journal|field-journal/);
});

// First-answer brief Part C: name the group and show the sources an app can read.
test("Home shows three app names and reading times, then links to the remaining apps", () => {
  const data = buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" });
  data.apps = Array.from({ length: 8 }, (_, index) => ({
    id: `app-${index}`,
    clientId: `app-${index}`,
    href: `/apps/app-${index}`,
    name: `Practice app ${index}`,
    reads: "9 data sources",
    lastRead: index === 0 ? null : `${index} hours ago`,
    ...(index === 0 ? { endSoon: "Ends today at 16:40" } : {}),
  }));
  data.allAppsLink = "All 8 apps";
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  assert.match(html, PRACTICE_APP_0_RE);
  assert.match(html, PRACTICE_APP_2_RE);
  assert.doesNotMatch(html, PRACTICE_APP_3_PRIVATE_SOURCE_NAME_RE);
  assert.match(html, ALL_APPS_RE);
  assert.match(html, HAS_NOT_READ_ANYTHING_YET_RE);
  assert.match(html, /9 data sources · has not read anything yet · Ends today at 16:40/);
  assert.match(html, EIGHT_APPS_CAN_READ_YOUR_DATA_RE);
  assert.ok(html.includes("9 data sources · read 2 hours ago"));
  // First-answer brief C: adjacent shared groups own the gap between records and sources.
  assert.match(html, /rr-g-group[\s\S]*New in your data[\s\S]*rr-g-group[\s\S]*Data sources/);
});

test("a grouped action row puts the oldest age below its source names", () => {
  const data = buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" });
  data.needsVisible = true;
  data.needs = [{
    detail: "Library and Photos",
    items: ["Library", "Photos"].map(name => ({
      actionHref: `/sources/${name.toLowerCase()}`, actionLabel: "Set up again", detail: null,
      href: `/sources/${name.toLowerCase()}`, iconId: name, id: name, kind: "source", name, syncNote: null,
    })),
    id: "group:install", kind: "group", needKind: "install",
    name: "2 data sources need installing again.", syncNote: "Oldest: 100 days ago",
  }];
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  const { document } = new JSDOM(html).window;
  const names = document.querySelector(".rr-g-need-names");
  assert.deepEqual([...names?.querySelectorAll("a") ?? []].map(link => [link.textContent, link.getAttribute("href")]), [
    ["Library", "/sources/library"],
    ["Photos", "/sources/photos"],
  ]);
  assert.equal(names?.lastElementChild?.className, "rr-g-need-note");
  assert.equal(names?.lastElementChild?.textContent, "Oldest: 100 days ago");
});

test("only the first row in Needs you has a filled button", () => {
  const data = buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" });
  data.needsVisible = true;
  data.needs = ["one", "two", "three"].map((id) => ({
    actionHref: `/sources/${id}`, actionLabel: "Review", detail: null, href: `/sources/${id}`,
    iconId: id, id, kind: "source" as const, name: id, syncNote: null,
  }));
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  const reviews = [...html.matchAll(/<a[^>]*>Review<\/a>/g)].map((match) => match[0]);
  assert.equal(reviews.length, 3);
  const filled = (tag: string) => tag.includes(`class="${buttonClass({ tone: "filled" })} `) && !tag.includes(buttonClass({ tone: "outlined" }));
  assert.deepEqual(reviews.map(filled), [true, false, false]);
});

test("a real Home need takes precedence over the optional Add action after skipping setup", () => {
  const data = buildHomeViewModel({ ...buildDemoInputs("calm", HREFS), language: "en-US" });
  data.firstRun = false;
  data.noSources = true;
  data.needsVisible = true;
  data.needs = [{
    actionHref: "/apps/approval", actionLabel: "Review", detail: null, href: "/apps/approval",
    iconId: "sample", id: "sample", kind: "source", name: "Sample", syncNote: null,
  }];
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  const add = html.match(/<a[^>]*>Add a data source<\/a>/)?.[0];
  const review = html.match(/<a[^>]*>Review<\/a>/)?.[0];
  assert.ok(add && review);
  assert.ok(add.includes(buttonClass({ tone: "outlined" })));
  assert.ok(review.includes(buttonClass({ tone: "filled" })));
});

test("while something needs the person Home shows one summary line, not a second sources list", () => {
  const data = buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" });
  data.needsVisible = true;
  data.needs = [{
    actionHref: "/sources", actionLabel: "Review", detail: null, href: "/sources",
    iconId: "x", id: "x", kind: "source" as const, name: "Needs a look", syncNote: null,
  }];
  data.sourcesSummary = "34 data sources · 22 synced today";
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  assert.ok(html.includes("34 data sources · 22 synced today"));
  assert.ok(!html.includes("Add a data source"));
  assert.ok(!html.includes("Showing"));
});

for (const cause of ["first page fails", "later page fails", "page cap reached"] as const) {
  test(`Home reports an incomplete source check while an app request needs attention: ${cause}`, async () => {
    const inputs = buildDemoInputs("decide", HREFS);
    const [source] = inputs.sourcePage.sources;
    assert.ok(source);
    const read = await loadHomeSourcePages({ cursor: undefined }, async ({ cursor }) => {
      if (cause === "first page fails" || cursor) throw new Error("Source read failed");
      return { object: "list", data: [source], has_more: true, next_cursor: "next" };
    }, cause === "page cap reached" ? 1 : 2);
    assert.equal(read.kind, cause === "first page fails" ? "error" : "ok");
    const data = buildHomeViewModel({ ...{
      ...inputs,
      sourcePage: read.kind === "error"
        ? { kind: "error", hasMore: false, sources: [] }
        : { kind: "ok", hasMore: read.hasMore, sources: [...read.items] },
    }, language: "en-US" });
    const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
    assert.match(html, /is asking to read your data/);
    assert.doesNotMatch(html, />All data sources</);
    if (cause === "first page fails") {
      assert.match(html, /Couldn’t check your data sources\.|Couldn’t check your data sources\./);
      assert.match(html, /<a[^>]*href="[^"]+"[^>]*>Try again<\/a>/);
    } else {
      assert.match(html, /Checked 1 of your data sources\./);
    }
  });
}

test("a sign-in with full access is described as a script or tool that can read everything, linked to Apps", () => {
  const data = buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" });
  data.activeTokenCount = 1;
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  assert.match(html, /href="\/apps"[^>]*>1 script or tool can read everything</);
  data.activeTokenCount = 3;
  assert.ok(renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data })).includes("3 scripts or tools can read everything"));
});

test("Home after skipping setup has no Add a data source link in the Data sources header; the top action stays", () => {
  const data = buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" });
  data.firstRun = false;
  data.noSources = true;
  data.sourcesEmptyLine = "No data sources yet.";
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  assert.ok(html.includes("No data sources yet."));
  const group = html.slice(html.indexOf(">Data sources<"));
  assert.ok(!group.includes("Add a data source"), "no header link in the Data sources section");
});

test("a grouped Needs you row puts its button in the shared row so a phone stacks it under the words", () => {
  const data = buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" });
  data.needsVisible = true;
  data.needs = [{
    detail: "Travel laptop and Household", items: [],
    id: "group:collector", kind: "group", needKind: "collector",
    name: "3 data sources couldn’t copy records from your devices.", syncNote: null,
  }];
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  assert.match(html, /<li class="rr-g-need-row"[^>]*data-need-kind="collector"[\s\S]*<button[^>]*class="[^"]*rr-g-need-action[^"]*"[^>]*>Check your devices<\/button>/);
  // The words keep the full width: the button is no longer the row's trailing cell.
  assert.doesNotMatch(html, /rr-g-row__action/);
});
