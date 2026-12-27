// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
let readError: Error | null = null;
let beforeDay: string | null = null;
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listSyncHistory: async () => {
      if (readError) throw readError;
      return { mode: "days", data: [], has_more: false, next_cursor: null, before_day: beforeDay };
    },
    listRuns: async () => ({
      data: [
        {
          run_id: "sibling-run",
          connector_instance_id: "sibling",
          status: "in_progress",
          first_at: "2026-11-24T10:00:00Z",
        },
      ],
      has_more: false,
    }),
  },
});
mock.module(new URL("../history/load-sources.ts", import.meta.url).href, {
  namedExports: { loadHistorySources: async () => [] },
});
mock.module(new URL("../history/server-day.ts", import.meta.url).href, {
  namedExports: { readPersonDateSettings: async () => ({language: "en-US", zone: 0}), readPersonOffset: async () => 0 },
});
mock.module(new URL("./load-history-runs.ts", import.meta.url).href, {
  namedExports: { loadHistoryRuns: async () => ({ days: [], runs: [], moreRuns: [] }) },
});
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
});
mock.module(new URL("./load-earlier-sync-days.tsx", import.meta.url).href, {
  namedExports: { loadEarlierSyncDays: async () => ({ items: [{ key: "2026-01-01", order: "2026-01-01", content: React.createElement("p", null, "Earlier rows") }], next: null }) },
});
mock.module(new URL("../components/live-poller.tsx", import.meta.url).href, {
  namedExports: { LivePoller: ({ enabled }: { enabled: boolean }) => React.createElement("i", { "data-polling": String(enabled) }) },
});
mock.module(new URL("../history/day-cut-client.tsx", import.meta.url).href, { namedExports: { DayCut: () => null } });
mock.module("next/navigation", {
  namedExports: {
    usePathname: () => "/sync-history",
    useRouter: () => ({ refresh() {} }),
    useSearchParams: () => new URLSearchParams(),
    unstable_rethrow: () => {},
    redirect: () => {
      throw new Error("redirect");
    },
  },
});

test("an exact connection does not count its sibling's active sync", async () => {
  const { loadSyncHistory } = await import("./load-sync-history.ts");
  assert.deepEqual((await loadSyncHistory({ connection_id: "selected" })).now, []);
  assert.equal((await loadSyncHistory({})).now.length, 1);
});
for (const reason of ["failed day read", "partial day read"])
  test(`${reason} shows unavailable with retry, never zero or signed-in reassurance`, async () => {
    readError = new Error(reason);
    try {
      const { default: Page } = await import("../sync-history/page.tsx");
      const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ connection_id: "selected" }) }));
      assert.ok(html.includes("Couldn’t load sync history."));
      assert.ok(html.includes(">Try again</button>"));
      assert.doesNotMatch(html, /Reload|Refresh/);
      assert.doesNotMatch(html, /Nothing has synced|no problems|0 sync|signed in/i);
    } finally {
      readError = null;
    }
  });

test("transient failed refresh keeps older rows and polling until a good read", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/sync-history" });
  const previous = { document: globalThis.document, window: globalThis.window, self: globalThis.self };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, self: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root")!);
  beforeDay = "2026-11-24";
  try {
    const { default: Page } = await import("../sync-history/page.tsx");
    const render = async () => {
      const page = await Page({ searchParams: Promise.resolve({}) });
      await act(async () => root.render(page));
    };
    await render();
    const earlier = [...document.querySelectorAll("button")].find(button => button.textContent === "Show earlier days");
    assert.ok(earlier);
    await act(async () => earlier.click());
    assert.match(document.body.textContent ?? "", /Earlier rows/);
    readError = Object.assign(new Error("temporary read failure"), { name: "RefRequestError", status: 503 });
    await render();
    assert.match(document.body.textContent ?? "", /Earlier rows/, "loaded history survives the failed refresh");
    assert.match(document.body.textContent ?? "", /Couldn’t update sync history/);
    assert.ok(document.querySelector('[data-polling="true"]'));
    readError = null;
    await render();
    assert.match(document.body.textContent ?? "", /Earlier rows/);
    assert.doesNotMatch(document.body.textContent ?? "", /Couldn’t update sync history/);
  } finally {
    readError = null;
    beforeDay = null;
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
});
