// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { useAddSourceSearch } from "./use-add-source-search.ts";
import { type AddSourceListModel, searchAddSourceList } from "./add-source-list-model.ts";
Object.assign(globalThis, {React, IS_REACT_ACT_ENVIRONMENT: true});

test("search restores the URL on mount and Back without adding typing history", async () => {
  const dom = new JSDOM('<div id="root"></div>', {url: "https://console.example/data-sources/add?source_q=Gmail&demo=all"});
  const previous = {window: globalThis.window, document: globalThis.document};
  Object.assign(globalThis, {window: dom.window, document: dom.window.document});
  let update: (value: string) => void;
  const model: AddSourceListModel = {
    accountsNotInCatalog: false,
    blocked: [],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    rows: ["Gmail", "Strava"].map(displayName => ({
      accountCount: 0, action: null, block: null, connectorKey: displayName, displayName, group: "sign-in", icon: null, method: null, publicTier: "supported",
    })),
  };
  function Harness() {
    const [query, setQuery] = useAddSourceSearch("");
    update = setQuery;
    const result = searchAddSourceList(model, query);
    return React.createElement("output", null, query + ":" + (result.kind === "rows" ? result.rows.map(row => row.displayName).join(",") : "empty"));
  }
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(Harness)));
    assert.equal(document.querySelector("output")?.textContent, "Gmail:Gmail");
    const length = window.history.length;
    await act(async () => update("Strava"));
    assert.equal(window.history.length, length);
    assert.equal(new URL(window.location.href).searchParams.get("source_q"), "Strava");
    assert.equal(new URL(window.location.href).searchParams.get("demo"), "all");
    window.history.pushState(null, "", "/data-sources/add?source_q=Gmail");
    await act(async () => window.dispatchEvent(new dom.window.PopStateEvent("popstate")));
    assert.equal(document.querySelector("output")?.textContent, "Gmail:Gmail");
    await act(async () => update(""));
    assert.equal(new URL(window.location.href).searchParams.has("source_q"), false);
    assert.equal(document.querySelector("output")?.textContent, ":Gmail,Strava");
    window.history.replaceState(null, "", "/data-sources/add?unrelated=1");
    await act(async () => window.dispatchEvent(new dom.window.PopStateEvent("popstate")));
    assert.equal(document.querySelector("output")?.textContent, ":Gmail,Strava");
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
});
