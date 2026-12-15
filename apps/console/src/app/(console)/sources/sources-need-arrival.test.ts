// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { NeedArrivalLink, OpenNeedOnArrival } from "../components/needs-you.tsx";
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
  const navigations: string[] = [];
  const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {},
    push(href: string) { navigations.push(href); }, replace() {}, prefetch() {} };
  const demo = buildSourcesDemoSummaries("attention").find(source => source.connection_id === statusSampleConnectionId(4));
  assert.ok(demo);
  const fixture = toSourcesView([demo, { ...demo, connection_id: "another-install-fixture" }], { inventoryComplete: true });
  assert.equal(fixture.filter(row => row.needKind === "install").length, 2);
  const noop = async () => {};
  const tree = () => {
    const params = new URLSearchParams(dom.window.location.search);
    const kind = params.get("need") === "install" ? "install" : null;
    const arrival = params.get("need_arrival") ?? undefined;
    return React.createElement(AppRouterContext.Provider, { value: router },
      React.createElement(OpenNeedOnArrival, { kind, arrival, children: React.createElement(SourcesView, {
        instances: fixture, interactive: true, pagingInPlay: true, reactivateAction: noop,
        resumeAction: noop, resumeScheduleAction: noop, revokeAction: noop,
        async runNowAction() { throw new Error("must not start a sync"); },
      }) }));
  };
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const page = render(tree(), { container });
  const visit = (search: string) => {
    dom.window.history.pushState(null, "", `/data-sources${search}`);
    page.rerender(tree());
  };
  try {
    const group = () => container.querySelector('[data-need-kind="install"]');
    const input = page.getByLabelText("Filter data sources") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "matches no account" } });
    assert.equal(group(), null, "the current filter hides the group");
    visit("?need=install&need_arrival=first");
    assert.equal(input.value, "", "named navigation clears the filter");
    assert.ok(group()?.querySelector('button[aria-expanded="true"]'), "the linked group opens");
    fireEvent.change(input, { target: { value: "face" } });
    assert.equal(input.value, "face");
    page.rerender(tree());
    assert.equal(input.value, "face", "a poll at the same URL is not a new arrival");
    // Filtering flattens the group, so clear it to reach its Hide button.
    fireEvent.change(input, { target: { value: "" } });
    const hide = group()?.querySelector('button[aria-expanded="true"]');
    assert.ok(hide);
    fireEvent.click(hide);
    assert.ok(group()?.querySelector('button[aria-expanded="false"]'));
    fireEvent.change(input, { target: { value: "face" } });
    visit("?need=install&need_arrival=second");
    assert.equal(input.value, "", "clicking the same need again clears the filter");
    assert.ok(group()?.querySelector('button[aria-expanded="true"]'), "the same group reopens");
    fireEvent.change(input, { target: { value: "face" } });
    visit("");
    assert.equal(input.value, "face", "leaving the named group keeps the typed filter");
    assert.equal(group(), null, "matching rows show flat while the filter is applied");
    fireEvent.change(input, { target: { value: "" } });
    assert.ok(group()?.querySelector('button[aria-expanded="false"]'), "clearing the filter proves the departed group is closed");

    const href = "/data-sources?need=install#older-source-needs";
    const link = React.createElement(NeedArrivalLink, { href, children: "Install group" });
    const noRouter = render(link);
    assert.equal(noRouter.getByRole("link", { name: "Install group" }).getAttribute("href"), href);
    noRouter.unmount();

    const routed = render(React.createElement(AppRouterContext.Provider, { value: router }, link));
    try {
      const arrivalLink = routed.getByRole("link", { name: "Install group" });
      fireEvent.click(arrivalLink);
      fireEvent.click(arrivalLink);
      const visits = navigations.map((url) => new URL(url, dom.window.location.origin));
      assert.equal(visits.length, 2);
      assert.ok(visits.every((next) => next.hash === "#older-source-needs" && next.searchParams.get("need") === "install"));
      const keys = visits.map((next) => next.searchParams.get("need_arrival"));
      assert.ok(keys.every(Boolean));
      assert.equal(new Set(keys).size, 2);
    } finally {
      routed.unmount();
    }
  } finally {
    page.unmount();
    Object.assign(globals, previousDomTypes, { window: originals.window, self: originals.self, document: originals.document, React: originals.React, IS_REACT_ACT_ENVIRONMENT: originals.act });
    dom.window.close();
  }
});

test("the demo and real Data sources rendering both pass the explicit arrival token", async () => {
  const code = await readFile(new URL("../data-sources/page.tsx", import.meta.url), "utf8");
  const mounts = [...code.matchAll(/<OpenNeedOnArrival\b[^>]*>/g)].map(([tag]) => tag);
  assert.equal(mounts.length, 2);
  assert.ok(mounts.every((tag) => tag.includes("arrival={needArrival}")));
  assert.match(code, /typeof params\.need_arrival === "string" \? params\.need_arrival : undefined/);
});
