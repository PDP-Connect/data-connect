// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRecoveryDemoModel } from "./[connector]/source-detail-demo-data.ts";
import { toSourceInstanceView } from "./sources-view-model.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", {
  namedExports: {
    usePathname: () => "/sources",
    useRouter: () => ({ refresh() {} }),
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({}),
    redirect: () => { throw new Error("render must not redirect"); },
  },
});

test("a paused source renders in its own group above Disconnected", async () => {
  const { SourcesView } = await import("./sources-view.tsx");
  const summary = buildRecoveryDemoModel(16, false).source;
  assert.ok(summary);
  const paused = toSourceInstanceView({
    ...summary, connection_id: "paused-id", connector_instance_id: "paused-id", status: "paused",
  }, { presentationName: "Paused fixture" });
  const disconnected = toSourceInstanceView({
    ...summary, connection_id: "old-id", connector_instance_id: "old-id", status: "revoked",
  }, { presentationName: "Old fixture" });
  const noop = () => {};
  const html = renderToStaticMarkup(React.createElement(SourcesView, {
    instances: [disconnected, paused],
    interactive: false,
    reactivateAction: noop,
    resumeAction: noop,
    resumeScheduleAction: noop,
    revokeAction: async () => {},
    runNowAction: async () => { throw new Error("render must not start a sync"); },
  }));
  const { document } = new JSDOM(html).window;
  const headings = [...document.querySelectorAll("h2")];
  const pausedGroup = headings.findIndex((node) => /^Paused(?:\s|$)/.test(node.textContent ?? ""));
  const disconnectedGroup = headings.findIndex((node) => node.textContent === "Disconnected");
  assert.ok(pausedGroup >= 0 && disconnectedGroup > pausedGroup);
  assert.match(headings[pausedGroup]?.parentElement?.parentElement?.textContent ?? "", /Paused fixture/);
  assert.match(headings[disconnectedGroup]?.parentElement?.parentElement?.textContent ?? "", /Old fixture/);
});
