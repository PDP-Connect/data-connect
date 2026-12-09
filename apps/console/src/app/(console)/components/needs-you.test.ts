// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act, createElement } from "react";
import { NeedActionLink, NeedListRow, NeedsYou, type NeedEntry } from "./needs-you.tsx";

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

test("Home's linked summary expands to the full group and preserves the single filled action", async () => {
  const entries: NeedEntry[] = [
    {
      id: "home", kind: "install", name: "4 data sources need installing again.", names: "Old inline summary",
      groupSummary: createElement("a", { href: "/data-sources/first" }, "First source"),
      items: ["first", "second", "third", "fourth"].map((id) => ({
        id, row: createElement(NeedListRow, { sourceId: id, children: createElement(NeedActionLink, { href: `/data-sources/${id}`, children: id }) }),
      })),
    },
    { id: "native", kind: "install", name: "2 other data sources", names: "Other A and Other B", items: [] },
  ];
  const dom = new JSDOM("<div id='root'></div>", { url: "https://console.example" });
  Object.assign(globalThis, {
    React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(NeedsYou, { entries, label: "Needs you" })));
    const home = host.querySelector(".rr-g-home-need-copy");
    assert.equal(home?.querySelector("a")?.textContent, "First source");
    assert.match(host.textContent ?? "", /Other A and Other B/);
    assert.doesNotMatch(host.textContent ?? "", /Old inline summary/);
    const review = host.querySelector<HTMLButtonElement>('button[aria-label="Review 4 data sources need installing again."]');
    assert.ok(review);
    assert.equal(host.querySelectorAll('[data-tone="filled"]').length, 1);
    await act(async () => review.click());
    assert.equal(review.getAttribute("aria-expanded"), "true");
    assert.equal(host.querySelectorAll('[data-source-row]').length, 4);
    assert.equal(host.querySelector('.rr-g-home-need-copy a'), null);
    assert.equal(host.querySelectorAll('[data-tone="filled"]').length, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
