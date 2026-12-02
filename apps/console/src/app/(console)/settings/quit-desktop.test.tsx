// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { QuitDesktop } from "./quit-desktop.tsx";

test("desktop settings offers Quit and calls the desktop action", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  let calls = 0;
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<QuitDesktop quit={() => { calls += 1; }} />));
    assert.ok(dom.window.document.body.textContent?.includes("DataConnect keeps running when you close this window, so syncs and your assistant keep working."));
    const button = [...dom.window.document.querySelectorAll("button")].find(item => item.textContent === "Quit DataConnect");
    assert.ok(button);
    await act(async () => button.click());
    assert.equal(calls, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
