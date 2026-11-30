// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import { act } from "react";
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><body></body>", { url: "https://console.example" });
Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
const modules = Promise.all([import("react-dom/client"), import("./row.tsx"), import("./button.tsx")]);

for (const external of [false, true]) {
  for (const trailingLink of [false, true]) {
    test(`a ${external ? "browser" : "page"} row link keeps its ${trailingLink ? "link" : "button"} action outside the anchor`, async () => {
      const [{ createRoot }, { Row }, { Button }] = await modules;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        const action = trailingLink ? React.createElement("a", { href: "/remove" }, "Remove") : React.createElement(Button, null, "Remove");
        await act(async () => root.render(React.createElement(Row, { name: "Work archive", href: "/sources/account-1", external, action })));
        assert.equal(Boolean(container.querySelector("a button, a a")), false, "navigation must not contain a second interactive target");
        assert.equal(container.querySelectorAll("a, button").length, 2);
        assert.equal(container.querySelector('a[href="/sources/account-1"]')?.textContent, "Work archive");
      } finally { await act(async () => root.unmount()); container.remove(); }
    });
  }
}
test("a trailing action does not activate the row button", async () => {
  const [{ createRoot }, { Row }, { Button }] = await modules;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let opened = 0;
  let removed = 0;
  try {
    await act(async () => root.render(React.createElement(Row, { name: "Work archive", onClick: () => opened++, action: React.createElement(Button, { onClick: () => removed++ }, "Remove") })));
    const buttons = container.querySelectorAll("button");
    await act(async () => buttons[buttons.length - 1]!.click());
    assert.equal(removed, 1);
    assert.equal(opened, 0);
    assert.equal(container.querySelector("button button"), null);
    await act(async () => buttons[0]!.click());
    assert.equal(opened, 1);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

test("split-row keyboard focus belongs to the focused target alone", async () => {
  const css = await readFile(new URL("../../../styles/grammar.css", import.meta.url), "utf8");
  assert.equal(/\.rr-g-row--split:has\(> \.rr-g-row:focus-visible\)::after/.test(css), false, "the primary ring must not enclose the independent action");
  assert.equal(/\.rr-g-row--split > \.rr-g-row:focus-visible\s*\{[^}]*outline:\s*none/.test(css), false, "the primary target retains its own focus ring");
});
