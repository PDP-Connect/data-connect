// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
(globalThis as typeof globalThis & { React: typeof React; IS_REACT_ACT_ENVIRONMENT: boolean }).React = React;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("the page dims while the desktop password window is open and clears when it closes", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://127.0.0.1:4310" });
  const oldDocument = globalThis.document;
  const oldWindow = globalThis.window;
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  const root = createRoot(document.getElementById("root")!);
  try {
    const { PasswordWindowScrim, PASSWORD_WINDOW_CLOSED_EVENT, PASSWORD_WINDOW_OPENED_EVENT } = await import("./password-window-scrim.tsx");
    await act(async () => { root.render(<PasswordWindowScrim />); });
    assert.equal(document.querySelector("[data-password-window-scrim]"), null);

    await act(async () => { window.dispatchEvent(new window.Event(PASSWORD_WINDOW_OPENED_EVENT)); });
    const scrim = document.querySelector("[data-password-window-scrim]");
    assert.ok(scrim, "the overlay shows");
    assert.match(scrim.className, /\bfixed\b.*\binset-0\b.*\bbg-scrim\b/);
    assert.equal(scrim.textContent, "Set your password in the other window.");

    await act(async () => { window.dispatchEvent(new window.Event(PASSWORD_WINDOW_CLOSED_EVENT)); });
    assert.equal(document.querySelector("[data-password-window-scrim]"), null);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, { document: oldDocument, window: oldWindow });
    dom.window.close();
  }
});

test("the event names match the ones the desktop app sends", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { PASSWORD_WINDOW_CLOSED_EVENT, PASSWORD_WINDOW_OPENED_EVENT } = await import("./password-window-scrim.tsx");
  const rust = readFileSync(fileURLToPath(new URL("../../../../../../src-tauri/src/owner_credential.rs", import.meta.url)), "utf8");
  assert.ok(rust.includes(`new Event('${PASSWORD_WINDOW_OPENED_EVENT}')`));
  assert.ok(rust.includes(`new Event('${PASSWORD_WINDOW_CLOSED_EVENT}')`));
});
