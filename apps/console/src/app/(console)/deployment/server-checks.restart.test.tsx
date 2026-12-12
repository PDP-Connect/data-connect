// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// Risk: the restart steps named "whoever installed it", one of four names for the role the sweep ruled into one.
// Oracle: the page a person opens: press the check's row and read the steps it gives.
test("the restart steps name no person to ask", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/server-checks" });
  const globals = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  try {
    Object.assign(globalThis, globals);
    const { createRoot } = await import("react-dom/client");
    const { ServerChecksView } = await import("./server-checks.tsx");
    const container = dom.window.document.querySelector("#root") as HTMLElement;
    const root = createRoot(container);
    await act(async () =>
      root.render(<ServerChecksView rows={[{ id: "search", name: "Search", sentence: "Search needs a restart.", status: "warn", action: "Restart DataConnect." }]} />)
    );
    const row = [...container.querySelectorAll("button")].find(candidate => candidate.textContent?.includes("Search"));
    assert.ok(row, "the check's row is a button");
    await act(async () => row.click());
    const steps = container.querySelector('[role="status"]:not(.rr-g-verdict)')?.textContent ?? container.textContent ?? "";
    assert.match(steps, /On the computer that runs DataConnect, quit and reopen the app\. If it runs as a service, restart that service\./);
    assert.doesNotMatch(container.textContent ?? "", /whoever installed/i);
    await act(async () => root.unmount());
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
