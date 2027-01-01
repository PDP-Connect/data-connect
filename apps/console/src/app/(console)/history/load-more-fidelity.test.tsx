// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { AppendHistory, type HistoryPageChunk } from "./append-history.tsx";

(globalThis as typeof globalThis & { React: typeof React; IS_REACT_ACT_ENVIRONMENT: boolean }).React = React;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function withHistory(
  initial: HistoryPageChunk,
  load: (position: string) => Promise<HistoryPageChunk>,
  check: () => Promise<void>,
  empty?: React.ReactNode
) {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/history" });
  const previous = {
    document: globalThis.document, window: globalThis.window,
    HTMLElement: globalThis.HTMLElement, Element: globalThis.Element,
  };
  Object.assign(globalThis, {
    document: dom.window.document, window: dom.window,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
  });
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<AppendHistory initial={initial} load={load} label="Show more" empty={empty} />));
    await check();
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
}

const item = (key: string, order: string, title: string) => ({ key, order, content: <p>{title}</p> });
const shown = () => [...document.querySelectorAll("p")].map(p => p.textContent);
const more = async () => act(async () => document.querySelector("button")!.click());

test("load more twice preserves every earlier loaded page", async () => {
  const positions: string[] = [];
  await withHistory(
    { items: [item("newest", "3", "Newest")], next: "second" },
    async position => {
      positions.push(position);
      return position === "second"
        ? { items: [item("middle", "2", "Middle")], next: "third" }
        : { items: [item("oldest", "1", "Oldest")], next: null };
    },
    async () => {
      await more();
      assert.deepEqual(shown(), ["Newest", "Middle"]);
      await more();
      assert.deepEqual(shown(), ["Newest", "Middle", "Oldest"]);
      assert.deepEqual(positions, ["second", "third"]);
      assert.equal(document.querySelector("button"), null);
    }
  );
});

test("an overlapping group keeps the newest row text and adds older rows once", async () => {
  const group = (rows: { id: string; title: string }[], orders: Record<string, string>) => ({
    key: "same-day", order: "2026-12-01",
    content: { group: { id: "same-day", rows }, orders },
  });
  await withHistory(
    {
      items: [group([{ id: "same", title: "Updated note" }, { id: "new", title: "New note" }], { same: "2", new: "3" })],
      next: "older",
    },
    async () => ({
      items: [group([{ id: "same", title: "Stale note" }, { id: "old", title: "Old note" }], { same: "2", old: "1" })],
      next: null,
    }),
    async () => {
      await more();
      assert.deepEqual(
        [...document.querySelectorAll(".rr-g-row__name")].map(row => row.textContent),
        ["New note", "Updated note", "Old note"]
      );
      assert.equal(document.querySelectorAll("section#same-day").length, 1);
      assert.doesNotMatch(document.body.textContent ?? "", /Stale note/);
    }
  );
});

test("equal-time rows keep server key order across the page boundary", async () => {
  await withHistory(
    { items: [item("row-a", "2", "Row A")], next: "second" },
    async () => ({ items: [item("row-b", "2", "Row B"), item("row-c", "1", "Row C")], next: null }),
    async () => {
      await more();
      assert.deepEqual(shown(), ["Row A", "Row B", "Row C"]);
    }
  );
});

test("the empty notice waits until all pages are checked",async()=>{
  await withHistory({items:[],next:"older"},async()=>({items:[item("oldest","1","Oldest")],next:null}),async()=>{
    assert.deepEqual(shown(),[]);await more();assert.deepEqual(shown(),["Oldest"]);
  },<p>Nothing matches.</p>);
  await withHistory({items:[],next:"older"},async()=>({items:[],next:null}),async()=>{
    assert.deepEqual(shown(),[]);await more();assert.deepEqual(shown(),["Nothing matches."]);
  },<p>Nothing matches.</p>);
});
