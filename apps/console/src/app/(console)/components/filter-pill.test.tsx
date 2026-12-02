// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";

// next/link needs a browser router; a plain anchor that records `scroll` as data-scroll stands in.
mock.module("next/link", {
  defaultExport: ({ children, scroll, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { scroll?: boolean }) => (
    <a {...rest} data-scroll={String(scroll)}>{children}</a>
  ),
});
(globalThis as typeof globalThis & { React: typeof React; IS_REACT_ACT_ENVIRONMENT: boolean }).React = React;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OPTIONS = [
  { href: "/explore?sort=a", label: "Best match", selected: false },
  { href: "/explore?sort=b", label: "Newest first", selected: true },
];

async function withOpenPill(label: string, run: (dom: JSDOM) => void) {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: "https://console.example" });
  const old = { document: globalThis.document, window: globalThis.window };
  const names = ["HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "FocusEvent", "PointerEvent", "ShadowRoot", "getComputedStyle", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame", "DocumentFragment", "HTMLInputElement", "HTMLButtonElement", "SVGElement", "CSS"];
  const had = new Map<string, PropertyDescriptor | undefined>();
  for (const name of names) {
    had.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value: (dom.window as unknown as Record<string, unknown>)[name], writable: true });
  }
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  const root = createRoot(document.getElementById("root") as HTMLElement);
  try {
    const { FilterPill } = await import("./filter-pill.tsx");
    await act(async () => { root.render(<FilterPill label={label} options={OPTIONS} />); });
    const trigger = document.querySelector("button") as HTMLButtonElement;
    await act(async () => { trigger.click(); });
    run(dom);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, old); dom.window.close();
    for (const [name, descriptor] of had) {
      if (descriptor) { Object.defineProperty(globalThis, name, descriptor); } else { delete (globalThis as Record<string, unknown>)[name]; }
    }
  }
}

test("the pill shows the chosen option and reads it out with its label", async () => {
  await withOpenPill("Sort", () => {
    const trigger = document.querySelector("button") as HTMLButtonElement;
    assert.equal(trigger.getAttribute("aria-label"), "Sort: Newest first");
    assert.equal(trigger.textContent?.includes("Newest first"), true);
  });
});

test("the open list links to each option, marks the chosen one and is named for what it does", async () => {
  await withOpenPill("Sort", () => {
    const popup = document.querySelector('[aria-label="Sort by"]');
    assert.ok(popup, "a sort list is named 'Sort by'");
    const links = [...document.querySelectorAll("a")];
    assert.deepEqual(links.map((a) => a.getAttribute("href")), ["/explore?sort=a", "/explore?sort=b"]);
    assert.deepEqual(links.map((a) => a.getAttribute("aria-current")), [null, "true"]);
  });
});

test("a filter list is named 'Filter by' its label", async () => {
  await withOpenPill("Data source", () => {
    assert.ok(document.querySelector('[aria-label="Filter by data source"]'));
  });
});

test("the pill's links keep the page where it is", async () => {
  await withOpenPill("Sort", () => {
    const scrolls = [...document.querySelectorAll("a")].map((a) => a.getAttribute("data-scroll"));
    assert.deepEqual(scrolls, ["false", "false"]);
  });
});
