// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";

test("a live status keeps the mounted page polling even when every timeline read fails", async (t) => {
  const dom = new JSDOM("<main></main>");
  const bindings = {
    React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(bindings).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.assign(globalThis, bindings);
  const timers = new Map<number, () => void>();
  let timerId = 0;
  t.mock.method(dom.window, "setTimeout", (callback: () => void) => {
    timerId += 1;
    timers.set(timerId, callback);
    return timerId;
  });
  t.mock.method(dom.window, "clearTimeout", (timer: number) => void timers.delete(timer));

  t.mock.module("server-only", { namedExports: {} });
  const navigation = await import("next/navigation");
  const refUrl = new URL("../app/(console)/lib/ref-client.ts", import.meta.url).href;
  const rsUrl = new URL("../app/(console)/lib/rs-client.ts", import.meta.url).href;
  const ref = await import("../app/(console)/lib/ref-client.ts");
  const rs = await import("../app/(console)/lib/rs-client.ts");
  let statusReads = 0;
  let timelineReads = 0;
  class UnavailableTimeline extends Error { readonly status = 503; }
  t.mock.module(refUrl, { namedExports: {
    ...ref,
    getConnectionSetupStatus: async () => ({
      connection_id: "connection", connector_id: "fixture", display_name: "Fixture", status: "draft",
      setup_state: "first_sync_running", setup_kind: "browser_session", pending: false, running: statusReads < 3,
      run: { run_id: "requested", status: "running" },
    }),
    getRunStatus: async (id: string) => {
      assert.equal(id, "requested");
      statusReads += 1;
      return { status: "starting_surface", started_at: "2026-12-07T06:00:00Z", completed_at: null };
    },
    getRunTimeline: async (_id: string, options?: { newest?: boolean }) => {
      assert.equal(options?.newest, true, "an open question is at the end of a long timeline");
      timelineReads += 1;
      throw new UnavailableTimeline();
    },
    RefRequestError: UnavailableTimeline,
    listConnectorSummaries: async () => ({ data: [] }),
  } });
  t.mock.module(rsUrl, { namedExports: {
    ...rs, listConnectorManifests: async () => [{ connector_id: "fixture", display_name: "Fixture" }],
  } });

  // The page words times for the person; with no request here, the person is the default language and UTC.
  const dayUrl = new URL("../app/(console)/history/server-day.ts", import.meta.url).href;
  const day = await import("../app/(console)/history/server-day.ts");
  t.mock.module(dayUrl, { namedExports: { ...day, readPersonLanguage: async () => "en-US", readPersonZone: async () => 0 } });

  let requestedRefresh: boolean | undefined;
  const router = { refresh() { requestedRefresh = true; } };
  t.mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => router } });
  t.mock.module(new URL("../app/(console)/components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
    namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
  });
  const { default: Page } = await import("../app/(console)/connect/status/[connectionId]/page.tsx");
  const { ConnectionStatusPoller } = await import("../app/(console)/connect/status/[connectionId]/connection-status-poller.tsx");
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.querySelector("main");
  assert.ok(container);
  const root = createRoot(container);
  const render = async () => {
    const page = await Page({ params: Promise.resolve({ connectionId: "connection" }), searchParams: Promise.resolve({ run_id: "requested" }) });
    const poller = React.Children.toArray(page.props.children).find(
      (child) => React.isValidElement(child) && child.type === ConnectionStatusPoller,
    );
    assert.ok(poller, "the actual page must mount its poller");
    await act(async () => root.render(poller));
  };

  try {
    await render();
    for (let read = 2; read <= 5; read += 1) {
      const entry = timers.entries().next().value;
      assert.ok(entry, `still polling before read ${read}`);
      timers.delete(entry[0]);
      requestedRefresh = false;
      await act(async () => entry[1]());
      assert.ok(requestedRefresh);
      await render();
      assert.ok(!container.textContent?.includes("Automatic checks are paused"));
      assert.equal(container.querySelector("button"), null);
    }
    assert.equal(statusReads, 5);
    assert.equal(timelineReads, 5);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) {
        Object.defineProperty(globalThis, name, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, name);
      }
    }
  }
});
