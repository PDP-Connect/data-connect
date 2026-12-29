// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import { buildSourcesDemoSummaries } from "./sources-demo-data.ts";
import { SourcesView } from "./sources-view.tsx";
import { toSourcesView } from "./sources-view-model.ts";
import { connectorLookupKey } from "../lib/connector-install-presentation.ts";
import { buildUpdatesReadyDemo, readUpdatesReadySafely, type UpdatesReadyModel } from "./updates-ready-model.ts";

Object.assign(globalThis, { React });

// The updates line shows only when a data source cannot sync until it is installed again.
function needingInstall(instances: ReturnType<typeof toSourcesView>) {
  return instances.map((instance, at) => at === 0 ? { ...instance, needKind: "install" as const, statusWords: { ...instance.statusWords, needsYou: true } } : instance);
}

function listElement(
  updates: Promise<UpdatesReadyModel | null | "unavailable">,
  installNeeded = true,
  instances = toSourcesView(buildSourcesDemoSummaries("healthy")),
) {
  const router = { back() {}, forward() {}, push() {}, replace() {}, refresh() {}, prefetch: async () => {}, hmrRefresh() {} };
  const noopFormAction = async () => {};
  const noopRunNowAction = async () => ({
    ok: true as const,
    run_id: "test-run",
    trace_id: "test-run",
  });
  return (
    createElement(AppRouterContext.Provider, { value: router as never },
      createElement(SourcesView, {
        instances: installNeeded ? needingInstall(instances) : instances,
        interactive: false,
        reactivateAction: noopFormAction,
        resumeAction: noopFormAction,
        runNowAction: noopRunNowAction,
        updatesReady: updates,
      })
    )
  );
}

function renderList(updates: Promise<UpdatesReadyModel | null | "unavailable">): string {
  return renderToStaticMarkup(listElement(updates));
}

/** Waits for every Suspense boundary, so the update line has really settled. */
async function prerenderList(updates: Promise<UpdatesReadyModel | null | "unavailable">, installNeeded = true): Promise<string> {
  const { prelude } = await prerender(listElement(updates, installNeeded));
  return new Response(prelude).text();
}

// DIRECTION.md, “Data sources /sources”: a failed update read shows no update line.
test("failed update reads remain unavailable while partial inventories make no update claim", async () => {
  assert.equal(await readUpdatesReadySafely(() => Promise.reject(Object.assign(new Error("unavailable"), { name: "ReferenceServerUnreachableError" }))), "unavailable");
  assert.equal(await readUpdatesReadySafely(() => {
    throw Object.assign(new Error("thrown before a promise"), { name: "ReferenceServerUnreachableError" });
  }), "unavailable");
  assert.equal(await readUpdatesReadySafely(() => Promise.resolve({
    catalog: [],
    existingConnectionCounts: {},
    lifecycleFor: () => null,
    packageInventoryIncomplete: true,
  })), "unavailable");
});

// DIRECTION.md, “Data sources /sources”: a settled update read places its line above the list (positive control for the tests below).
test("a settled update read shows its line above the list", async () => {
  const markup = await prerenderList(Promise.resolve(buildUpdatesReadyDemo("update-two")));
  assert.match(markup, /Updates are ready for 2 services\./);
  assert.ok(markup.indexOf("Data source updates") < markup.indexOf('data-testid="sources-list"'));
  assert.match(markup, /href="\/settings\/data-source-updates"[^>]*>View updates</);
});

test("no update line shows while no data source needs an update to sync", async () => {
  const markup = await prerenderList(Promise.resolve(buildUpdatesReadyDemo("update-two")), false);
  assert.match(markup, /data-testid="sources-list"/);
  assert.doesNotMatch(markup, /Updates are ready/);
});

// DIRECTION.md, “Data sources /sources”: a rejected update read never replaces or blocks the list.
test("list renders when the separate updates read rejects", async () => {
  const markup = await prerenderList(readUpdatesReadySafely(() => Promise.reject(Object.assign(new Error("unavailable"), { name: "ReferenceServerUnreachableError" }))));
  assert.match(markup, /data-testid="sources-list"/);
  assert.match(markup, /Couldn’t check for data source updates/);
  assert.doesNotMatch(markup, /View updates<\/a><\/span>/);
});

// DIRECTION.md, “Data sources /sources”: a read that never resolves leaves an empty update boundary and renders the list.
test("list renders while the separate updates read never resolves", () => {
  const never = readUpdatesReadySafely(() => new Promise(() => {}));
  const markup = renderList(never);
  assert.match(markup, /data-testid="sources-list"/);
  assert.doesNotMatch(markup, /View updates<\/a><\/span>/);
});

// DIRECTION.md, “Data sources /sources”: the page starts the update read apart from the list read and only through the safe wrapper.
test("the list page passes the update read through the safe wrapper", async () => {
  const { readFile } = await import("node:fs/promises");
  const page = await readFile(new URL("../data-sources/page.tsx", import.meta.url), "utf8");
  // The page reads the person's install permission once; the updates list and each row's Update follow it.
  assert.match(page, /const \[viewerCanUpdateConnectors, [^\]]*\] = await Promise\.all\(\[personMayChangeInstall\(\), /);
  assert.match(page, /const updatesReady = !viewerCanUpdateConnectors \? undefined : readUpdatesReadySafely\(\(\) => withinDeadline\(readCatalog\(\), UPDATES_READ_DEADLINE_MS\)\);/);
  assert.doesNotMatch(page, /await readAddSourceCatalog/);
});

test("the update notice has one action and no disclosure", async () => {
  const markup = await prerenderList(Promise.resolve(buildUpdatesReadyDemo("update-four")));
  assert.match(markup, /Updates are ready for 4 services\./);
  assert.doesNotMatch(markup, /Show them|See what changes|Update all/);
});

test("the healthy list marks just the service whose update waits for the person", async () => {
  const [first] = toSourcesView(buildSourcesDemoSummaries("healthy"));
  assert.ok(first);
  const waitingFor = new Set([connectorLookupKey(first.connectorId)]);
  const html = await prerenderList(Promise.resolve({ serviceCount: 1, waitingFor }), false);
  assert.equal(html.match(/An update is waiting\./g)?.length, 1);
  assert.doesNotMatch(await prerenderList(Promise.resolve(null), false), /An update is waiting/);
  const failed = readUpdatesReadySafely(async () => { throw new Error("invalid catalog"); });
  assert.equal(await failed, "unavailable");
  const list = await prerenderList(failed, false);
  assert.match(list, /data-testid="sources-list"/);
  assert.doesNotMatch(list, /An update is waiting/);
});

test("the list does not mark a separately registered source with the same folded name", async () => {
  const [source] = toSourcesView(buildSourcesDemoSummaries("healthy"));
  assert.ok(source);
  const updates = Promise.resolve({
    serviceCount: 1, exactFamilies: new Set(["practice-source"]), waitingFor: new Set(["practice-source"]),
  });
  const { prelude } = await prerender(listElement(updates, false, [{ ...source, connectorId: "practice_source" }]));
  assert.doesNotMatch(await new Response(prelude).text(), /An update is waiting/);
});
