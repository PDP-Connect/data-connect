// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { publicError } from "./reachability-errors.ts";

// Settings' Remote access row, drawn: when it is marked for attention it also says what to do (R17 item 2).
let answer: unknown = null;
mock.module(new URL("./reachability-client.ts", import.meta.url).href, { namedExports: { requestReachability: async () => answer } });

async function row(read: unknown) {
  answer = read;
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings" });
  Object.assign(globalThis, { React, window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = dom.window.document.querySelector("#root"); assert.ok(container);
  const root = createRoot(container);
  try {
    const { RemoteAccessRow } = await import("./remote-access-row.tsx");
    await act(async () => root.render(createElement(RemoteAccessRow, {})));
    await act(async () => {});
    return { text: container.textContent ?? "", attention: container.querySelector('[data-tone="attention"]') !== null };
  } finally { await act(async () => root.unmount()); dom.window.close(); }
}

test("a stopped background service is neutral on the row and the row says what to do", async () => {
  const shown = await row({ ok: false, ...publicError("host_supervisor_unavailable") });
  // A failed read cannot tell whether remote access was on, so the row stays neutral.
  assert.equal(shown.attention, false);
  assert.match(shown.text, /DataConnect can’t check remote access right now\. Quit DataConnect and open it again\./);
});

test("a read the card cannot name is plain words with no mark", async () => {
  const shown = await row({ ok: false, ...publicError("not_a_known_code") });
  assert.equal(shown.attention, false);
  assert.match(shown.text, /Could not check/);
});

test("remote access that is off is plain words with no mark", async () => {
  const shown = await row({ ok: true, data: { routes: [], reasons: {} } });
  assert.equal(shown.attention, false);
  assert.match(shown.text, /Remote accessOff/);
});
