// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { ChartLoadNotice, useChartLoadState } from "./use-chart-load-state.tsx";

const empty = { buckets: [], granularity: "month" as const, total: 0, partial: false };
const series = { ...empty, total: 3 };

test("chart loading, retry, stale scope and valid empty states", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  type Result = { ok: true; series: typeof empty } | { ok: false };
  const calls: Array<{ scope: string; resolve: (value: Result) => void; reject: (error: Error) => void }> = [];
  const load = (scope: string) => new Promise<Result>((resolve, reject) => calls.push({ scope, resolve, reject }));
  function View({ scope }: { scope: string | null }) {
    const state = useChartLoadState(scope, scope, load);
    return <><span>{state.status}</span><ChartLoadNotice status={state.status} retry={state.retry} />{state.status === "loaded" ? <output>{JSON.stringify(state.series)}</output> : null}</>;
  }
  try {
    await act(async () => root.render(<View scope={null} />));
    assert.equal(calls.length, 0);
    assert.equal(dom.window.document.body.textContent, "idle");
    await act(async () => root.render(<View scope="a" />));
    await act(async () => t.mock.timers.tick(8000));
    assert.match(dom.window.document.body.textContent!, /The chart is taking longer than expected\./);
    await act(async () => calls[0]!.reject(new Error("offline")));
    assert.match(dom.window.document.body.textContent!, /The chart could not be loaded\./);
    await act(async () => dom.window.document.querySelector("button")!.click());
    assert.equal(calls.length, 2);
    await act(async () => calls[1]!.resolve({ ok: true, series }));
    assert.match(dom.window.document.querySelector("output")!.textContent!, /"total":3/);
    await act(async () => root.render(<View scope="b" />));
    await act(async () => root.render(<View scope="c" />));
    await act(async () => calls[2]!.resolve({ ok: true, series }));
    assert.equal(dom.window.document.querySelector("output"), null);
    await act(async () => calls[3]!.resolve({ ok: true, series: empty }));
    assert.match(dom.window.document.querySelector("output")!.textContent!, /"total":0/);
    await act(async () => root.render(<View scope="d" />));
    await act(async () => calls[4]!.resolve({ ok: false }));
    assert.match(dom.window.document.body.textContent!, /The chart could not be loaded\./);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    t.mock.timers.reset();
  }
});
