// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import AuditError from "./activity/error.tsx";
import { CommandPaletteProvider } from "./components/command-palette.tsx";
import { createReadErrorBoundary } from "./components/read-error-boundary.tsx";
import DeploymentError from "./server-checks/error.tsx";
import DeviceExportersError from "./device-exporters/error.tsx";
import EventSubscriptionsError from "./webhooks/error.tsx";
import ExploreError from "./explore/error.tsx";
import SchedulesError from "./schedules/error.tsx";
import SourcesError from "./data-sources/error.tsx";
import SyncsError from "./sync-history/error.tsx";
import { markRecordsReadFresh } from "./sources/last-known-read.ts";

const pages = [
  ["Data sources", SourcesError],
  ["This page", DeploymentError],
  ["Schedules", SchedulesError],
  ["Sync history", SyncsError],
  ["Activity", AuditError],
  ["Collectors on your devices", DeviceExportersError],
  ["Webhooks", EventSubscriptionsError],
] as const;

for (const [page, Boundary] of pages) {
  test(`${page} reports a persistent failure and lets the owner retry`, async (t) => {
    const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
    const globals = {
      Element: window.Element,
      HTMLElement: window.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
      MutationObserver: window.MutationObserver,
      Node: window.Node,
      React,
      document: window.document,
      self: window,
      window,
    };
    Object.assign(globalThis, globals);
    t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date("2026-12-01T10:05:00Z") });

    const container = window.document.getElementById("root");
    assert.ok(container);
    const root = createRoot(container);
    t.after(async () => {
      await act(() => root.unmount());
      window.close();
      for (const name of Object.keys(globals)) {
        Reflect.deleteProperty(globalThis, name);
      }
    });

    const renderError = (error: Error, key: number) => {
      const boundary = createElement(Boundary, { error, key, retry });
      root.render(createElement(CommandPaletteProvider, { children: boundary }));
    };
    let catches = 0;
    const retry = t.mock.fn(() => {
      // Next remounts the fallback when its retry encounters another error.
      catches += 1;
      renderError(new Error("Read failed"), catches);
    });

    if (page === "Data sources") {
      const rejection = Object.assign(new Error("Invalid request"), { status: 400 });
      await act(() => {
        renderError(rejection, catches);
      });
      assert.equal(container.querySelector("h1")?.textContent, "Data sources couldn’t load.");
      assert.equal(container.querySelector('[aria-busy="true"]'), null);
      await act(() => t.mock.timers.tick(300));
      assert.equal(retry.mock.callCount(), 0, "a deterministic request rejection skips quiet retry");
    }

    if (page === "Data sources") markRecordsReadFresh(Date.now() - 5 * 60_000);
    await act(() => {
      renderError(new Error("Read failed"), catches);
    });
    if (page === "Data sources") {
      assert.match(container.textContent ?? "", /Updated 5 minutes ago/);
    }
    for (const delay of [300, 600, 1200, 2400, 4800]) {
      assert.ok(container.querySelector('[aria-busy="true"]'), "quiet retries show loading placeholders");
      assert.equal(container.querySelector("h1"), null);
      await act(() => t.mock.timers.tick(delay));
    }

    assert.equal(container.querySelector("h1")?.textContent, `${page} couldn’t load.`);
    assert.equal(container.querySelector('[aria-busy="true"]'), null);
    assert.equal(retry.mock.callCount(), 4);
    await act(() => t.mock.timers.tick(30_000));
    assert.equal(retry.mock.callCount(), 4, "the failure view stays put");

    if (page === "Data sources") {
      assert.equal(container.querySelector('a[href="/settings/troubleshooting"]')?.textContent, "Troubleshooting");
    }
    const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === "Try again");
    assert.equal(button?.textContent, "Try again");
    assert.ok(button);
    await act(() => button.click());
    assert.equal(retry.mock.callCount(), 5);
    assert.ok(container.querySelector('[aria-busy="true"]'), "manual retry starts a fresh recovery window");
    await act(() => t.mock.timers.tick(300));
    assert.equal(retry.mock.callCount(), 6);
  });
}

test("a read failure after a minute of recovery gets the full quiet retry window", async (t) => {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  Object.assign(globalThis, { Element: window.Element, HTMLElement: window.HTMLElement, MutationObserver: window.MutationObserver, Node: window.Node, React, self: window, window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  t.mock.method(console, "error", () => undefined);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });

  const container = window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for (const name of ["Element", "HTMLElement", "MutationObserver", "Node", "React", "self", "window", "document", "IS_REACT_ACT_ENVIRONMENT"]) {
      Reflect.deleteProperty(globalThis, name);
    }
  });

  const Boundary = createReadErrorBoundary("Test page", { loading: "Loading" });
  let failures = 0;
  const renderFailure = () => {
    failures += 1;
    root.render(createElement(CommandPaletteProvider, { children: createElement(Boundary, { error: new Error("Read failed"), key: failures, retry }) }));
  };
  const retry = t.mock.fn(renderFailure);
  const delays = [300, 600, 1200, 2400, 4800];

  await act(renderFailure);
  for (const delay of delays) {
    // biome-ignore lint/performance/noAwaitInLoops: Each retry schedules the next timer.
    await act(() => t.mock.timers.tick(delay));
  }
  assert.equal(failures, 5);
  assert.equal(container.querySelector("h1")?.textContent, "Test page couldn’t load.");

  await act(() => root.render("Read recovered"));
  t.mock.timers.tick(61_000);
  await act(renderFailure);
  for (const delay of delays) {
    assert.ok(container.textContent?.includes("Loading"));
    assert.equal(container.querySelector("h1"), null);
    // biome-ignore lint/performance/noAwaitInLoops: Each retry schedules the next timer.
    await act(() => t.mock.timers.tick(delay));
  }
  assert.equal(failures, 10);
  assert.equal(container.querySelector("h1")?.textContent, "Test page couldn’t load.");
});


test("Explore retries the read and shows the recovered records", async (t) => {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const globals = {
    Element: window.Element, HTMLElement: window.HTMLElement, MutationObserver: window.MutationObserver,
    Node: window.Node, React, self: window, window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
  };
  Object.assign(globalThis, globals);
  t.mock.method(console, "error", () => {});
  const container = window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  const read = t.mock.fn<() => string>();
  read.mock.mockImplementationOnce(() => { throw new Error("Read failed"); });
  read.mock.mockImplementation(() => "Practice record");
  const error = new Error("Read failed");
  const showError = () => root.render(createElement(CommandPaletteProvider, { children: createElement(ExploreError, { error, retry }) }));
  const retry = () => showRead();
  function showRead() {
    try {
      root.render(read());
    } catch {
      showError();
    }
  }

  await act(showRead);
  const button = [...container.querySelectorAll("button")].find(candidate => candidate.textContent === "Try again");
  assert.ok(button);
  await act(() => button?.click());
  assert.equal(read.mock.callCount(), 2);
  assert.equal(container.textContent, "Practice record");
});
