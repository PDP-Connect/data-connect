// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { useAddSourceSearch } from "./use-add-source-search.ts";

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });

async function withSearch(
  check: (set: (value: string) => Promise<void>, render: (query: string) => Promise<void>) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', {
    url: "https://console.example/data-sources/add?source_q=Library&view=all#catalog",
  });
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  let update: (value: string) => void;
  function Harness({ query }: { query: string }) {
    const [value, change] = useAddSourceSearch(query);
    update = change;
    return React.createElement("output", null, value);
  }
  const root = createRoot(document.getElementById("root")!);
  const render = async (query: string) => {
    await act(async () => root.render(React.createElement(Harness, { query })));
  };
  try {
    await render("Library");
    await check(async (value) => {
      await act(async () => update(value));
    }, render);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
}

test("typing then clearing a search keeps the catalog anchor", async () => {
  await withSearch(async (set) => {
    await set("Archive");
    assert.equal(new URL(window.location.href).hash, "#catalog");
    assert.equal(new URL(window.location.href).searchParams.get("source_q"), "Archive");
    await set("");
    assert.equal(new URL(window.location.href).hash, "#catalog");
    assert.equal(new URL(window.location.href).searchParams.has("source_q"), false);
    assert.equal(new URL(window.location.href).searchParams.get("view"), "all");
  });
});

test("a changed page query restores the new route without a popstate event", async () => {
  await withSearch(async (set, render) => {
    await set("Archive");
    assert.equal(document.querySelector("output")?.textContent, "Archive");
    window.history.pushState(null, "", "/data-sources/add?source_q=Music");
    // A client navigation updates page props, but pushState does not dispatch popstate.
    await render("Music");
    assert.equal(document.querySelector("output")?.textContent, "Music");
    window.history.pushState(null, "", "/data-sources/add?view=all");
    await render("");
    assert.equal(document.querySelector("output")?.textContent, "");
  });
});

test("typing and clearing do not erase the current history entry's view state", async () => {
  await withSearch(async (set) => {
    window.history.replaceState({ scrollMarker: 17 }, "", window.location.href);
    await set("Archive");
    assert.deepEqual(window.history.state, { scrollMarker: 17 });
    await set("");
    assert.deepEqual(window.history.state, { scrollMarker: 17 });
  });
});
