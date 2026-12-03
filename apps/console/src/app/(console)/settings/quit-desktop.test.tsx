// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";

// One window for the file, installed before the dialog library loads: it reads
// the browser globals when it is first imported.
const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
const globals: Record<string, unknown> = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
for (const name of Object.getOwnPropertyNames(dom.window)) {
  if (!(name in globalThis) && !(name in globals)) globals[name] = (dom.window as unknown as Record<string, unknown>)[name];
}
for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });

const doc = dom.window.document;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
const UPLOADING = (name: string) => `${name} is uploading. Quitting stops it, and you will need to import it again.`;

async function mountQuit(props: { names: readonly string[] | null | "rejects"; uploads?: readonly string[] }) {
  const { QuitDesktop } = await import("./quit-desktop.tsx");
  doc.body.innerHTML = '<div id="root"></div>';
  const container = doc.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  const calls = { quit: 0 };
  await act(async () => root.render(<QuitDesktop quit={() => { calls.quit += 1; }} readRunning={() => props.names === "rejects" ? Promise.reject(new Error("unavailable")) : Promise.resolve(props.names)} readUploads={() => props.uploads ?? []} />));
  const button = (label: string) => [...doc.querySelectorAll("button")].find(item => item.textContent === label);
  const click = async (label: string) => { const found = button(label); assert.ok(found, label); await act(async () => found.click()); };
  const dialog = () => doc.querySelector('[role="dialog"]');
  return { calls, click, dialog, button, async cleanup() { await act(async () => root.unmount()); } };
}

for (const [scenario, names, expected] of [
  ["one running sync", ["Northwind"], "Northwind is syncing. Quitting stops it. What it has copied so far is kept."],
  ["multiple running syncs", ["Northwind", "GitHub"], "Northwind and GitHub are syncing. Quitting stops them. What they have copied so far is kept."],
  ["unknown", null, "A sync may be running. Quitting stops it."],
  ["read rejects", "rejects", "A sync may be running. Quitting stops it."],
] as const) {
  test(`quit with ${scenario}`, async () => {
    const view = await mountQuit({ names });
    try {
      await view.click("Quit DataConnect");
      assert.equal(view.calls.quit, 0);
      assert.ok(doc.body.textContent?.includes("Quit while a sync is running?"));
      assert.ok(doc.body.textContent?.includes(expected));
      await view.click("Keep running");
      assert.equal(view.calls.quit, 0);
      await view.click("Quit DataConnect");
      await view.click("Quit");
      assert.equal(view.calls.quit, 1);
    } finally { await view.cleanup(); }
  });
}

test("quit with nothing running quits without a question", async () => {
  const view = await mountQuit({ names: [] });
  try {
    await view.click("Quit DataConnect");
    assert.equal(view.calls.quit, 1);
    assert.equal(view.dialog(), null);
  } finally { await view.cleanup(); }
});

test("the quit question is a dialog over the page: focus on Keep running, Escape keeps running, focus returns to Quit", async () => {
  const view = await mountQuit({ names: ["Northwind"] });
  try {
    const trigger = view.button("Quit DataConnect");
    assert.ok(trigger);
    await act(async () => trigger.focus());
    await view.click("Quit DataConnect");
    assert.ok(view.dialog(), "dialog open");
    await settle();
    assert.equal(doc.activeElement?.textContent, "Keep running");
    await act(async () => { doc.activeElement?.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle();
    assert.equal(view.dialog(), null, "Escape closes it");
    assert.equal(view.calls.quit, 0, "Escape keeps running");
    assert.equal(doc.activeElement?.textContent, "Quit DataConnect", "focus returns to the Quit button");
  } finally { await view.cleanup(); }
});

test("Keep running closes the dialog and returns focus to the Quit button", async () => {
  const view = await mountQuit({ names: ["Northwind"] });
  try {
    await view.click("Quit DataConnect");
    await view.click("Keep running");
    await settle();
    assert.equal(view.dialog(), null);
    assert.equal(doc.activeElement?.textContent, "Quit DataConnect");
  } finally { await view.cleanup(); }
});

test("an upload in progress asks before quitting, with the exact words", async () => {
  const view = await mountQuit({ names: [], uploads: ["export.zip"] });
  try {
    await view.click("Quit DataConnect");
    assert.equal(view.calls.quit, 0);
    assert.ok(doc.body.textContent?.includes(UPLOADING("export.zip")));
    await view.click("Quit");
    assert.equal(view.calls.quit, 1);
  } finally { await view.cleanup(); }
});

test("running syncs and uploads are both named in one question", async () => {
  const view = await mountQuit({ names: ["Northwind"], uploads: ["a.zip", "b.zip"] });
  try {
    await view.click("Quit DataConnect");
    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("Northwind is syncing."));
    assert.ok(text.includes(UPLOADING("a.zip")));
    assert.ok(text.includes(UPLOADING("b.zip")));
  } finally { await view.cleanup(); }
});

test("the title names what is running: a file when only an upload is, a sync when one is", async () => {
  const uploadOnly = await mountQuit({ names: [], uploads: ["export.zip"] });
  try {
    await uploadOnly.click("Quit DataConnect");
    assert.equal(doc.querySelector('[data-slot="dialog-title"]')?.textContent, "Quit while a file is uploading?");
  } finally { await uploadOnly.cleanup(); }
  const both = await mountQuit({ names: ["Northwind"], uploads: ["export.zip"] });
  try {
    await both.click("Quit DataConnect");
    assert.equal(doc.querySelector('[data-slot="dialog-title"]')?.textContent, "Quit while a sync is running?");
  } finally { await both.cleanup(); }
});
