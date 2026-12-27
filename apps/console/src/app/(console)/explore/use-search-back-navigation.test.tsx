// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { SearchBackStep } from "./search-back.ts";
import { useSearchBack } from "./use-search-back.ts";

type Hook = ReturnType<typeof useSearchBack>;
type Step = Parameters<typeof useSearchBack>[0]["step"];
type Found = Parameters<typeof useSearchBack>[0]["onFound"];

async function withSearch(step: Step, run: (hook: () => Hook, found: [string, "last" | "new"][]) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const previous = { document: globalThis.document, window: globalThis.window, HTMLElement: globalThis.HTMLElement };
  const oldAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root")!);
  const found: [string, "last" | "new"][] = [];
  const onFound: Found = (screen, kind) => { found.push([screen, kind]); };
  const words = { cursor: "first-page", searchedBackTo: null, tookMs: 0 } as Parameters<typeof useSearchBack>[0]["words"];
  let current: Hook | undefined;
  function Harness() {
    current = useSearchBack({ words, onFound, step });
    return null;
  }
  try {
    await act(async () => root.render(<Harness />));
    await run(() => {
      assert.ok(current);
      return current;
    }, found);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous, { IS_REACT_ACT_ENVIRONMENT: oldAct });
    dom.window.close();
  }
}

// The real hook schedules a zero-delay wait before a read. Allow one event-loop
// turn at a time and stop as soon as the observed condition is reached.
async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 30 && !predicate(); attempt += 1) {
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
  }
  assert.ok(predicate(), "the ordinary search action did not finish");
}
const empty: SearchBackStep = { added: 0, cursor: "more-page", searchedBackTo: "2026-11-07", tookMs: 0 };
const hit: SearchBackStep = { added: 1, cursor: "found-page", searchedBackTo: null, tookMs: 0 };

test("finding a next screen appends it rather than replacing the visible one", async () => {
  await withSearch(async () => hit, async (hook, found) => {
    await act(async () => hook().next());
    await until(() => found.length === 1);
    assert.deepEqual(found, [["found-page", "new"]]);
  });
});

test("retrying a failed fill of a new screen still appends that screen", async () => {
  let calls = 0;
  await withSearch(async () => {
    calls += 1;
    if (calls === 1) return empty;
    if (calls === 2) throw new Error("temporary read error");
    return hit;
  }, async (hook, found) => {
    await act(async () => hook().next());
    await until(() => hook().phase === "failed");
    assert.deepEqual(found, []);
    await act(async () => hook().resume());
    await until(() => found.length === 1);
    assert.deepEqual(found, [["found-page", "new"]]);
    assert.equal(calls, 3);
  });
});

test("stopping an unfinished search retains its displayed progress date", async () => {
  let calls = 0;
  let finish: (step: SearchBackStep) => void = () => {};
  const pending = new Promise<SearchBackStep>(resolve => { finish = resolve; });
  await withSearch(async () => ++calls === 1 ? empty : pending, async (hook, found) => {
    await act(async () => hook().next());
    await until(() => hook().backTo === "2026-11-07" && calls === 2);
    await act(async () => hook().stop());
    assert.equal(hook().phase, "stopped");
    assert.equal(hook().backTo, "2026-11-07");
    await act(async () => finish(hit));
    assert.deepEqual(found, []);
  });
});
