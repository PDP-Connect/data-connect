// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { buildDemoInputs, demoAppsReads } from "./components/views/standing-demo-data.ts";
import { buildHomeViewModel } from "./components/views/standing-view-model.ts";
Object.assign(globalThis, { React });
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
test("Explore opens ordinary record rows without a Details fold or boxed chevron", () => {
  const source = read("./explore/explore-canvas.tsx");
  assert.ok(source.includes("return <RecordRow account={account} entry={entry} hideKind={kindChosen} hideSource={singleSource} language={language} now={useExploreNow()} underDayHeading zone={zone} />"));
  assert.ok(!source.includes("<summary>Details</summary>"));
  assert.ok(!source.includes('aria-label="Show filter chips"'));
});

test("source list uses the shared row and breadcrumb keeps its full trail", () => {
  const source = ts.createSourceFile("sources-view.tsx", read("./sources/sources-view.tsx"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const isSourceDetailRow = (node: ts.Node): boolean => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && ts.isIdentifier(node.tagName) && node.tagName.text === "Row") {
      const href = node.attributes.properties.find(
        (attribute): attribute is ts.JsxAttribute => ts.isJsxAttribute(attribute) && ts.isIdentifier(attribute.name) && attribute.name.text === "href"
      );
      const value = href?.initializer && ts.isJsxExpression(href.initializer) ? href.initializer.expression : undefined;
      if (value && ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) &&
          value.expression.text === "instance" && value.name.text === "detailHref") return true;
    }
    return ts.forEachChild(node, (child) => isSourceDetailRow(child) || undefined) === true;
  };
  assert.ok(isSourceDetailRow(source), "the shared Row must link to its own instance detail");
  assert.ok(read("./components/page-kinds.tsx").includes("items.map"));
});

const ZERO_TOTALS = /\b0 (data sources|records)\b/;

const homeHrefs = {
  addSource: "/data-sources/add",
  approval: (id: string) => `/apps/approvals/${id}`,
  connect: "/connect-an-app",
  deployment: "/server-checks",
  deploymentTokens: "/server-checks/access-for-scripts-and-tools",
  grant: (id: string) => `/apps/${id}`,
  grants: "/apps",
  source: (id: string) => `/data-sources/${id}`,
  sources: "/data-sources",
};

for (const { sources, apps, primaryHref, primaryLabel } of [
  { sources: false, apps: false, primaryHref: "/data-sources/add", primaryLabel: "Add a data source" },
  { sources: false, apps: true, primaryHref: "/data-sources/add", primaryLabel: "Add a data source" },
  { sources: true, apps: false, primaryHref: "/connect-an-app", primaryLabel: "Connect your assistant" },
  { sources: true, apps: true, primaryHref: null, primaryLabel: null },
]) {
  test(`Today message order with sources=${sources} and apps=${apps}`, async () => {
    const inputs = buildDemoInputs("calm", homeHrefs);
    if (!sources) {
      inputs.sourcePage = { kind: "ok", hasMore: false, sources: [] };
    }
    if (!apps) {
      Object.assign(demoAppsReads(inputs), { appRegistrations: [], ownerClients: [] });
      if (sources) {
        // Several source syncs fill another page of Activity without any app access.
        demoAppsReads(inputs).tracesHaveMore = true;
      }
    }
    const data = buildHomeViewModel({ ...inputs, language: "en-US" });
    assert.equal(data.apps.length > 0, apps);
    const { StandingOverview } = await import("./components/views/standing-overview.tsx");
    const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
    const { document } = new JSDOM(html).window;
    const header = document.querySelector("header");
    assert.ok(header);
    const filled = [...document.querySelectorAll<HTMLAnchorElement>("a.pdpp-btn:not(.pdpp-btn--ghost)")];

    assert.deepEqual(filled.map((link) => [link.getAttribute("href"), link.textContent]), primaryHref ? [[primaryHref, primaryLabel]] : []);
    if (primaryHref) {
      // The head leads with Add a data source; with sources and no apps the Apps section's own call is the primary button.
      const inHeader = !sources;
      assert.equal(Boolean(header.querySelector(`a[href="${primaryHref}"].pdpp-btn`)), inHeader);
      assert.equal(Boolean(document.querySelector(`section a[href="${primaryHref}"].pdpp-btn`)), !inHeader);
    }

    const text = document.body.textContent ?? "";
    const headings = [...document.querySelectorAll("h2")].map((heading) => heading.textContent);
    // Every Today section shows, with one line when it is empty.
    assert.ok(headings.includes("Data sources"));
    assert.ok(headings.includes("Apps that can read your data"));
    if (!apps) {
      assert.ok(!text.includes("0 apps can read your data"));
    }
    if (!sources) {
      assert.doesNotMatch(text, ZERO_TOTALS);
      assert.ok(!text.includes("DataConnect keeps a copy of your own data"));
      assert.ok(text.includes("No data sources yet."));
      assert.equal(document.querySelector('header a[href="/data-sources/add"]')?.textContent, "Add a data source");
      if (!apps) {
        assert.ok(text.includes("No app can read your data yet."));
        assert.equal(document.querySelector('a.rr-g-row[href="/connect-an-app"]'), null, "no lone Connect an app row");
      }
    }
    if (sources) {
      assert.ok(text.indexOf("Data sources") < text.indexOf("Chase"));
    }
  });
}

test("Today reports an unavailable app read instead of prompting as if there were no apps", async () => {
  const inputs = buildDemoInputs("calm", homeHrefs);
  Object.assign(demoAppsReads(inputs), { appRegistrations: [], ownerClients: [], grantsFailed: true });
  const data = buildHomeViewModel({ ...inputs, language: "en-US" });
  const { StandingOverview } = await import("./components/views/standing-overview.tsx");
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", data }));
  const { document } = new JSDOM(html).window;

  assert.equal(document.querySelector('header a[href="/connect-an-app"]'), null);
  assert.ok(document.body.textContent?.includes("Couldn’t check app access"));
});
