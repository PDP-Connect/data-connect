// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// Risk: a fold drawn as a bare indented label reads as a heading with nothing under it (invite intro, "What that means").
// Oracle: the markup a person's browser gets: a button that says it controls a closed region, with a marker that turns
// when it opens, as on the approval page's "What happens to data it has read".
test("a fold shows a marker beside its label, and the marker turns when it opens", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const globals = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  try {
    Object.assign(globalThis, globals);
    const { createRoot } = await import("react-dom/client");
    const { Disclosure } = await import("./disclosure.tsx");
    const container = dom.window.document.querySelector("#root") as HTMLElement;
    const root = createRoot(container);
    await act(async () => root.render(<Disclosure label="What that means"><p>Detail</p></Disclosure>));
    const button = container.querySelector("button") as HTMLButtonElement;
    const marker = button.querySelector('span[aria-hidden="true"]');
    assert.ok(marker, "a marker sits inside the button");
    assert.equal(button.textContent, "What that means", "the marker adds no words");
    assert.equal(button.getAttribute("aria-expanded"), "false");
    assert.equal(marker.getAttribute("data-open"), "false");
    await act(async () => button.click());
    assert.equal(button.getAttribute("aria-expanded"), "true");
    assert.equal(button.querySelector('span[aria-hidden="true"]')?.getAttribute("data-open"), "true");
    await act(async () => root.unmount());
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
