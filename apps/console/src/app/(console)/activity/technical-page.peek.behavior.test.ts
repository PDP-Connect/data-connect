// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the optional peek panel is read in the same try as the trace list, so a
// failed peek replaced a list that had loaded with the "can't reach" page.
// Oracle: what the page renders when only the peek read fails; and that
// Next's redirect and notFound still escape.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../components/server-unreachable.tsx", import.meta.url).href, {
  namedExports: { ServerUnreachable: () => React.createElement("p", null, "UNREACHABLE-MARKER") },
});

async function unreachable(): Promise<Error> {
  const { ReferenceServerUnreachableError } = await import("../lib/owner-token.ts");
  return new ReferenceServerUnreachableError("down", new Error("connect ECONNREFUSED"));
}
let listFailure: Error | null = null;
let peekFailure: Error | null = null;
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listTraces: async () => {
      if (listFailure) throw listFailure;
      return { data: [], has_more: false, next_cursor: null };
    },
    getTraceTimeline: async () => {
      if (peekFailure) throw peekFailure;
      return null;
    },
  },
});

async function render(searchParams: Record<string, string>) {
  const { default: Page } = await import("./technical-page.tsx");
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(searchParams) }));
}

test("a peek that cannot be read leaves the loaded trace list in place", async () => {
  listFailure = null;
  for (const failure of [await unreachable(), new Error("peek read failed")]) {
    peekFailure = failure;
    const html = await render({ peek: "trace_1" });
    assert.doesNotMatch(html, /UNREACHABLE-MARKER/);
    assert.match(html, /Nothing has happened yet/);
  }
});

test("an unreachable list still shows the unreachable page", async () => {
  listFailure = await unreachable();
  peekFailure = null;
  assert.match(await render({}), /UNREACHABLE-MARKER/);
});

test("a redirect or notFound thrown by the peek read still escapes", async () => {
  listFailure = null;
  const redirect = Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
  const notFound = Object.assign(new Error("not found"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  for (const control of [redirect, notFound]) {
    peekFailure = control;
    await assert.rejects(render({ peek: "trace_1" }), (error) => error === control);
  }
});
