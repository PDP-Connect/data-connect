// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useReadingPlace } from "./reading-place.ts";

Object.assign(globalThis, { React });

const LONG = 2000;
let dom: JSDOM;
let root: Root | undefined;
let content: HTMLElement;
/** How far the content area can scroll: a browser moves it back when the page gets shorter. */
let reach = LONG;
let previous: Map<string, PropertyDescriptor | undefined>;

function Shell({ useHook }: { useHook: typeof useReadingPlace }) {
  useHook(true);
  return null;
}

/** A browser at one history entry, with a content area that scrolls. */
function open(useHook = useReadingPlace, stored?: string) {
  dom = new JSDOM('<!doctype html><main class="rr-content"></main><div></div>', { url: "http://localhost/data-sources" });
  if (stored) dom.window.sessionStorage.setItem("pdpp.readingPlaces", stored);
  const globals: Record<string, unknown> = { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true };
  previous = new Map(Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
  content = dom.window.document.querySelector("main") as HTMLElement;
  reach = LONG;
  let top = 0;
  Object.defineProperty(content, "scrollTop", { get: () => top, set: (value: number) => { top = Math.min(Math.max(value, 0), reach); } });
  Object.defineProperty(content, "scrollHeight", { get: () => reach });
  root = createRoot(dom.window.document.querySelector("div") as HTMLElement);
  show("list", "/data-sources", LONG, useHook);
}

function scroll(top: number) {
  content.scrollTop = top;
  content.dispatchEvent(new dom.window.Event("scroll"));
}

/** The browser shows `path` as history entry `key`; the page on the screen can scroll `length` far. */
function show(key: string, path: string, length: number, useHook = useReadingPlace) {
  Object.defineProperty(dom.window, "navigation", { configurable: true, value: { currentEntry: { key } } });
  dom.window.history.replaceState(null, "", path);
  // The page before is still drawn when the address changes.
  content.dispatchEvent(new dom.window.Event("scroll"));
  reach = length;
  if (content.scrollTop > reach) content.scrollTop = reach;
  act(() => root?.render(<PathnameContext.Provider value={dom.window.location.pathname}><Shell useHook={useHook} /></PathnameContext.Provider>));
  content.dispatchEvent(new dom.window.Event("scroll"));
}

/** Back to an entry of the same path: the browser goes first, the page follows. */
function goBack(key: string, path: string) {
  Object.defineProperty(dom.window, "navigation", { configurable: true, value: { currentEntry: { key } } });
  dom.window.history.replaceState(null, "", path);
  dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
}

async function grow(length: number) {
  reach = length;
  content.append(dom.window.document.createElement("p"));
  await Promise.resolve();
}

afterEach(() => {
  act(() => root?.unmount());
  dom.window.close();
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test("Back returns to the place in the list, and a new visit starts at the top", () => {
  open();
  scroll(1399);
  show("source", "/data-sources/one", 0);
  assert.equal(content.scrollTop, 0);
  show("list", "/data-sources", LONG);
  assert.equal(content.scrollTop, 1399);

  show("source-2", "/data-sources/one", 0);
  show("list-2", "/data-sources", LONG);
  assert.equal(content.scrollTop, 0);
});

test("a page that arrives in parts takes the reader back when it is long enough", async () => {
  open();
  scroll(1200);
  show("source", "/data-sources/one", 0);
  show("list", "/data-sources", 100);
  assert.equal(content.scrollTop, 100);
  await grow(LONG);
  assert.equal(content.scrollTop, 1200);
  scroll(300);
  await grow(LONG);
  assert.equal(content.scrollTop, 300, "once is enough: the page does not pull the reader back again");
});

test("a reader who moves first is left where they are", async () => {
  open();
  scroll(1200);
  show("source", "/data-sources/one", 0);
  show("list", "/data-sources", 100);
  scroll(40);
  await grow(LONG);
  assert.equal(content.scrollTop, 40);
});

test("a reload keeps the place", async () => {
  open();
  scroll(900);
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
  const stored = dom.window.sessionStorage.getItem("pdpp.readingPlaces") ?? "";
  act(() => root?.unmount());
  dom.window.close();
  // A reload runs the module again: only the stored places are left.
  const again = await import(`./reading-place.ts?${"reload"}`) as { useReadingPlace: typeof useReadingPlace };
  open(again.useReadingPlace, stored);
  assert.equal(content.scrollTop, 900);
});

test("Back between two views of one page returns to the place in each", () => {
  open();
  scroll(321);
  show("filtered", "/data-sources?q=a", LONG);
  scroll(987);
  goBack("list", "/data-sources");
  assert.equal(content.scrollTop, 321);
  show("source", "/data-sources/one", 0);
  show("filtered", "/data-sources?q=a", LONG);
  assert.equal(content.scrollTop, 987);
});

test("a view opened while the page before was still too short keeps its own place", async () => {
  open();
  scroll(1200);
  show("source", "/data-sources/one", 0);
  show("list", "/data-sources", 100);
  show("filtered", "/data-sources?q=a", 100);
  await grow(LONG);
  assert.equal(content.scrollTop, 100);
});

test("a page that gets short while it loads again gives the place back", async () => {
  open();
  scroll(800);
  show("filtered", "/data-sources?q=a", LONG);
  scroll(321);
  goBack("list", "/data-sources");
  show("list", "/data-sources", 100);
  assert.equal(content.scrollTop, 100);
  await grow(LONG);
  assert.equal(content.scrollTop, 800);
});
