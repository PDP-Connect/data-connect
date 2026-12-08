// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { resolveConnectionSetupPolling } from "../app/(console)/connect/status/[connectionId]/connect-status-poll.ts";

test("three reads returning the wrong run pause the UI and offer Try again", async (t) => {
  const dom = new JSDOM("<main></main>");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const previousReact = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.assign(globalThis, {
    React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  });
  let reads = 1; // The initial server response already returned the wrong run.
  const pending = new Map<number, () => void>();
  let timerId = 0;
  t.mock.method(dom.window, "setTimeout", (callback: () => void) => {
    timerId += 1;
    pending.set(timerId, callback);
    return timerId;
  });
  t.mock.method(dom.window, "clearTimeout", (timer: number) => void pending.delete(timer));
  const router = { refresh() { reads += 1; } };
  const navigation = await import("next/navigation");
  mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => router } });
  const { createRoot } = await import("react-dom/client");
  const { ConnectionStatusPoller } = await import("../app/(console)/connect/status/[connectionId]/connection-status-poller.tsx");
  const container = dom.window.document.querySelector("main");
  assert.ok(container);
  const root = createRoot(container);
  const evidence = {
    requestedRunId: "requested",
    setupRunId: "previous",
    snapshotStatus: "completed",
    snapshotFinished: true,
    hasTerminalEvent: false,
    truncated: false,
    runReadsUnavailable: false,
  };
  const decision = resolveConnectionSetupPolling(evidence, "running", { pending: false, running: false });
  assert.equal(resolveConnectionSetupPolling(evidence, "running", { pending: true, running: false }).unavailable, false);

  const fireCheck = async () => {
    assert.equal(pending.size, 1);
    const entry = pending.entries().next().value;
    assert.ok(entry);
    const [timer, check] = entry;
    pending.delete(timer);
    await act(async () => check());
  };
  try {
    await act(async () => root.render(React.createElement(ConnectionStatusPoller, { decision })));
    assert.equal(container.textContent, "");
    await fireCheck();
    assert.equal(container.textContent, "");
    await fireCheck();
    assert.equal(reads, 3);
    assert.equal(pending.size, 0, "must not schedule a fourth read");
    assert.ok(container.querySelector('[role="status"]')?.textContent?.includes("Automatic checks are paused"));
    const retry = container.querySelector("button");
    assert.equal(retry?.textContent, "Try again");
    await act(async () => retry?.click());
    assert.equal(reads, 4, "only an explicit retry reads again");
    assert.equal(container.querySelector('[role="status"]'), null);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, previous] of [
      ["window", previousWindow], ["document", previousDocument], ["IS_REACT_ACT_ENVIRONMENT", previousAct], ["React", previousReact],
    ] as const) {
      if (previous) {
        Object.defineProperty(globalThis, name, previous);
      } else {
        Reflect.deleteProperty(globalThis, name);
      }
    }
  }
});
