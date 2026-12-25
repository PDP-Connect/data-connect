// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The greyed "Remove and delete records" button is named, for a screen reader, by the field label that
 * says what turns it on; no second line repeats it. The real component renders in jsdom; only the server action is replaced.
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
let refusal: string | undefined;
mock.module(new URL("./actions.ts", import.meta.url).href, {
  namedExports: {
    removeConnectionInPlaceAction: async () => refusal,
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

async function mounted(run: (container: HTMLElement) => Promise<void>, props: { inactive?: boolean; neverConnected?: boolean } = {}) {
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
          ...props,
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
  const found = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove and delete records");
  assert.ok(found, "expected the delete button");
  return found;
}

test("the greyed delete button is described by the confirm label, said once", async () => {
  await mounted(async (container) => {
    const button = deleteButton(container);
    assert.equal(button.disabled, true);
    const reasonId = button.getAttribute("aria-describedby");
    assert.ok(reasonId, "the button points at its reason");
    const reason = dom.window.document.getElementById(reasonId);
    assert.equal(reason?.textContent, "Type Pocket Notes to confirm.");
    assert.doesNotMatch(container.textContent ?? "", /to turn this on/);
  });
});

test("the description is gone once the name is typed, and the button is live", async () => {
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

test("a source with nothing to erase is deleted without its name, and the form tells the server that", async () => {
  await mounted(async (container) => {
    const form = container.querySelector<HTMLFormElement>("form");
    assert.ok(form);
    const sent = Object.fromEntries(new dom.window.FormData(form).entries());
    assert.equal(sent.nothing_to_erase, "yes");
    assert.equal(sent.remove_choice, "erase");
    assert.equal(sent.confirm_delete, "conn_1");
    assert.equal("typed_name" in sent, false);
  }, { inactive: true, neverConnected: true });
});

test("after the server finds something to erase, the form asks for the name", async () => {
  refusal = "It was not removed.";
  // React reads the form with the page's own FormData.
  const nodeFormData = globalThis.FormData;
  globalThis.FormData = dom.window.FormData as unknown as typeof FormData;
  try {
    await mounted(async (container) => {
      const form = container.querySelector<HTMLFormElement>("form");
      assert.ok(form);
      await act(async () => form.requestSubmit());
      assert.match(container.textContent ?? "", /It was not removed\./);
      assert.equal(container.querySelector('input[name="nothing_to_erase"]'), null);
      assert.ok(container.querySelector("#confirm-delete-input"));
      assert.doesNotMatch(container.textContent ?? "", /nothing to erase/);
    }, { inactive: true, neverConnected: true });
  } finally {
    refusal = undefined;
    globalThis.FormData = nodeFormData;
  }
});

test("a source that may hold records never says there is nothing to erase", async () => {
  await mounted(async (container) => {
    assert.equal(container.querySelector('input[name="nothing_to_erase"]'), null);
    assert.ok(container.querySelector("#confirm-delete-input"));
  }, { inactive: true });
});
