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
mock.module(new URL("../history/server-day.ts", import.meta.url).href, {
  namedExports: {
    readPersonClock: async () => ({ offset: 0 }),
    readPersonDateSettings: async () => ({ language: "en-US", zone: 0 }),
    readPersonLanguage: async () => "en-US",
    readPersonOffset: async () => 0,
    readPersonZone: async () => 0,
    readReportedPersonClock: async () => null,
  },
});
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
let peekEnvelope: unknown = null;
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listTraces: async () => {
      if (listFailure) throw listFailure;
      return { data: [], has_more: false, next_cursor: null };
    },
    getTraceTimeline: async () => {
      if (peekFailure) throw peekFailure;
      return peekEnvelope;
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
    // The failed peek is said, not silently dropped; both links keep the page's other filters.
    assert.match(html, /That activity couldn’t be read/);
  }
});

test("a peek that is not found says so too, with a way to retry and a way to close it", async () => {
  listFailure = null;
  peekFailure = null; // the double returns null: the activity is not there
  const html = await render({ peek: "trace_1", status: "succeeded" });
  assert.match(html, /That activity couldn’t be read/);
  assert.match(html, /href="\/activity\/technical\?peek=trace_1&amp;status=succeeded"[^>]*>Try again/);
  assert.match(html, /href="\/activity\/technical\?status=succeeded"[^>]*>close it/);
});

test("no peek asked, no failure line", async () => {
  listFailure = null;
  peekFailure = null;
  assert.doesNotMatch(await render({}), /couldn’t be read/);
});

test("a peek of a long activity says its facts come from the first page", async () => {
  listFailure = null;
  peekFailure = null;
  const event = { actor_type: "client", client_id: "c1", event_type: "disclosure.served", data: {}, occurred_at: "2026-12-01T10:00:00.000Z" };
  const envelope = (truncated: boolean) => ({ event_count: 40, events: [event], object: "timeline", trace_id: "t1", truncated });
  peekEnvelope = envelope(true);
  assert.match(await render({ peek: "t1" }), /first page of a longer activity/);
  peekEnvelope = envelope(false);
  assert.doesNotMatch(await render({ peek: "t1" }), /first page of a longer activity/);
  peekEnvelope = null;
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
