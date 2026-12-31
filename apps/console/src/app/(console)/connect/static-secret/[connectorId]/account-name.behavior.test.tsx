// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The import form: the name of a second account, and a file that comes with a folder. */

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, {
  React,
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  FormData: dom.window.FormData,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const setup = {
  accepted_file_extensions: [], accepted_file_names: ["backup.db"], acquisition_methods: [], directory_field: "folder",
  folder_selection: false, help_text: null, label: "Backup file", max_file_bytes: null,
};

async function mount(askNameFor?: string, own: Partial<typeof setup> = {}) {
  const { createRoot } = await import("react-dom/client");
  const { ConnectionFileUploadForm } = await import("./connection-file-upload-form.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <ConnectionFileUploadForm allowSkip askNameFor={askNameFor} connectorId="invented" fields={[]} setup={{ ...setup, ...own }} skip={() => undefined} skipDraft={() => undefined} />,
  ));
  return { container, close: () => act(async () => { root.unmount(); container.remove(); }) };
}

test("the import page asks for a name when another account exists, and sends it with the new account", async (t) => {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ error: { message: "Stopped here." } }), { status: 503 });
  });
  const { container, close } = await mount("Invented");
  t.after(close);
  const name = container.querySelector<HTMLInputElement>("#connection-upload-name")!;
  assert.ok(name);
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(name, "Invented, work");
    name.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  const file = container.querySelector<HTMLInputElement>("#connection-upload-file")!;
  Object.defineProperty(file, "files", { configurable: true, value: [Object.assign(new File(["x"], "backup.db"), { webkitRelativePath: "" })] });
  await act(async () => { file.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
  await act(async () => { file.form!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  assert.deepEqual(sent, [{ url: "/_ref/connectors/invented/draft-connection", body: { setup_fields: {}, display_name: "Invented, work" } }]);
  // Continuing without a file keeps the name too.
  assert.equal(container.querySelector<HTMLInputElement>('input[type="hidden"][name="display_name"]')?.value, "Invented, work");
});

test("a first account is not asked for a name", async (t) => {
  const { container, close } = await mount();
  t.after(close);
  assert.equal(container.querySelector("#connection-upload-name"), null);
});

test("a file without its folder says so before the import", async (t) => {
  const { container, close } = await mount(undefined, { folder_selection: true });
  t.after(close);
  const notice = "No folder chosen. This import brings only what is in the file.";
  assert.match(container.textContent, /The folder that goes with this file/);
  assert.doesNotMatch(container.textContent, new RegExp(notice));
  async function choose(id: string, files: File[]) {
    const input = container.querySelector<HTMLInputElement>(id)!;
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => { input.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
  }
  await choose("#connection-upload-file", [Object.assign(new File(["x"], "backup.db"), { webkitRelativePath: "" })]);
  assert.match(container.textContent, new RegExp(notice));
  await choose("#connection-upload-folder", [Object.assign(new File(["x"], "a.jpg"), { webkitRelativePath: "" })]);
  assert.match(container.textContent, /doesn’t say where the files belong/);
  assert.equal(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
  await choose("#connection-upload-folder", [Object.assign(new File(["x"], "a.jpg"), { webkitRelativePath: "Media/a.jpg" })]);
  assert.doesNotMatch(container.textContent, new RegExp(notice));
  assert.equal(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, false);
});
