// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { OpenNeedOnArrival } from "../components/needs-you.tsx";
import { buildSourcesDemoSummaries, statusSampleConnectionId } from "./sources-demo-data.ts";
import { toSourcesView } from "./sources-view-model.ts";
import { SourcesView } from "./sources-view.tsx";

test("a named group clears a retained filter, leaving it keeps a typed filter, and arriving again clears it", async () => {
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "http://localhost/data-sources" });
  const globals = globalThis as Record<string, unknown>;
  const originals = { window: globals.window, self: globals.self, document: globals.document, React: globals.React, act: globals.IS_REACT_ACT_ENVIRONMENT };
  const domTypes = { HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, HTMLButtonElement: dom.window.HTMLButtonElement, MutationObserver: dom.window.MutationObserver };
  const previousDomTypes = Object.fromEntries(Object.keys(domTypes).map(key => [key, globals[key]]));
  Object.assign(globals, domTypes, { window: dom.window, self: dom.window, document: dom.window.document, React, IS_REACT_ACT_ENVIRONMENT: true });
  const { fireEvent, render } = await import("@testing-library/react");
  const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, prefetch() {} };
  const demo = buildSourcesDemoSummaries("attention").find(source => source.connection_id === statusSampleConnectionId(4));
  assert.ok(demo);
  const fixture = toSourcesView([demo, { ...demo, connection_id: "another-install-fixture" }], { inventoryComplete: true });
  assert.equal(fixture.filter(row => row.needKind === "install").length, 2);
  const noop = async () => {};
  const tree = (kind: "install" | null, arrivalId: string | null = kind) => React.createElement(AppRouterContext.Provider, { value: router },
    React.createElement(OpenNeedOnArrival, { kind, arrivalId, children: React.createElement(SourcesView, {
      instances: fixture, interactive: true, pagingInPlay: true, reactivateAction: noop,
      resumeAction: noop, resumeScheduleAction: noop, revokeAction: noop,
      async runNowAction() { throw new Error("must not start a sync"); },
    }) }));
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const page = render(tree(null), { container });
  try {
    const group = () => container.querySelector('[data-need-kind="install"]');
    const input = page.getByLabelText("Filter data sources") as HTMLInputElement;
    assert.ok(group(), "both install rows are grouped before typing");
    fireEvent.change(input, { target: { value: "matches no account" } });
    assert.equal(input.value, "matches no account");
    assert.match(container.textContent ?? "", /No data sources match/);
    assert.equal(group(), null, "the current filter hides the group");
    page.rerender(tree("install"));
    assert.equal(input.value, "", "named navigation clears the filter");
    assert.ok(group()?.querySelector('button[aria-expanded="true"]'), "the linked group opens");
    fireEvent.change(input, { target: { value: "face" } });
    assert.equal(input.value, "face");
    page.rerender(tree(null));
    assert.equal(input.value, "face", "leaving the named group keeps the typed filter");
    assert.equal(group(), null, "the kept filter still applies, so matching rows show flat instead of as a group");
    page.rerender(tree("install"));
    assert.equal(input.value, "", "arriving on the named group again clears the filter");
    assert.ok(group()?.querySelector('button[aria-expanded="true"]'), "the linked group opens again");
    fireEvent.change(input, { target: { value: "matches no account" } });
    assert.match(container.textContent ?? "", /No data sources match/);
    page.rerender(tree("install", "install"));
    assert.equal(input.value, "matches no account", "rerendering the same arrival does not clear input");
    page.rerender(tree("install", "second-server-arrival"));
    assert.equal(input.value, "", "the same named URL arriving again clears the actual filter");
    assert.ok(group()?.querySelector('button[aria-expanded="true"]'));
    assert.doesNotMatch(container.textContent ?? "", /No data sources match/);
  } finally {
    page.unmount();
    Object.assign(globals, previousDomTypes, { window: originals.window, self: originals.self, document: originals.document, React: originals.React, IS_REACT_ACT_ENVIRONMENT: originals.act });
    dom.window.close();
  }
});
