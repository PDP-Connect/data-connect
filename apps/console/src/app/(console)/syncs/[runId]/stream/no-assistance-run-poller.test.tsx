// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";

let refreshRun = () => {};
const router = { refresh: () => refreshRun() };
mock.module("next/navigation", { namedExports: { useRouter: () => router } });
mock.module("../../../lib/run-assistance.ts", {
  namedExports: { getCurrentBrowserSurfaceAssistance: () => null },
});

test("the run poller releases an error response body", async () => {
  const { browserSurfaceAssistanceIsReady } = await import("./no-assistance-run-poller.tsx");
  const response = new Response(JSON.stringify({ error: "unavailable" }), {
    headers: { "content-type": "application/json" },
    status: 500,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    assert.equal(await browserSurfaceAssistanceIsReady("run-1", new AbortController().signal), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(response.bodyUsed, true);
});

test("the run poller answers an error without waiting for a body that never finishes", async () => {
  const { browserSurfaceAssistanceIsReady } = await import("./no-assistance-run-poller.tsx");
  const response = new Response(new ReadableStream({ start() {} }), { status: 500 });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    const answer = await Promise.race([
      browserSurfaceAssistanceIsReady("run-1", new AbortController().signal),
      new Promise((resolve) => setTimeout(() => resolve("waited on the body"), 1000)),
    ]);
    assert.equal(answer, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the shared refresh withdraws the code form after its request ends elsewhere", async (t) => {
  const { RunResolutionPoller } = await import("./run-resolution-poller.tsx");
  const { window } = new JSDOM("<main></main>");
  const globals = { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  t.mock.timers.enable({ apis: ["setInterval"] });
  const container = window.document.querySelector("main")!;
  const root = createRoot(container);
  let waitingAtServer = true;
  let reachable = false;
  Object.defineProperty(window.navigator, "onLine", { value: false });
  const probe = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    assert.equal(input, "/_ref/runs/run-code");
    return new Response(null, { status: reachable ? 200 : 503 });
  });
  function CodeRoute() {
    const [waiting, setWaiting] = useState(true);
    refreshRun = () => setWaiting(waitingAtServer);
    return waiting ? createElement("form", {},
      createElement(RunResolutionPoller, { runId: "run-code" }),
      createElement("button", { type: "submit" }, "Submit code")) : createElement("p", {}, "Adding your data");
  }
  try {
    await act(() => root.render(createElement(CodeRoute)));
    await act(async () => t.mock.timers.tick(2500));
    assert.equal(probe.mock.callCount(), 1);
    assert.ok(container.querySelector("button"));
    waitingAtServer = false;
    reachable = true;
    await act(async () => t.mock.timers.tick(2500));
    assert.equal(container.querySelector("button"), null);
    assert.equal(container.textContent, "Adding your data");
    await act(async () => t.mock.timers.tick(2500));
    assert.equal(probe.mock.callCount(), 2);
  } finally {
    await act(() => root.unmount());
    window.close();
  }
});
