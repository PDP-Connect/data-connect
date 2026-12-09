// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { navTrail } from "./navigation-trail.ts";
import { TitledDetailLoadingSkeleton } from "./titled-detail-loading.tsx";

Object.assign(globalThis, { React });

// L6: the loading screen has the page's trail and a title bar where the title lands.
test("the source page loading screen has its trail and a title block, and names its page", () => {
  const html = renderToStaticMarkup(createElement(TitledDetailLoadingSkeleton, { breadcrumbs: navTrail("/data-sources"), label: "this data source", mark: true }));
  assert.match(html, /aria-label="Breadcrumb"/);
  assert.equal(new JSDOM(html).window.document.querySelector("nav a")?.textContent, navTrail("/data-sources")[0]?.label);
  assert.match(html, /<h1[^>]*>/);
  assert.match(html, /size-12/, "an icon-sized block before the name, as on the page");
  assert.match(html, /Loading this data source…/);
  assert.match(html, /aria-busy="true"/);
});

test("the run page loading screen has the Sync history trail and a title block", () => {
  const html = renderToStaticMarkup(createElement(TitledDetailLoadingSkeleton, { breadcrumbs: navTrail("/sync-history"), label: "this run", mark: true }));
  assert.equal(new JSDOM(html).window.document.querySelector("nav a")?.textContent, navTrail("/sync-history")[0]?.label);
  assert.match(html, /<h1[^>]*>/);
  assert.match(html, /Loading this run…/);
});

// Sweep B row 175 replaces round 9 (F23): a separator stays with the item after it, so a line never ends in a "/".
test("each trail separator leads its item, so a wrapped line never ends with a slash", () => {
  const html = renderToStaticMarkup(createElement(TitledDetailLoadingSkeleton, { breadcrumbs: navTrail("/", ...navTrail("/data-sources"), { href: "/data-sources/add", label: "Add a data source" }), label: "this page" }));
  const nav = /<nav[^>]*aria-label="Breadcrumb"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
  const items = nav.split(/<span class="inline-flex items-center gap-1.5">/).slice(1);
  assert.equal(items.length, 3);
  assert.doesNotMatch(items[0] ?? "", /^<span[^>]*>\//, "no leading slash on the first item");
  assert.equal(new JSDOM(items[0]).window.document.querySelector("a")?.textContent, navTrail("/")[0]?.label);
  for (const item of items.slice(1)) assert.match(item, /^<span[^>]*>\/<\/span>/, "a later item starts with its separator");
  for (const item of items) assert.doesNotMatch(item, /\/<\/span><\/span>$/, "no item ends with a separator");
});
