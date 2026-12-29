// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// A date window the page could not read to its end never reads as "no records".
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", {
  namedExports: {
    usePathname: () => "/explore",
    useRouter: () => ({ prefetch: () => undefined, push: () => undefined, refresh: () => undefined, replace: () => undefined }),
    useSearchParams: () => new URLSearchParams(),
  },
});
(globalThis as Record<string, unknown>).React = React;

const CUT = "This date range holds more records than are shown here: Mail · messages. Open a source to see all of its records.";

async function render(feed: unknown[], over: Record<string, unknown> = {}) {
  const { ExploreCanvas } = await import("./explore-canvas.tsx");
  const { buildExploreDemoData } = await import("./explore-demo-data.ts");
  const base = buildExploreDemoData("results");
  const data = {
    ...base,
    feed,
    since: "2026-12-04T08:00:00.000Z",
    until: "2026-12-05T08:00:00.000Z",
    warnings: [{ code: "time_range_cut", message: CUT }],
    ...over,
  };
  return renderToStaticMarkup(
    createElement(ExploreCanvas, {
      data: data as never,
      explorePath: "/explore",
      order: "newest",
      peekRelationships: null,
      recordsBasePath: "/records",
    })
  );
}

test("an empty list from a window that was cut short says so, not 'No records match this view.'", async () => {
  const html = await render([]);
  assert.match(html, /This date range holds more records than are shown here: Mail · messages\./);
  assert.doesNotMatch(html, /No records match this view\./);
});

test("a list with records from a cut window carries the notice too", async () => {
  const base = (await import("./explore-demo-data.ts")).buildExploreDemoData("results");
  const html = await render(base.feed.slice(0, 2));
  assert.match(html, /This date range holds more records than are shown here: Mail · messages\./);
});

test("upcoming records that were not all read are never shown as a number, or as none", async () => {
  const unread = { upcoming: [], upcomingHasMore: true, upcomingNextCursor: "next", upcomingTotal: null, warnings: [] };
  const html = await render([], unread);
  assert.match(html, /aria-label="Upcoming records"/);
  assert.doesNotMatch(html, /\d upcoming/);
});

test("failed reads keep available records and never claim that an empty view had no matches", async () => {
  const base = (await import("./explore-demo-data.ts")).buildExploreDemoData("results");
  for (const code of ["partial_fan_in", "partial_fan_in_error"]) {
    for (const feed of [[], base.feed.slice(0, 1)]) {
      const html = await render(feed, { warnings: [{ code, message: "Read failed" }] });
      assert.match(html, /[Rr]ecords could not be (loaded|read)/);
      assert.doesNotMatch(html, /No records match this view\./);
    }
  }
});
