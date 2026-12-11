// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { CopyField } from "../components/copy-field.tsx";
import { QuestionRow } from "./question-row.tsx";

test("Copy writes the exact question and gives the same persistent feedback as the address", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] });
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
    const address = "https://dataconnect.example/mcp";
    await act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(CopyField, { label: "Server address", value: address }),
      React.createElement(QuestionRow, { question }),
    )));
    const [addressButton, questionButton] = container.querySelectorAll("button");
    assert.ok(addressButton && questionButton);
    assert.equal(questionButton.textContent, "Copy");
    await act(async () => {
      addressButton.click();
      questionButton.click();
    });
    assert.deepEqual(copied, [address, question]);
    assert.equal(questionButton.textContent, "Copied");
    await act(async () => mock.timers.tick(2_001));
    assert.equal(addressButton.textContent, "Copied");
    assert.equal(questionButton.textContent, addressButton.textContent);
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
