// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// "Not fully up to date": which rows it holds, their order, and how the list and its phone and removed rows are drawn.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { buildSourcesDemoSummaries } from "./sources-demo-data.ts";
import { SourcesView } from "./sources-view.tsx";
import {
  filterSourcesForList, groupSourcesForList, isActiveSourceListRow, sourceRowMenuItems, toSourcesView, type SourceInstanceView,
} from "./sources-view-model.ts";

Object.assign(globalThis, { React });

const NOW = new Date("2026-11-24T12:00:00.000Z");

function live(): SourceInstanceView {
  const [first] = toSourcesView(buildSourcesDemoSummaries("healthy"), { now: NOW }).filter(isActiveSourceListRow);
  assert.ok(first);
  return first;
}

/** A source you sync yourself, fine unless `over` says otherwise. */
function row(name: string, over: Partial<SourceInstanceView> = {}, words: Partial<SourceInstanceView["statusWords"]> = {}): SourceInstanceView {
  const base = live();
  return {
    ...base, id: name, displayName: name, rowTitle: name, isRunning: false, isLocalDevicePush: false,
    lastRunFailed: false, lastRunStopped: false, stoppedByPerson: false,
    listSync: { at: "2026-11-20T00:00:00Z", scheduled: false, overdue: false, olderNeed: false },
    statusWords: { row: 20, words: "Synced", tone: "plain", needsYou: false, action: null, ...words },
    ...over,
  };
}
const failed = (name: string, at: string | null = "2026-11-20T00:00:00Z", over: Partial<SourceInstanceView> = {}) =>
  row(name, { lastRunFailed: true, lastRunStopped: true, listSync: { at, scheduled: false, overdue: false, olderNeed: false }, ...over },
    { row: 16, words: "The last sync stopped.", action: { kind: "sync_now", label: "Try again", filled: false } });

const names = (rows: readonly SourceInstanceView[]) => rows.map((item) => item.displayName);

function render(instances: readonly SourceInstanceView[], pagingInPlay = false): Document {
  const noop = async () => {};
  const html = renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never },
    createElement(PersonDateProvider, { settings: { language: "en-US", zone: 0 }, children: createElement(SourcesView, {
      instances: [...instances], interactive: true, pagingInPlay, reactivateAction: noop, resumeAction: noop,
      runNowAction: async () => ({ ok: true as const, run_id: "r", trace_id: "r" }),
    }) })));
  return new JSDOM(html).window.document;
}
const heading = (doc: Document) => doc.querySelector("#not-up-to-date h2")?.textContent ?? null;

test("none, one and every source not fully up to date", () => {
  assert.equal(heading(render([row("Fine")])), null);
  assert.equal(heading(render([row("Fine"), failed("Late")])), "Not fully up to date · 1");
  const all = render([failed("B"), failed("A")]);
  assert.equal(heading(all), "Not fully up to date · 2");
  assert.equal(all.querySelectorAll('[data-source-row]').length, 2);
  assert.doesNotMatch(all.body.textContent ?? "", /You sync these yourself|No data sources/);
});

test("oldest last sync first, a source that never synced before them, then by name", () => {
  const groups = groupSourcesForList([failed("Newer", "2026-11-22T00:00:00Z"), failed("Older", "2026-08-01T00:00:00Z"), failed("Never", null), failed("Also older", "2026-08-01T00:00:00Z")], "name");
  assert.deepEqual(names(groups.behind), ["Never", "Also older", "Older", "Newer"]);
});

test("missing records count after a sync; age, a person's Stop and a source that never synced do not", () => {
  const groups = groupSourcesForList([
    row("Some stuck", {}, { row: 15 }),
    row("Very old", { listSync: { at: "2025-01-01T00:00:00Z", scheduled: true, overdue: true, olderNeed: false } }),
    row("Stopped by me", { lastRunStopped: true, stoppedByPerson: true }, { row: 16 }),
    row("Never synced", { listSync: { at: null, scheduled: false, overdue: false, olderNeed: false } }, { row: 16 }),
    failed("Needs sign-in", null, { statusWords: { row: 16, words: "Sign in again", tone: "attention", needsYou: true, action: null } }),
  ], "name");
  assert.deepEqual(names(groups.behind), ["Some stuck"]);
  assert.deepEqual(names(groups.needs), ["Needs sign-in"]);
});

test("a person's Stop is read from the run, and a stop DataConnect made is not one", () => {
  const [base] = buildSourcesDemoSummaries("healthy");
  assert.ok(base?.last_run);
  const view = (reason: string) => toSourcesView([{ ...base, last_run: { ...base.last_run!, status: "cancelled", failure_reason: null, terminal_reason: reason } }], { now: NOW })[0]!;
  assert.equal(view("owner_cancelled").stoppedByPerson, true);
  assert.equal(view("owner_cancel_forced").stoppedByPerson, true);
  assert.equal(view("system_cancelled").stoppedByPerson, false);
});

test("a sync running after a failure is under Syncing now", () => {
  const groups = groupSourcesForList([failed("Retrying", null, { isRunning: true })], "name");
  assert.deepEqual([names(groups.running), names(groups.behind)], [["Retrying"], []]);
});

test("the filter narrows the group, and a paged list claims no count", () => {
  const rows = [failed("Alpha"), failed("Beta")];
  assert.deepEqual(names(groupSourcesForList(filterSourcesForList(rows, "bet"), "name").behind), ["Beta"]);
  assert.equal(heading(render(rows, true)), "Not fully up to date");
});

test("on a phone the everyday Sync now is in the menu; a repair button is still drawn", async () => {
  const sync = { kind: "sync_now" as const, label: "Sync now", filled: false };
  const doc = render([row("Mine", {}, { action: sync }), failed("Late")]);
  const button = (id: string) => doc.querySelector(`[data-source-row="${id}"] button.rr-g-need-action`)!;
  assert.equal(button("Mine").textContent, "Sync now");
  assert.ok(button("Mine").classList.contains("rr-s-wide-only"));
  assert.equal(button("Late").textContent, "Try again");
  assert.ok(!button("Late").classList.contains("rr-s-wide-only"));
  const [css, view] = await Promise.all(["./sources-view.css", "./sources-view.tsx"].map((path) => readFile(new URL(path, import.meta.url), "utf8")));
  // The menu is closed in static markup, so its phone item is read from the source.
  assert.match(view!, /phoneSync \? <Menu\.Item className="rr-s-menu__item rr-s-phone-only"/);
  const phone = css!.slice(css!.lastIndexOf("@media (max-width: 600px)"));
  assert.match(css!, /\.rr-s-menu__item\.rr-s-phone-only \{\s*display: none;/);
  assert.match(phone, /\.rr-s-phone-only \{\s*display: block;/);
  assert.match(phone, /\.rr-s-wide-only \{\s*display: none;/);
});

test("Sort is offered from eight scheduled sources", () => {
  const scheduled = (count: number) => Array.from({ length: count }, (_, i) =>
    row(`S${i}`, { listSync: { at: "2026-11-20T00:00:00Z", scheduled: true, overdue: false, olderNeed: false } }));
  assert.equal(render(scheduled(7)).querySelector(".rr-s-sort"), null);
  assert.match(render(scheduled(8)).querySelector(".rr-s-sort")?.textContent ?? "", /Sort:/);
});

test("removed sources and archived entries are one last group; only a source that can return offers Sync again", () => {
  const removed = row("Gone", { revoked: true }, { row: 3, words: "Disconnected", action: { kind: "sync_again", label: "Sync again", filled: false } });
  const archived = row("Old", { revoked: true, archived: true, archiveLine: "12 records" });
  const doc = render([removed, archived, row("Mine")]);
  const groups = [...doc.querySelectorAll("h2")].map((h) => h.textContent);
  assert.equal(groups.at(-1), "Removed · 2");
  assert.match(doc.body.textContent ?? "", /These no longer sync\. Your records are kept\./);
  const buttons = (id: string) => [...doc.querySelectorAll(`[data-source-row="${id}"] .rr-g-need-action`)].map((b) => b.textContent);
  assert.deepEqual(buttons("Gone"), ["Sync again"]);
  assert.deepEqual(buttons("Old"), []);
  assert.deepEqual(sourceRowMenuItems(archived).map((item) => item.kind), ["open"]);
});

test("Remove opens the source's own removal section", () => {
  const items = sourceRowMenuItems(row("Mine"));
  assert.deepEqual(items.find((item) => item.kind === "remove"), { kind: "remove", href: `${live().detailHref}#danger-zone`, label: "Remove…" });
});

test("a removed source offers Sync again only where signing in again returns to it, for each way of signing in", () => {
  const [base] = buildSourcesDemoSummaries("healthy");
  assert.ok(base);
  const buttons = (kind: string, returns: boolean | undefined) => {
    const views = toSourcesView([{ ...base, status: "revoked", revoked_at: NOW.toISOString(), source_binding_kind: kind, sign_in_returns_to_this_connection: returns }], { now: NOW });
    const doc = render(views);
    return [...doc.querySelectorAll("[data-source-row] .rr-g-need-action")].map((node) => node.textContent);
  };
  assert.deepEqual(buttons("static_secret", true), ["Sync again"], "a saved key");
  assert.deepEqual(buttons("browser_collector", true), ["Sync again"], "a browser sign-in");
  assert.deepEqual(buttons("account", true), ["Sync again"], "no sign-in");
  assert.deepEqual(buttons("provider_auth_account", true), ["Sync again"], "a provider sign-in with a verified account");
  assert.deepEqual(buttons("provider_auth_account", false), ["Set up again"], "a provider sign-in without one");
  assert.deepEqual(buttons("provider_auth_account", undefined), ["Set up again"], "an older server says nothing about a provider sign-in");
  assert.deepEqual(buttons("static_secret", undefined), ["Sync again"], "an older server, another way of signing in");
});

test("a source this version cannot sync is not under Syncing on a schedule", () => {
  const scheduled = { at: "2026-09-16T00:00:00Z", scheduled: true, overdue: false, olderNeed: false };
  const cannot = row("Cannot", { listSync: scheduled }, { row: 4, words: "Cannot can’t sync in this version of DataConnect yet." });
  const groups = groupSourcesForList([cannot, row("Fine", { listSync: scheduled })], "name");
  assert.deepEqual([names(groups.behind), names(groups.scheduled)], [["Cannot"], ["Fine"]]);
});

test("a row's button says the status's own word, as the source's page does", () => {
  const some = row("Some", {}, { row: 16, words: "Not copied: your friends.", action: { kind: "sync_now", label: "Try again", filled: false } });
  const doc = render([some]);
  assert.equal(doc.querySelector('[data-source-row="Some"] button.rr-g-need-action')?.textContent, "Try again");
});

test("on a phone a list row's button keeps its own width, outside the Needs you box", async () => {
  const css = await readFile(new URL("./sources-view.css", import.meta.url), "utf8");
  assert.match(css, /\.rr-s \.rr-g-need-row:not\(\.rr-g-needs \*\) > \.rr-g-need-action > button \{\s*width: auto;/);
});
