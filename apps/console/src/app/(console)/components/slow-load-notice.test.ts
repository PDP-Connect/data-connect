// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { LoadingRegion } from "./route-loading.tsx";

test("a long read shows a message only after eight seconds", async (t) => {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const globals = { React, window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  Object.assign(globalThis, globals);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const container = window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  await act(() => root.render(createElement(LoadingRegion, { children: createElement("h1", null, "Explore"), label: "records", showSlowLoad: true })));
  await act(() => t.mock.timers.tick(7999));
  assert.doesNotMatch(container.textContent ?? "", /taking longer/i);
  await act(() => t.mock.timers.tick(1));
  assert.match(container.textContent ?? "", /Explore.*taking longer/i);
  assert.equal(container.querySelector("[aria-busy] [role=status]"), null);
});
