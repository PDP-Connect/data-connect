// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

const trace = { trace_id: "trace_one", kinds: [], status: "succeeded", client: null, first_at: "2026-12-01T10:00:00Z", last_at: "2026-12-01T10:00:00Z" };
let peekResult: () => Promise<unknown> = async () => null;
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listTraces: async () => ({ object: "list", data: [trace], has_more: false, next_cursor: null }),
    getTraceTimeline: () => peekResult(),
  },
});

async function render(params: Record<string, string>): Promise<string> {
  const { default: Page } = await import("./technical-page.tsx");
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }));
}

test("a peek that fails or finds nothing says so; the list stays, and the page does not pretend no peek was asked", async () => {
  for (const outcome of [async () => null, async () => { throw new Error("timeline read failed"); }]) {
    peekResult = outcome;
    const html = await render({ peek: "trace_one", status: "succeeded" });
    assert.match(html, /That activity couldn’t be read/);
    // Both ways out keep the filters; closing drops only the peek.
    assert.match(html, /href="\/activity\/technical\?peek=trace_one&amp;status=succeeded"[^>]*>Try again/);
    assert.match(html, /href="\/activity\/technical\?status=succeeded"[^>]*>close it/);
    assert.match(html, /href="\/activity\/trace_one"/, "the list is still rendered");
  }
});

test("a peek that reads shows no failure line, and a list without a peek shows none either", async () => {
  peekResult = async () => ({ trace_id: "trace_one", events: [], truncated: false });
  assert.doesNotMatch(await render({ peek: "trace_one" }), /couldn’t be read/);
  assert.doesNotMatch(await render({}), /couldn’t be read/);
});

test("an unreachable server still takes the whole page, not the peek line", async () => {
  const { ReferenceServerUnreachableError } = await import("../lib/owner-token.ts");
  peekResult = async () => { throw new ReferenceServerUnreachableError("down", null); };
  const html = await render({ peek: "trace_one" });
  assert.doesNotMatch(html, /That activity couldn’t be read/);
});
