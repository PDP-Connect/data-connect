// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

/** `Node.DOCUMENT_POSITION_FOLLOWING`: the other node comes after this one in the page. */
const DOCUMENT_POSITION_FOLLOWING = 4;

async function withField(ui: React.ReactElement, check: (container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>');
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(ui));
    await check(container);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
}

test("a new-password box says what it takes under the box before anyone types, and Show reveals what was typed", async () => {
  const { NewPasswordField } = await import("./new-password-field.tsx");
  await withField(<NewPasswordField id="choose" label="Password" name="password" />, async (container) => {
    const input = container.querySelector<HTMLInputElement>("input#choose");
    assert.ok(input);
    assert.equal(input.type, "password");
    assert.equal(input.autocomplete, "new-password");
    // Under the box, said before typing, and tied to the box for a screen reader.
    const hint = container.querySelector("#choose-hint");
    assert.equal(hint?.textContent, "At least 15 characters.");
    assert.equal(input.getAttribute("aria-describedby"), "choose-hint");
    assert.ok(hint && input.compareDocumentPosition(hint) & DOCUMENT_POSITION_FOLLOWING, "the hint follows the box");

    input.value = "maple-orbit-canyon-velvet";
    const show = [...container.querySelectorAll("button")].find((button) => button.textContent === "Show");
    assert.ok(show);
    assert.equal(show.getAttribute("aria-pressed"), "false");
    await React.act(async () => show.click());
    assert.equal(input.type, "text");
    assert.equal(input.value, "maple-orbit-canyon-velvet", "what was typed is still there");
    assert.equal(show.textContent, "Hide");
    assert.equal(show.getAttribute("aria-pressed"), "true");
    await React.act(async () => show.click());
    assert.equal(input.type, "password");
  });
});

test("a box that repeats a password already described has Show but no second hint", async () => {
  const { NewPasswordField } = await import("./new-password-field.tsx");
  await withField(<NewPasswordField hint={false} id="again" label="Confirm new password" />, async (container) => {
    assert.equal(container.querySelector("#again-hint"), null);
    assert.equal(container.querySelector("input#again")?.hasAttribute("aria-describedby"), false);
    assert.doesNotMatch(container.textContent ?? "", /At least/);
    assert.ok([...container.querySelectorAll("button")].some((button) => button.textContent === "Show"));
  });
});
