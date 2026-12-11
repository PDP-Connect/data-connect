// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QuestionRow } from "./question-row.tsx";

test("Copy puts the exact question text on the clipboard", async () => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const oldClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  const copied: string[] = [];
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: (text: string) => { copied.push(text); return Promise.resolve(); } },
  });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    const question = "What did I write about the river?";
    await act(async () => root.render(React.createElement(QuestionRow, { question })));
    const button = dom.window.document.querySelector("button");
    assert.ok(button);
    assert.equal(button.textContent, "Copy");
    await act(async () => button.click());
    assert.deepEqual(copied, [question]);
    assert.equal(button.textContent, "Copied");
  } finally {
    await act(async () => root.unmount());
    if (oldClipboard) {
      Object.defineProperty(globalThis.navigator, "clipboard", oldClipboard);
    } else {
      Reflect.deleteProperty(globalThis.navigator, "clipboard");
    }
    dom.window.close();
  }
});
