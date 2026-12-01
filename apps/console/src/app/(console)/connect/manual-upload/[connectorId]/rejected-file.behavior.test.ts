// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { act } from "react";
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, {
  React,
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  HTMLSelectElement: dom.window.HTMLSelectElement,
  FormData: dom.window.FormData,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });

test("a rejected file creates no import or receipt and explains the retained copy", async () => {
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  let requests = 0;
  const original = globalThis.XMLHttpRequest;
  Object.assign(globalThis, {
    XMLHttpRequest: class {
      constructor() {
        requests++;
        throw new Error("Rejected files must never upload");
      }
    },
  });
  try {
    await act(async () =>
      root.render(
        React.createElement(ManualUploadForm, {
          name: "Archive",
          existingSources: [],
          setup: {
            connector_id: "archive",
            display_name: "Archive",
            accepted_file_extensions: [".zip"],
            accepted_file_names: [],
            validation_expectations: ["Valid archive"],
          },
        }),
      ),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    assert.ok(input);
    Object.defineProperty(input, "files", { value: [new dom.window.File(["bad"], "wrong.txt")] });
    await act(async () =>
      container
        .querySelector("form")!
        .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })),
    );
    assert.equal(requests, 0);
    assert.ok(container.querySelector('[role="alert"]'));
    assert.equal(container.querySelector('[data-testid="manual-upload-preview"]'), null);
    assert.equal(container.querySelector('a[href*="/connect/status/"]'), null);
    assert.ok(container.textContent?.includes("DataConnect saves a copy of your imported records."));
  } finally {
    Object.assign(globalThis, { XMLHttpRequest: original });
    await act(async () => root.unmount());
    container.remove();
    dom.window.close();
  }
});
