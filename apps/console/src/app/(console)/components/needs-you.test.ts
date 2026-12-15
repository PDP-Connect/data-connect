// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act, createElement } from "react";
import { readFileSync } from "node:fs";
import { NeedActionLink, NeedListRow, NeedsYou, OpenNeedOnArrival, type NeedEntry } from "./needs-you.tsx";

test("Review opens one need group at a time and its source actions remain outlined", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://console.example" });
  Object.assign(globalThis, {
    React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const item = (id: string, label: string) => ({
    id,
    row: createElement(NeedListRow, {
      children: createElement(NeedActionLink, { href: `/data-sources/${id}`, children: label }),
    }),
  });
  const entries: NeedEntry[] = [
    { id: "waiting", kind: "waiting", name: "Finish a step", names: "Library and Photos", items: [item("a", "Enter a code"), item("b", "Finish setup")] },
    { id: "stopped", kind: "stopped", name: "Sync stopped", names: "Mail and Calendar", items: [item("c", "Try again"), item("d", "Check sync")] },
  ];
  const review = () => [...container.querySelectorAll<HTMLButtonElement>("button[data-slot='button']")];

  try {
    await act(async () => root.render(createElement(NeedsYou, { entries, label: "Needs you" })));
    assert.deepEqual(review().map((button) => button.textContent), ["Review", "Review"]);
    assert.equal(container.querySelectorAll("a").length, 0);
    const [first, second] = review();
    assert.ok(first && second);
    assert.equal(first.getAttribute("data-tone"), "filled");
    assert.equal(second.getAttribute("data-tone"), "outlined");

    await act(async () => first.click());
    assert.equal(first.textContent, "Hide");
    assert.equal(first.getAttribute("aria-expanded"), "true");
    assert.deepEqual([...container.querySelectorAll("a.pdpp-btn--ghost")].map((link) => link.textContent), ["Enter a code", "Finish setup"]);

    await act(async () => second.click());
    assert.equal(first.textContent, "Review");
    assert.equal(first.getAttribute("aria-expanded"), "false");
    assert.deepEqual([...container.querySelectorAll("a")].map((link) => link.textContent), ["Try again", "Check sync"]);

    await act(async () => second.click());
    assert.equal(container.querySelectorAll("a").length, 0);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

// Rows 28 and 29: one filled action in the whole box, and every data source a group names is a link to its page.
test("a group names its data sources as links and the box has one filled action", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://console.example" });
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const item = (id: string, label: string) => ({ id, row: createElement(NeedListRow, { children: createElement(NeedActionLink, { href: `/data-sources/${id}`, children: label }) }) });
  const entries: NeedEntry[] = [
    { id: "single", hasAction: true, row: createElement(NeedListRow, { children: createElement(NeedActionLink, { href: "/data-sources/s", children: "Try again" }) }) },
    { id: "waiting", kind: "waiting", name: "2 data sources are waiting for you to finish a step.", names: "Photos and Readwise", links: [{ name: "Photos", href: "/data-sources/photos" }, { name: "Readwise", href: "/data-sources/readwise" }], items: [item("photos", "Enter a code"), item("readwise", "Finish setup")] },
    { id: "stopped", kind: "stopped", name: "2 data sources stopped syncing.", names: "Mail and Calendar", links: [{ name: "Mail", href: "/data-sources/mail" }, { name: "Calendar", href: "/data-sources/calendar" }], items: [item("mail", "Try again"), item("calendar", "Check sync")] },
  ];
  const filled = () => [...container.querySelectorAll(".pdpp-btn")].filter((control) => !control.classList.contains("pdpp-btn--ghost")).length;
  try {
    await act(async () => root.render(createElement(NeedsYou, { entries, label: "Needs you" })));
    assert.equal(filled(), 1, "one filled action");
    const names = [...container.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")]).filter(([text]) => ["Photos", "Readwise", "Mail", "Calendar"].includes(text ?? ""));
    assert.deepEqual(names, [["Photos", "/data-sources/photos"], ["Readwise", "/data-sources/readwise"], ["Mail", "/data-sources/mail"], ["Calendar", "/data-sources/calendar"]]);
    assert.match(container.textContent ?? "", /Photos and Readwise/);
    const review = [...container.querySelectorAll<HTMLButtonElement>("button[data-slot='button']")].find((button) => button.getAttribute("aria-label") === "Review 2 data sources are waiting for you to finish a step.");
    assert.ok(review);
    await act(async () => review.click());
    assert.equal(filled(), 1, "still one filled action with a group open");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test("opening a group on arrival does not remount a sibling filter beside NeedsYou", async () => {
  const page = readFileSync(new URL("../data-sources/page.tsx", import.meta.url), "utf8");
  assert.ok(!page.includes("key={openNeed"), "the page must not remount the list when the opened group changes");
  const dom = new JSDOM("<div id='root'></div>", { url: "https://console.example" });
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const { useState } = React;
  function Filter() {
    const [query, setQuery] = useState("");
    return createElement("input", { "aria-label": "Filter", onChange: (event: { target: { value: string } }) => setQuery(event.target.value), value: query });
  }
  const entries: NeedEntry[] = [{
    id: "install", kind: "install", name: "2 data sources need installing again.", names: "Orders and Photos",
    items: [
      { id: "orders", row: createElement(NeedListRow, { children: "Orders" }) },
      { id: "photos", row: createElement(NeedListRow, { children: "Photos" }) },
    ],
  }];
  const view = (kind: "install" | null) => createElement(OpenNeedOnArrival, {
    kind,
    children: [createElement(Filter, { key: "filter" }),
      createElement(NeedsYou, { key: "needs", entries, label: "Needs you" })],
  });
  try {
    await act(async () => root.render(view(null)));
    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "ord");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(input.value, "ord");
    assert.equal(container.querySelector("button")?.getAttribute("aria-expanded"), "false");
    // Arriving from Home with ?need=install re-renders with the group named; a sibling filter is not remounted.
    await act(async () => root.render(view("install")));
    assert.equal(container.querySelector<HTMLInputElement>("input")?.value, "ord", "the sibling filter is not remounted");
    assert.equal(container.querySelector("button")?.getAttribute("aria-expanded"), "true", "the install group opens");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
