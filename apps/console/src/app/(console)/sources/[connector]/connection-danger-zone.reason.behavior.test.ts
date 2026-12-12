// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sweep D row 40: the greyed "Delete the records and remove" button says, on the line under it,
 * what turns it on. The real component renders in jsdom; only the server action is replaced.
 */

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.assign(globalThis, {
  React,
  document: dom.window.document,
  Event: dom.window.Event,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  MouseEvent: dom.window.MouseEvent,
  Node: dom.window.Node,
  window: dom.window,
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
mock.module(new URL("./actions.ts", import.meta.url).href, {
  namedExports: {
    removeConnectionInPlaceAction: async () => undefined,
    resetAndSyncConnectionAction: async () => ({ ok: true }),
  },
});
mock.module("next/navigation", {
  namedExports: {
    notFound() {},
    redirect() {},
    usePathname: () => "/sources/x",
    useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
    useSearchParams: () => new URLSearchParams(),
  },
});

async function mounted(run: (container: HTMLElement) => Promise<void>) {
  // react-dom reads `window` when it loads, so it is imported after the globals exist.
  const { createRoot } = await import("react-dom/client");
  const { ConnectionDangerZone } = await import("./connection-danger-zone.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(ConnectionDangerZone, {
          connectionId: "conn_1",
          displayName: "Pocket Notes",
          initialDialog: "delete",
          section: "remove",
        }),
      ),
    );
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

function deleteButton(container: HTMLElement): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((button) => button.textContent === "Delete the records and remove");
  assert.ok(found, "expected the delete button");
  return found;
}

test("the greyed delete button says what turns it on, in one line under it", async () => {
  await mounted(async (container) => {
    const button = deleteButton(container);
    assert.equal(button.disabled, true);
    const reasonId = button.getAttribute("aria-describedby");
    assert.ok(reasonId, "the button points at its reason");
    const reason = dom.window.document.getElementById(reasonId);
    assert.equal(reason?.textContent, "Type Pocket Notes above to turn this on.");
    assert.equal(reason?.children.length, 0, "one plain line");
  });
});

test("the reason is gone once the name is typed, and the button is live", async () => {
  await mounted(async (container) => {
    const input = container.querySelector<HTMLInputElement>("#confirm-delete-input");
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "Pocket Notes");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const button = deleteButton(container);
    assert.equal(button.disabled, false);
    assert.equal(button.getAttribute("aria-describedby"), null);
    assert.doesNotMatch(container.textContent ?? "", /to turn this on/);
  });
});
