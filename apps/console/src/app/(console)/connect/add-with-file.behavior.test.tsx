// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// One button, and its label says what the press does: open Claude from the desktop window, save a file from a browser.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AddWithFile } from "./add-with-file.tsx";

async function shown(desktop: boolean) {
  const dom = new JSDOM("<main></main>", { url: "http://localhost:7664/connect-an-app?app=claude-desktop" });
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  if (desktop) Object.assign(dom.window, { __PDPP_DESKTOP_WEBVIEW__: true });
  const main = dom.window.document.querySelector("main")!;
  await act(async () => createRoot(main).render(<AddWithFile get="https://claude.com/download" help={null} />));
  return { button: main.querySelector<HTMLAnchorElement>("a.rr-g-button, a[href^='/']")!, fold: main.querySelector<HTMLElement>("[aria-expanded]")!, text: main.textContent ?? "" };
}

test("in a browser it is a download, and the next line says to open it", async () => {
  const { button, fold, text } = await shown(false);
  assert.equal(fold.textContent, "Claude did not open the file?");
  assert.equal(fold.getAttribute("aria-expanded"), "false", "most people never need it");
  assert.equal(button.textContent, "Download for Claude");
  assert.equal(button.getAttribute("href"), "/claude-extension/DataConnect.mcpb");
  assert.equal(button.getAttribute("download"), "DataConnect.mcpb");
  assert.match(text, /Open DataConnect\.mcpb from your downloads\./);
  assert.doesNotMatch(text, /Downloads folder/, "a browser may save it anywhere");
});

test("in the desktop window it opens Claude, and names the folder where the file is", async () => {
  const { button, fold, text } = await shown(true);
  assert.equal(fold.textContent, "Claude did not open?");
  assert.equal(button.textContent, "Add to Claude");
  assert.equal(button.getAttribute("href"), "/__desktop/add-to-claude");
  assert.match(text, /choose DataConnect\.mcpb in your Downloads folder/);
});

test("without the Claude app, or with an old one, there is one next step; the way with an address is one click away", async () => {
  for (const [desktop, press] of [[true, "Add to Claude"], [false, "Download for Claude"]] as const) {
    const { fold } = await shown(desktop);
    await act(async () => fold.click());
    const opened = document.getElementById(fold.getAttribute("aria-controls")!)!;
    assert.equal(opened.hidden, false);
    assert.match(opened.textContent ?? "", new RegExp(`^Get or update the Claude app, then press “${press}” again\\.`, "u"));
    assert.equal(opened.querySelector("a")?.getAttribute("href"), "https://claude.com/download");
    const other = [...document.querySelectorAll("a")].find((link) => link.textContent === "Use Claude on the web or your phone instead");
    assert.equal(other?.getAttribute("href"), "/connect-an-app?app=claude");
  }
});
