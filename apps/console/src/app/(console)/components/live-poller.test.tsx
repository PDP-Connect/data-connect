// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { LivePoller } from "./live-poller.tsx";

test("generic live poller waits for the route transition and keeps reader state", async (t) => {
  const { window } = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = { React, window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  Object.assign(globalThis, globals);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  let visible = true;
  Object.defineProperty(window.document, "visibilityState", { get: () => visible ? "visible" : "hidden" });
  const container = window.document.querySelector("#root")!;
  const root = createRoot(container);
  let finish!: () => void;
  let commit!: React.Dispatch<React.SetStateAction<number>>;
  const refresh = t.mock.fn(() => {
    React.startTransition(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      commit(n => n + 1);
    });
  });
  const router = { refresh } as never;
  function Route({ enabled }: { enabled: boolean }) {
    const [readAt, setReadAt] = useState(0);
    commit = setReadAt;
    return createElement(AppRouterContext.Provider, { value: router },
      createElement(LivePoller, { enabled }),
      createElement("div", { id: "reader" }, createElement("input", { defaultValue: "" }),
        createElement("details", {}, createElement("summary", {}, "More"), String(readAt))));
  }
  try {
    await act(() => root.render(createElement(Route, { enabled: true })));
    const reader = container.querySelector<HTMLElement>("#reader")!;
    const input = reader.querySelector("input")!;
    const details = reader.querySelector("details")!;
    input.value = "typed draft";
    details.open = true;
    reader.scrollTop = 26;
    await act(async () => t.mock.timers.tick(3000));
    assert.equal(refresh.mock.callCount(), 1);
    await act(async () => t.mock.timers.tick(9000));
    assert.equal(refresh.mock.callCount(), 1);
    await act(() => { visible = false; window.document.dispatchEvent(new window.Event("visibilitychange")); });
    await act(async () => finish());
    await act(async () => t.mock.timers.tick(60000));
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(container.querySelector("#reader"), reader);
    assert.equal(reader.querySelector("input")?.value, "typed draft");
    assert.equal(reader.querySelector("details")?.open, true);
    assert.equal(reader.scrollTop, 26);
    await act(() => { visible = true; window.document.dispatchEvent(new window.Event("visibilitychange")); });
    await act(async () => t.mock.timers.tick(0));
    assert.equal(refresh.mock.callCount(), 2);
    await act(async () => finish());
    await act(() => root.render(createElement(Route, { enabled: false })));
    await act(async () => t.mock.timers.tick(60000));
    assert.equal(refresh.mock.callCount(), 2);
  } finally {
    await act(() => root.unmount());
    await act(async () => t.mock.timers.tick(60000));
    window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  }
  assert.equal(refresh.mock.callCount(), 2);
});
