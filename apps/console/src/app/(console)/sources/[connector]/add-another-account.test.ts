// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { amazon, whoop, installed } from "../add/add-flow-fixtures.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
let available = true;
let failed = false;
let notFresh = false;
let installedHere = true;
mock.module(new URL("../add/add-source-catalog-read.ts", import.meta.url).href, {
  namedExports: {
    readAddSourceCatalog: async () => {
      if (failed) throw Object.assign(new Error("offline"), { name: "ReferenceServerUnreachableError" });
      return {
        catalog: [available ? amazon : { ...whoop, connectorKey: "amazon" }],
        catalogNotFresh: notFresh ? { fetchedAt: "2026-12-01T00:00:00Z" } : null,
        catalogTransientlyUnavailable: false,
        lifecycleFor: () => (installedHere ? installed("amazon") : { catalog: installed("amazon").catalog, installed: null }),
      };
    },
    findCatalogEntry: (read: { catalog: typeof amazon[] }) => read.catalog[0],
  },
});

const component = import("./add-another-account.tsx");

// Repair brief 2: the source's actions include another account only when the Added row permits it.
test("an addable service offers the second-account connect page with the service name", async () => {
  available = true;
  const { AddAnotherAccount } = await component;
  const html = renderToStaticMarkup(await AddAnotherAccount({ connectorKey: "amazon" }));
  // GRAMMAR.md 4: a Manage row: the action as its name, "This one stays as it is." as its second line.
  assert.match(html, /<a class="rr-g-row"[^>]*href="\/data-sources\/add\/amazon">[\s\S]*?>Add another Amazon account<\/span>/);
  assert.match(html, /href="\/data-sources\/add\/amazon"/);
});

test("a service that cannot add another account offers no action", async () => {
  available = false;
  const { AddAnotherAccount } = await component;
  assert.equal(await AddAnotherAccount({ connectorKey: "amazon" }), null);
});

test("an unavailable catalog leaves the existing source usable without offering another account", async () => {
  failed = true;
  const { AddAnotherAccount } = await component;
  assert.match(renderToStaticMarkup(await AddAnotherAccount({ connectorKey: "amazon" })), /Could not check whether another account can be added/);
  failed = false;
});

test("a kept catalog cannot say whether a source that is not installed can be added, so the page says it is unknown", async () => {
  available = true;
  notFresh = true;
  installedHere = false;
  try {
    const { AddAnotherAccount } = await component;
    const html = renderToStaticMarkup(await AddAnotherAccount({ connectorKey: "amazon" }));
    const { document } = new JSDOM(html).window;
    const row = document.querySelector(".rr-g-row");
    assert.equal(row?.querySelector(".rr-g-row__name")?.textContent, "Add another account");
    assert.equal(row?.querySelector(".rr-g-row__second")?.textContent, "Could not confirm whether another account can be added.");
    assert.equal(row?.querySelector(".rr-g-row__trail button")?.textContent, "Try again");
    assert.equal(row?.querySelector("a"), null);
  } finally {
    notFresh = false;
    installedHere = true;
  }
});

test("an installed source keeps its Add another account link while the catalog is a kept copy", async () => {
  available = true;
  notFresh = true;
  try {
    const { AddAnotherAccount } = await component;
    const html = renderToStaticMarkup(await AddAnotherAccount({ connectorKey: "amazon" }));
    assert.match(html, /href="\/data-sources\/add\/amazon"/);
    assert.match(html, />Add another Amazon account</);
    assert.doesNotMatch(html, /Could not confirm/);
  } finally {
    notFresh = false;
  }
});
