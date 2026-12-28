// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { LiveRunStatus } from "../../components/live-run-status.tsx";
import { RunDetailPoller } from "./run-detail-poller.tsx";

function setup(t: TestContext, read: () => Promise<void> = async () => {}, nestedTransition = false) {
  const { window } = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = { React, window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  Object.assign(globalThis, globals);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  let visible = true;
  Object.defineProperty(window.document, "visibilityState", { get: () => visible ? "visible" : "hidden" });
  const container = window.document.querySelector("#root")!;
  const root = createRoot(container);
  t.after(() => {
    window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  const applyRead = async () => {
    await read();
    commitRead(previous => previous + 1);
  };
  const refresh = t.mock.fn(() => {
    if (nestedTransition) {
      // Next refresh returns void and schedules its route update in a transition.
      React.startTransition(applyRead);
      return;
    }
    return applyRead();
  });
  const router = { refresh } as never;
  let commitRead: React.Dispatch<React.SetStateAction<number>>;
  function Route({ enabled }: { enabled: boolean }) {
    const [readAt, setReadAt] = useState(0);
    commitRead = setReadAt;
    return createElement(AppRouterContext.Provider, { value: router },
      createElement(RunDetailPoller, { enabled, readAt, children: createElement(LiveRunStatus, { children: "Syncing now." }) }));
  }
  return {
    refresh,
    text: () => container.textContent,
    render: (enabled: boolean) => act(() => root.render(createElement(Route, { enabled }))),
    tick: (ms: number) => act(async () => t.mock.timers.tick(ms)),
    hide: () => act(() => {visible = false; window.document.dispatchEvent(new window.Event("visibilitychange"));}),
    show: () => act(() => {visible = true; window.document.dispatchEvent(new window.Event("visibilitychange"));}),
    unmount: () => act(() => root.unmount()),
  };
}

test("run refresh pauses in the background, refreshes on return, and stops at completion", async (t) => {
  const page = setup(t);
  await page.render(true);
  await page.tick(3000);
  assert.equal(page.refresh.mock.callCount(), 1);
  await page.hide();
  await page.tick(9000);
  assert.equal(page.refresh.mock.callCount(), 1);
  await page.show();
  await page.tick(0);
  assert.equal(page.refresh.mock.callCount(), 2);
  await page.tick(3000);
  assert.equal(page.refresh.mock.callCount(), 3);
  await page.render(false);
  await page.hide();
  await page.show();
  await page.tick(9000);
  assert.equal(page.refresh.mock.callCount(), 3);
  await page.unmount();
});

test("a rejected read marks the status unavailable and backs off until a successful read", async (t) => {
  let shouldReject = true;
  const page = setup(t, async () => {
    if (shouldReject) throw new Error("Read failed");
  });
  await page.render(true);
  await page.tick(3000);
  assert.equal(page.text(), "Status not available.");
  shouldReject = false;
  await page.tick(3000);
  assert.equal(page.refresh.mock.callCount(), 1);
  await page.tick(5000);
  assert.equal(page.refresh.mock.callCount(), 2);
  assert.equal(page.text(), "Syncing now.");
  await page.unmount();
});

test("a slow successful route update sets the delay before the next refresh", async (t) => {
  let finishRead!: () => void;
  const page = setup(t, () => new Promise<void>((resolve) => { finishRead = resolve; }), true);
  await page.render(true);
  await page.tick(3000);
  await page.tick(9000);
  assert.equal(page.text(), "Status not available.");
  assert.equal(page.refresh.mock.callCount(), 1);
  await act(async () => finishRead());
  assert.equal(page.text(), "Syncing now.");
  await page.tick(26999);
  assert.equal(page.refresh.mock.callCount(), 1);
  await page.tick(1);
  assert.equal(page.refresh.mock.callCount(), 2);
  await act(async () => finishRead());
  await page.unmount();
});

test("a stalled read marks the status unavailable without queuing more refreshes", async (t) => {
  const page = setup(t, () => new Promise(() => {}), true);
  await page.render(true);
  await page.tick(3000);
  assert.equal(page.text(), "Syncing now.");
  await page.hide();
  await page.tick(60_000);
  assert.equal(page.text(), "Syncing now.", "the status deadline is paused in the background");
  assert.equal(page.refresh.mock.callCount(), 1);
  await page.show();
  await page.tick(0);
  assert.equal(page.text(), "Status not available.");
  await page.tick(10_000);
  assert.equal(page.refresh.mock.callCount(), 1, "returning to the tab does not queue behind the stuck request");
  await page.unmount();
  await page.tick(60_000);
  assert.equal(page.refresh.mock.callCount(), 1);
});
