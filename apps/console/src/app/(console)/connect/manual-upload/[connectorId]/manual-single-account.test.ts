// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { act } from "react";
import { JSDOM } from "jsdom";

test("choosing the only existing source sends that account's id", async () => {
  const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", { url: "https://console.example/connect/manual-upload/archive" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLSelectElement: dom.window.HTMLSelectElement, HTMLButtonElement: dom.window.HTMLButtonElement, FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  const original = globalThis.XMLHttpRequest;
  let requestUrl: string | null = null;
  Object.assign(globalThis, { XMLHttpRequest: class {
    upload = {};
    open(_method: string, url: string) { requestUrl = url; }
    setRequestHeader() {}
    send() { throw new Error("Stop after observing the upload target"); }
  } });
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(React.createElement(ManualUploadForm, {
      existingSources: [{ connection_id: "account-1", display_name: "Personal archive", detail: "Personal" }],
      name: "Archive", setup: { connector_id: "archive", display_name: "Archive", accepted_file_extensions: [".zip"], accepted_file_names: [], validation_expectations: [] },
    })));
    await act(async () => container.querySelector<HTMLInputElement>('input[name="source_target"][value="existing"]')!.click());
    const file = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(file, "files", { value: [new dom.window.File(["archive"], "export.zip")] });
    await act(async () => container.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.ok(requestUrl, `The selected existing account was rejected before upload: ${container.textContent}`);
    assert.equal(new URL(String(requestUrl)).searchParams.get("connection_id"), "account-1");
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, { XMLHttpRequest: original });
    dom.window.close();
  }
});

test("the file chooser is disabled until the import finishes", async () => {
  const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", { url: "https://console.example/connect/manual-upload/archive" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLSelectElement: dom.window.HTMLSelectElement, HTMLButtonElement: dom.window.HTMLButtonElement, FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  const original = globalThis.XMLHttpRequest;
  Object.assign(globalThis, { XMLHttpRequest: class { upload = {}; open() {} setRequestHeader() {} send() {} } });
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(React.createElement(ManualUploadForm, { existingSources: [], name: "Archive", setup: { connector_id: "archive", display_name: "Archive", accepted_file_extensions: [".zip"], accepted_file_names: [], validation_expectations: [] } })));
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    assert.equal(input.disabled, false);
    Object.defineProperty(input, "files", { value: [new dom.window.File(["archive"], "export.zip")] });
    await act(async () => container.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(input.disabled, true);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, { XMLHttpRequest: original });
    dom.window.close();
  }
});
