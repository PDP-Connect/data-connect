// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { QuitDesktop } from "./quit-desktop.tsx";

for (const [scenario, names, expected] of [["no running sync", [], ""], ["one running sync", ["Northwind"], "Northwind is syncing. Quitting stops it. What it has copied so far is kept."], ["multiple running syncs", ["Northwind", "GitHub"], "Northwind and GitHub are syncing. Quitting stops them. What they have copied so far is kept."], ["unknown", null, "A sync may be running. Quitting stops it."], ["read rejects", null, "A sync may be running. Quitting stops it."]] as const) {
  test(`quit with ${scenario}`, async () => {
    const dom = new JSDOM('<div id="root"></div>');
    Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
    let calls = 0;
    const container = dom.window.document.getElementById("root");
    assert.ok(container);
    const root = createRoot(container);
    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(item => item.textContent === label);
      assert.ok(button, label);
      await act(async () => button.click());
    };
    try {
      await act(async () => root.render(<QuitDesktop readRunning={() => scenario === "read rejects" ? Promise.reject(new Error("unavailable")) : Promise.resolve(names)} quit={() => { calls += 1; }} />));
      await click("Quit DataConnect");
      if (names?.length === 0) {
        assert.equal(calls, 1);
        assert.equal(container.querySelector('[role="alertdialog"]'), null);
      } else {
        assert.equal(calls, 0);
        assert.ok(container.textContent?.includes("Quit while a sync is running?"));
        assert.ok(container.textContent?.includes(expected));
        await click("Keep running");
        assert.equal(calls, 0);
        await click("Quit DataConnect");
        await click("Quit");
        assert.equal(calls, 1);
      }
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
    }
  });
}
