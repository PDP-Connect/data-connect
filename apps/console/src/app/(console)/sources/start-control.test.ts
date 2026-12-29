// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { lifecycleCases, START_LABELS, startCases } from "../lib/start-control.matrix.ts";
import { buildSourcesDemoSummaries } from "./sources-demo-data.ts";

Object.assign(globalThis, { React });

// The row menu opens in a portal, which a static render leaves out. Here its items render in place.
const inPlace = ({ children }: { children?: React.ReactNode }) => createElement(React.Fragment, null, children);
const item = ({ children }: { children?: React.ReactNode }) => createElement("button", { type: "button" }, children);
mock.module("@base-ui/react/menu", {
  namedExports: {
    Menu: { Item: item, LinkItem: inPlace, Popup: inPlace, Portal: inPlace, Positioner: inPlace, Root: inPlace, Separator: () => null, Trigger: () => null },
  },
});

// Loaded after the mock above, so that the view gets the in-place menu.
const view = import("./sources-view.tsx");
const viewModel = import("./sources-view-model.ts");
const NOW = new Date("2026-11-24T12:00:00.000Z");
const action = async () => {};
const router = { back() {}, forward() {}, push() {}, replace() {}, refresh() {}, prefetch: async () => {}, hmrRefresh() {} };

async function startsOnList(source: ReturnType<typeof startCases>[number]["source"]): Promise<string[]> {
  const [{ SourcesView }, { toSourcesView }] = await Promise.all([view, viewModel]);
  const html = renderToStaticMarkup(
    createElement(AppRouterContext.Provider, { value: router as never },
      createElement(PersonDateProvider, {
        settings: { language: "en-US", zone: 0 },
        children: createElement(SourcesView, {
          instances: toSourcesView([source], { now: NOW }),
          interactive: true,
          pagingInPlay: false,
          reactivateAction: action,
          resumeAction: action,
          runNowAction: async () => ({ ok: true as const, run_id: "run", trace_id: "run" }),
        }),
      }))
  );
  return [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/gu)].map((match) => match[1] ?? "").filter((text) => START_LABELS.has(text));
}

test("the list offers one start, on the row or in its menu, exactly when the server admits one", async () => {
  const base = buildSourcesDemoSummaries("attention")[0];
  assert.ok(base);
  const wrong: string[] = [];
  for (const state of startCases({ ...base, collection_report: [{ coverage_condition: "retryable_gap", pending_detail_gaps: 3, stream: "messages" }] as never })) {
    // biome-ignore lint/performance/noAwaitInLoops: one render after another
    const starts = await startsOnList(state.source);
    if (starts.length !== (state.admitted ? 1 : 0) || (state.addsNoRetry && starts.includes("Try again"))) {
      wrong.push(`${state.name}: ${starts.join(", ") || "none"}`);
    }
  }
  // Not a deep comparison: its diff of hundreds of lines takes minutes.
  assert.equal(wrong.length, 0, `${wrong.length} states are wrong:\n${wrong.join("\n")}`);
});

test("the list offers no Sync now for a source that is half set up, paused, removed, archived or failed setup", async () => {
  const base = buildSourcesDemoSummaries("attention")[0];
  assert.ok(base);
  const wrong: string[] = [];
  for (const state of lifecycleCases(base)) {
    // biome-ignore lint/performance/noAwaitInLoops: one render after another
    const starts = await startsOnList(state.source);
    if (starts.length > 1 || starts.some((start) => !state.allowed.has(start))) wrong.push(`${state.name}: ${starts.join(", ")}`);
  }
  assert.equal(wrong.length, 0, `${wrong.length} states are wrong:\n${wrong.join("\n")}`);
});

test("a source whose saved key was refused has no sync in its row menu", async () => {
  const { sourceRowMenuItems, toSourcesView } = await viewModel;
  const base = buildSourcesDemoSummaries("attention")[0];
  assert.ok(base);
  const [row] = toSourcesView([{ ...base, credential_kind: "api_key", manual_start: { admitted: false, reason: "credential_rejected", until: null }, revoked_at: null, source_kind: "account", status: "active" }], { now: NOW });
  assert.ok(row);
  assert.deepEqual(sourceRowMenuItems(row).filter((entry) => entry.kind === "sync"), []);
  assert.equal(row.manualStartNote, "DataConnect can’t sync until you enter the key again.");
});
