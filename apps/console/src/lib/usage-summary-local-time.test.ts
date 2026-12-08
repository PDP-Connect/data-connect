// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NewRecords } from "../app/(console)/components/views/new-records.tsx";
import { groupFeedDaysNoBursts } from "../app/(console)/explore/explore-feed-grouping.ts";
import { useViewerTimeZone } from "../app/(console)/explore/use-viewer-time-zone.ts";

const ownerZone = "America/Chicago";
const language = "en-US";
const saved = "2026-12-05T05:30:00Z"; // 23:30 on Dec 4 in Chicago.
const now = Date.parse("2026-12-05T05:45:00Z");
const record: ExplorerFeedEntry = {
  connectionDisplayName: "Steam",
  connectionId: "cin_1",
  connectorId: "steam",
  displayAt: saved,
  displayIsSemantic: true,
  emittedAt: saved,
  feedRole: "row",
  recordId: "r1",
  stream: "owned_games",
};

test("Home's recent-record heading uses the saved day even when the offset disagrees", (context) => {
  const previousReact = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.assign(globalThis, { React });
  context.after(() => {
    if (previousReact) Object.defineProperty(globalThis, "React", previousReact);
    else Reflect.deleteProperty(globalThis, "React");
  });
  const html = renderToStaticMarkup(React.createElement(NewRecords, {
    entries: [record],
    failed: false,
    language,
    now,
    timezoneOffset: 0,
    timeZone: ownerZone,
  }));
  assert.ok(html.includes('class="rr-g-record-day">Today<'));
  assert.ok(!html.includes('class="rr-g-record-day">Yesterday<'));
});

test("Explore's browser rendering keeps the owner's saved calendar day", async (t) => {
  const { resolvedOptions } = Intl.DateTimeFormat.prototype;
  t.mock.method(Intl.DateTimeFormat.prototype, "resolvedOptions", function (this: Intl.DateTimeFormat) {
    return { ...resolvedOptions.call(this), timeZone: "UTC" };
  });
  const dom = new JSDOM("<div></div>");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.window.document.querySelector("div");
  assert.ok(container);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  function ExploreHeading() {
    const zone = useViewerTimeZone(ownerZone);
    const [heading] = groupFeedDaysNoBursts([record], now, zone, language);
    return React.createElement("h2", { "data-day": heading?.day }, heading?.label);
  }

  try {
    await act(async () => root.render(React.createElement(ExploreHeading)));
    assert.equal(container.querySelector("h2")?.dataset.day, "2026-12-04");
    assert.equal(container.textContent, "Today");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, previous] of [
      ["window", previousWindow],
      ["document", previousDocument],
      ["IS_REACT_ACT_ENVIRONMENT", previousAct],
    ] as const) {
      if (previous) {
        Object.defineProperty(globalThis, name, previous);
      } else {
        Reflect.deleteProperty(globalThis, name);
      }
    }
  }
});
