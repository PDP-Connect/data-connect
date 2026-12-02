// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { RunDetailPoller } from "./run-detail-poller.tsx";

test("run refresh pauses in the background, refreshes on return, and stops at completion", async (t) => {
  const { window } = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = { React, window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  Object.assign(globalThis, globals);
  t.mock.timers.enable({ apis: ["setInterval"] });
  let visible = true;
  Object.defineProperty(window.document, "visibilityState", { get: () => visible ? "visible" : "hidden" });
  const refresh = t.mock.fn();
  const router = { refresh } as React.ContextType<typeof AppRouterContext>;
  const root = createRoot(window.document.querySelector("#root")!);
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  const render = (enabled: boolean) => root.render(createElement(AppRouterContext.Provider, { value: router }, createElement(RunDetailPoller, { enabled })));
  const setVisible = (next: boolean) => {
    visible = next;
    window.document.dispatchEvent(new window.Event("visibilitychange"));
  };
  await act(() => render(true));
  t.mock.timers.tick(3000);
  assert.equal(refresh.mock.callCount(), 1);
  setVisible(false);
  t.mock.timers.tick(9000);
  assert.equal(refresh.mock.callCount(), 1);
  setVisible(true);
  assert.equal(refresh.mock.callCount(), 2);
  t.mock.timers.tick(3000);
  assert.equal(refresh.mock.callCount(), 3);
  await act(() => render(false));
  setVisible(false);
  setVisible(true);
  t.mock.timers.tick(9000);
  assert.equal(refresh.mock.callCount(), 3);
});
