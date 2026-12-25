// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { buttonClass } from "../components/button.tsx";
import type { RefConnectorSummary } from "../lib/ref-client.ts";
import { sourceStatusWords } from "../lib/source-status-words.ts";
import { SourceRowStatus } from "./source-row-status.tsx";
import { buildSourcesDemoSummaries, statusSampleConnectionId } from "./sources-demo-data.ts";
import { SourcesView } from "./sources-view.tsx";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { filterSourcesForList, orderSourcesForList, sourceRowMenuItems, toSourcesView } from "./sources-view-model.ts";

const NOW = new Date("2026-11-24T12:00:00.000Z");
const BANNED_WORDS_RE =
  /\b(verdict|coverage|fleet|projection|grant|bearer|manifest|run|stream|connector|instance|reference server)\b/i;
const noopFormAction = async () => {};
const noopRunNowAction = async () => ({
  ok: true as const,
  run_id: "test-run",
  trace_id: "test-run",
});

Object.assign(globalThis, { React });

function seededViews(scenario: "mixed" | "healthy" | "attention") {
  const summaries = buildSourcesDemoSummaries(scenario);
  return {
    summaries,
    instances: toSourcesView(summaries, { now: NOW }),
  };
}

function renderedCopy(markup: string): string {
  const text = markup.replace(/<[^>]*>/g, " ");
  const accessibleLabels = [...markup.matchAll(/(?:aria-label|alt|placeholder|title)="([^"]*)"/g)]
    .map((match) => match[1] ?? "")
    .join(" ");
  return `${text} ${accessibleLabels}`;
}

// DIRECTION.md, “Data sources /sources”: status words and row number come from the shared status result.
test("each rendered source status carries the shared words, status row, and connection id", () => {
  for (const scenario of ["mixed", "healthy", "attention"] as const) {
    const { summaries, instances } = seededViews(scenario);
    for (const summary of summaries) {
      const instance = instances.find((row) => row.connectionId === summary.connection_id);
      assert.ok(instance, `missing projected source ${summary.connection_id}`);
      const status = sourceStatusWords(summary, { now: NOW });
      const markup = renderToStaticMarkup(createElement(SourceRowStatus, { instance }));
      assert.match(markup, new RegExp(`data-status-row="${status.row}"`));
      assert.match(markup, new RegExp(`data-source-id="${summary.connection_id}"`));
      // The time may sit in its own item, so compare the words as text, whole and in order; the dot between them is drawn by the style.
      assert.ok(
        renderedCopy(markup).replace(/\s+/g, " ").includes(status.words.replace(" · ", " ").replace(/\s+/g, " ")),
        `status words missing for row ${status.row}`
      );
      if (status.words.includes(" · ")) {
        assert.match(markup, /rr-s-row__status-when/, `time not kept whole for row ${status.row}`);
        assert.doesNotMatch(markup, /rr-s-row__status-when[^>]*>[^<]*·/, `dot inside the time for row ${status.row}`);
      }
    }
  }
});

// DIRECTION.md, “What must stay true” item 1: demo scenarios collectively exercise every list status.
test("seeded scenarios include every status row the sources list can show", () => {
  const rows = new Set<number>();
  for (const scenario of ["mixed", "healthy", "attention"] as const) {
    const { summaries } = seededViews(scenario);
    for (const summary of summaries) {
      rows.add(sourceStatusWords(summary, { now: NOW }).row);
    }
  }
  assert.deepEqual(
    [...rows].sort((a, b) => a - b),
    Array.from({ length: 24 }, (_, index) => index + 1)
  );
});

// DIRECTION.md, “Data sources /sources”: attention rows come first, then syncing, then the rest by name.
test("source rows sort by shared needs-you and syncing facts before name", () => {
  const instances = [...seededViews("mixed").instances, ...seededViews("attention").instances];
  const ordered = orderSourcesForList(
    instances.filter((instance) => !(instance.archived || instance.revoked || instance.setupFailed))
  );
  const firstNonUrgent = ordered.findIndex((instance) => instance.statusWords.tone !== "attention");
  assert.ok(firstNonUrgent > 0);
  assert.ok(ordered.slice(0, firstNonUrgent).every((instance) => instance.statusWords.tone === "attention"));
  assert.equal(ordered[firstNonUrgent]?.statusWords.row, 11);
  const byName = ordered.slice(firstNonUrgent + 1).map((instance) => instance.displayName);
  assert.deepEqual(
    byName,
    [...byName].sort((a, b) => a.localeCompare(b))
  );
});

// DIRECTION.md, “Data sources /sources”: filtering is local and matches a name or account.
test("source filters match the current page by name or account without changing its order", () => {
  const { instances } = seededViews("mixed");
  const rows = orderSourcesForList(instances);
  assert.deepEqual(
    filterSourcesForList(rows, "gmail").map((instance) => instance.displayName),
    ["Gmail · Gmail (personal)"]
  );
  assert.deepEqual(
    filterSourcesForList(rows, "youtube").map((instance) => instance.displayName),
    ["YouTube"]
  );
  assert.equal(filterSourcesForList(rows, "not here").length, 0);
});

// DIRECTION.md, “Data sources /sources”: the new row actions use real links/buttons and a Base UI menu.
test("sources rows link to their own page and use the shared keyboard menu", async () => {
  const [src, model] = await Promise.all([
    readFile(new URL("./sources-view.tsx", import.meta.url), "utf8"),
    readFile(new URL("./sources-view-model.ts", import.meta.url), "utf8"),
  ]);
  const { instances } = seededViews("healthy");
  const visible = instances.filter((instance) => !(instance.archived || instance.revoked || instance.setupFailed || instance.setupUnfinished));
  assert.ok(visible.length > 0);
  const { document } = new JSDOM(renderSourcesView(visible)).window;
  const rows = [...document.querySelectorAll("a.rr-g-row.rr-s-count-row")];
  for (const instance of visible) {
    assert.ok(rows.some((row) => row.getAttribute("href") === instance.detailHref),
      `shared row must open ${instance.detailHref}`);
  }
  assert.match(src, /import \{ Menu \} from "@base-ui\/react\/menu"/);
  assert.match(src, /<Menu\.Trigger aria-label=\{`More actions for \$\{instance\.displayName\}`\}/);
  // DIRECTION.md, “Data sources /sources”: the menu model supplies its visible destination label.
  assert.match(model, /label: "Open this data source"/);
  assert.match(src, /UpdatesReadySlot/);
});

// DIRECTION.md, “Data sources /sources”: without a device id in the list read, the device action keeps the detail route.
test("View this device links to the data source page when the list has no device id", () => {
  const base = seededViews("mixed").instances[0];
  assert.ok(base);
  const local = {
    ...base,
    isLocalDevicePush: true,
    sourceKind: "local_device" as const,
    statusWords: {
      ...base.statusWords,
      action: { kind: "view_device" as const, label: "View this device", filled: false },
    },
  };
  const html = renderSourcesView([local]);
  assert.ok(html.includes(`href="${local.detailHref}"`));
  // message-order-3: optional actions are in the row menu.
  assert.match(renderedCopy(html), /More actions/);
});

// DIRECTION.md, “Data sources /sources”: a successful row action links to the returned sync detail.
test("source row success toast links to the concrete sync page", async () => {
  const src = await readFile(new URL("./sources-view.tsx", import.meta.url), "utf8");
  assert.match(src, /syncHref: result\.run_id \? `\/sync-history\/\$\{encodeURIComponent\(result\.run_id\)\}` : undefined/);
  assert.match(src, /<Link href=\{toast\.syncHref\}>\{VIEW_SYNC_LABEL\}<\/Link>/);
});

// DIRECTION.md, “Data sources /sources”: an already-running response keeps the server message and active sync link.
test("source row already-running toast retains the active sync ID", async () => {
  const src = await readFile(new URL("./sources-view.tsx", import.meta.url), "utf8");
  const branch = src.slice(
    src.indexOf('result.reason === "already_running"'),
    src.indexOf("} else {", src.indexOf('result.reason === "already_running"'))
  );
  assert.match(branch, /message: result\.message/);
  assert.match(branch, /syncHref: result\.run_id \? `\/sync-history\/\$\{encodeURIComponent\(result\.run_id\)\}` : undefined/);
});

// DIRECTION.md, “What must stay true” item 3: seeded row status copy contains no technical words.
test("status copy rendered for every seeded scenario avoids banned words", () => {
  for (const scenario of ["mixed", "healthy", "attention"] as const) {
    const summaries = buildSourcesDemoSummaries(scenario);
    const instances = toSourcesView(summaries, { now: NOW });
    const router = {
      back() {},
      forward() {},
      push() {},
      replace() {},
      refresh() {},
      prefetch: async () => {},
      hmrRefresh() {},
    };
    const html = renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        { value: router as never },
        createElement(SourcesView, {
          instances,
          interactive: false,
          reactivateAction: noopFormAction,
          resumeAction: noopFormAction,
          runNowAction: noopRunNowAction,
        })
      )
    );
    assert.doesNotMatch(renderedCopy(html), BANNED_WORDS_RE, scenario);
  }
});

// DIRECTION.md, “Data sources /sources”: the loading placeholder has a title bar and rows without a detail panel.
test("sources loading placeholder uses the list skeleton shape", async () => {
  const loading = await readFile(new URL("../data-sources/loading.tsx", import.meta.url), "utf8");
  assert.match(loading, /<SourcesLoadingSkeleton \/>/);
  assert.doesNotMatch(loading, /rr-s-loading__panel|passport|master-detail/);
});

function renderSourcesView(instances: ReturnType<typeof toSourcesView>, pagingInPlay = false, interactive = false, language = "en-US"): string {
  const router = {
    back() {},
    forward() {},
    push() {},
    replace() {},
    refresh() {},
    prefetch: async () => {},
    hmrRefresh() {},
  };
  return renderToStaticMarkup(
    createElement(
      AppRouterContext.Provider,
      { value: router as never },
      createElement(PersonDateProvider, { settings: { language, zone: 0 }, children: createElement(SourcesView, {
        instances,
        interactive,
        pagingInPlay,
        reactivateAction: noopFormAction,
        resumeAction: noopFormAction,
        runNowAction: noopRunNowAction,
      }) })
    )
  );
}

// DIRECTION.md, “What must stay true” item 2: each count names what it counts. An archived data source
// that was also revoked is counted once, under Removed, as the list did before the change.
test("an archived and revoked data source appears only in the Removed group", () => {
  const { instances } = seededViews("mixed");
  const base = instances.find((instance) => !(instance.archived || instance.revoked || instance.setupFailed));
  assert.ok(base);
  const html = renderSourcesView([{ ...base, archived: true, id: "archived-revoked", revoked: true }]);
  assert.match(html, /Removed · 1/);
  assert.doesNotMatch(html, /Archived/, "the group is named once, Removed, as the entry's own name says (removed)");
  assert.doesNotMatch(html, /Disconnected · /);
});

// Design ruling 12-09, point 3: an archived entry comes after every data source, never among them.
test("the archived group is the last thing on the list", () => {
  const { instances } = seededViews("mixed");
  const base = instances.find((instance) => !(instance.archived || instance.revoked || instance.setupFailed));
  assert.ok(base);
  const html = renderSourcesView([
    { ...base, id: "live" },
    { ...base, archived: true, id: "archived" },
    { ...base, id: "disconnected", revoked: true },
    { ...base, id: "unfinished", setupUnfinished: true },
  ]);
  const at = (label: string) => {
    const index = html.indexOf(label);
    assert.ok(index >= 0, `${label} is shown`);
    return index;
  };
  assert.ok(at("Removed · 2") > at("Setup unfinished · 1"), "one Removed group, after Setup unfinished");
  assert.doesNotMatch(html, />Disconnected</);
});

// DIRECTION.md, “Data sources /sources” decision 6 (brief): the note counts the rows the filter acts on.
test("the paging filter note counts only the rows the filter searches", () => {
  const { instances } = seededViews("mixed");
  const listed = instances.filter((instance) => !(instance.archived || instance.revoked || instance.setupFailed));
  assert.ok(listed.length > 10, "the mixed scenario must show the filter");
  assert.ok(listed.length < instances.length, "the mixed scenario must hold folded rows too");
  const html = renderSourcesView(instances, true);
  assert.match(html, new RegExp(`Filtering the ${listed.length.toLocaleString()} data sources on this page\\.`));
});

// Lead decision (list-pictures 3): under the name only an account line, which the list read does not
// carry (RefConnectorSummary has no account field), so nothing; never "N kinds".
test("rows show no kind count or kind line under the name", () => {
  for (const scenario of ["mixed", "healthy", "attention"] as const) {
    const html = renderSourcesView(seededViews(scenario).instances);
    assert.doesNotMatch(renderedCopy(html), /\b\d[\d,]* kinds?\b/, scenario);
    assert.doesNotMatch(html, /rr-s-row__account/, scenario);
  }
});

// Lead decision (list-pictures 2, item 2): a renamed data source still says what it is; an unrenamed one adds nothing.
// Sweep 12-14: one name for a data source everywhere. A renamed row is "<service> · <its name>",
// so the service is in the name itself and no separate kind line repeats it.
test("a renamed row carries the connector's name in its one name, with no kind line", () => {
  const { instances } = seededViews("mixed");
  const renamed = instances.find((instance) => instance.displayName === "Signal · workstation");
  assert.ok(renamed, "the mixed sample must hold a renamed row");
  assert.equal(renamed.listKind, null);
  assert.doesNotMatch(renderSourcesView([renamed]), /rr-s-row__kind/);
  const same = instances.find((instance) => instance.displayName === "Gmail · Gmail (personal)");
  assert.ok(same);
  assert.doesNotMatch(renderSourcesView([same]), /rr-s-row__kind/);
});

// Lead decision (list-pictures 1): the retained-history ("Version churn") notice is not on the list.
test("the list shows no retained-history notice", async () => {
  const [view, page] = await Promise.all([
    readFile(new URL("./sources-view.tsx", import.meta.url), "utf8"),
    readFile(new URL("../data-sources/page.tsx", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(view, /ChurnNotice|sources-version-churn|Retained history/);
  assert.doesNotMatch(page, /churnAdvisory|buildSourcesChurnAdvisory/);
  for (const scenario of ["mixed", "healthy", "attention"] as const) {
    const copy = renderedCopy(renderSourcesView(seededViews(scenario).instances));
    assert.doesNotMatch(copy, /Version churn|retained|\bKB\b/i, scenario);
  }
});

// DIRECTION.md, “Data sources /sources” and lead decision (list-pictures 4): the filter box appears only
// above more than ten rows; its label is for screen readers and the placeholder labels it on screen.
test("the filter appears only for more than ten rows, labelled by its placeholder", () => {
  const listed = seededViews("mixed").instances.filter(
    (instance) => !(instance.archived || instance.revoked || instance.setupFailed)
  );
  assert.ok(listed.length > 10);
  const long = renderSourcesView(listed);
  assert.match(long, /<label class="sr-only" for="sources-filter">Filter data sources<\/label>/);
  assert.match(long, /placeholder="Filter by name or account"/);
  const short = renderSourcesView(listed.slice(0, 10));
  assert.doesNotMatch(short, /sources-filter/);
});

// DIRECTION.md, Values (changed 2026-11-25) and lead decision (list-pictures 6): every row button is outlined.
// round-4.md: only the first attention action is filled.
test("only the first needed row action is filled", () => {
  for (const scenario of ["mixed", "healthy", "attention"] as const) {
    const { instances } = seededViews(scenario);
    const html = renderSourcesView(instances);
    const rowButtons = [...html.matchAll(/<(?:button|a)[^>]*class="([^"]*pdpp-btn[^"]*)"[^>]*>/g)].map(
      (match) => match[1] ?? ""
    );
    if (instances.some((instance) => instance.statusWords.action)) {
      assert.ok(rowButtons.length > 0, scenario);
    }
    const needed = instances.filter((instance) => instance.statusWords.action && instance.statusWords.needsYou).length;
    const quiet = rowButtons.filter((className) => /pdpp-btn--ghost/.test(className)).length;
    assert.equal(rowButtons.length - quiet, Math.min(needed, 1), `${scenario}: only the first needed action is filled`);
  }
});

// Lead decision (list-pictures 8): each status row has one real-looking sample, still pinned to its row.
test("each status sample keeps its status row under a real-looking name", () => {
  const byConnection = new Map(
    (["mixed", "healthy", "attention"] as const)
      .flatMap((scenario) => buildSourcesDemoSummaries(scenario))
      .map((summary) => [summary.connection_id, summary])
  );
  for (let row = 1; row <= 24; row++) {
    const summary = byConnection.get(statusSampleConnectionId(row as Parameters<typeof statusSampleConnectionId>[0]));
    assert.ok(summary, `row ${row} has a sample`);
    assert.equal(sourceStatusWords(summary, { now: NOW }).row, row, summary.display_name);
    assert.doesNotMatch(summary.display_name, /^Sample\b|\d/, `row ${row}`);
  }
  for (const scenario of ["mixed", "healthy", "attention"] as const) {
    const names = buildSourcesDemoSummaries(scenario).map((summary) => summary.display_name);
    assert.equal(new Set(names).size, names.length, `${scenario} repeats a name`);
  }
});

// The duplicate-label notice reviews live data sources only, as before the change: archived and
// unfinished setups are not part of a set of live accounts.
test("archived and unfinished setups do not trigger the duplicate-label notice", () => {
  const { instances } = seededViews("mixed");
  const base = instances.find((instance) => !(instance.archived || instance.revoked || instance.setupFailed));
  assert.ok(base);
  const copies = [1, 2, 3].map((n) => ({
    ...base,
    archived: n !== 1,
    id: `dup-${n}`,
    needsOwnerLabel: true,
    setupFailed: false,
  }));
  copies.push({ ...base, id: "dup-4", needsOwnerLabel: true, setupFailed: true });
  assert.doesNotMatch(renderSourcesView(copies), /sources-duplicate-review/);
  const live = [1, 2].map((n) => ({ ...base, id: `live-${n}`, needsOwnerLabel: true }));
  assert.match(renderSourcesView(live), /sources-duplicate-review/);
});

test("unfinished setup is not shown in data sources", () => {
  const [base] = seededViews("mixed").instances;
  assert.ok(base);
  const html = renderSourcesView([{ ...base, archived: false, revoked: false, setupFailed: true, setupUnfinished: false }]);
  assert.doesNotMatch(html, /Setup unfinished|No records were collected\./);
});

test("only disconnected data sources: they are the list, with no sentence saying nothing is connected", () => {
  const { instances } = seededViews("mixed");
  const base = instances.find((instance) => !(instance.archived || instance.revoked || instance.setupFailed));
  const gone = instances.find((instance) => instance.statusWords.row === 3);
  assert.ok(base && gone);
  const one = renderSourcesView([{ ...gone, id: "gone" }]);
  // Row 23: the sentence is for an empty list; a list with a Disconnected group is not empty.
  assert.doesNotMatch(one, /No data sources are connected\./);
  assert.doesNotMatch(one, /No data sources on this page/);
  assert.match(one, /Your records are kept\./);
  // message-order-3: removed rows are visible in a plain group.
  assert.match(one, /<h2[^>]*>Removed · 1<\/h2>/);
  // One page of a longer list cannot count the group.
  assert.match(renderSourcesView([{ ...gone, id: "gone" }], true), /<h2[^>]*>Removed<\/h2>/);
  assert.match(one, /These no longer sync\. Your records are kept\./);
  assert.doesNotMatch(one, /<details/);
  // The group says "Removed"; its row does not say "Disconnected", and it offers the way back.
  const row = new JSDOM(one).window.document.querySelector('[data-source-row="gone"]');
  assert.ok(row, "the disconnected row is drawn");
  assert.doesNotMatch(row.textContent ?? "", /Disconnected/);
  assert.deepEqual([...row.querySelectorAll("button.rr-g-need-action")].map((button) => button.textContent), ["Sync again"]);
  assert.doesNotMatch(row.textContent ?? "", /Set up again/);
  const two = renderSourcesView([{ ...gone, id: "gone" }, { ...gone, id: "gone-2" }]);
  assert.doesNotMatch(two, /No data sources are connected\./);
  // A connected source keeps the group closed.
  assert.doesNotMatch(renderSourcesView([base, { ...gone, id: "gone" }]), /<details[^>]*\bopen\b/);
});

test("a paused row shows its last sync under the Paused heading and offers Resume on the row", () => {
  const paused = seededViews("mixed").instances.find((instance) => instance.statusWords.row === 10 && instance.statusWords.action?.kind === "resume");
  assert.ok(paused, "the sample list has a paused source with a resume");
  const html = renderSourcesView([paused]);
  assert.match(html, /Paused · 1/, "the group heading says Paused");
  const row = new JSDOM(html).window.document.querySelector(`[data-source-row="${paused.id}"]`);
  assert.ok(row);
  assert.doesNotMatch(row.textContent ?? "", /Paused/, "the row does not repeat the group heading");
  assert.match(row.querySelector(".rr-s-row__last-sync")?.textContent ?? "", /Last synced/, "the line under the name is the age of its data");
  assert.match(paused.statusWords.words, /^Paused( · last synced .+)?$/);
  const never = { ...paused, listSync: { at: null, scheduled: false, overdue: false, olderNeed: false } };
  const neverRow = new JSDOM(renderSourcesView([never])).window.document.querySelector(`[data-source-row="${paused.id}"]`);
  assert.ok(neverRow);
  assert.match(neverRow.textContent ?? "", /Not synced yet/, "a never-synced paused source says so plainly");
  assert.doesNotMatch(neverRow.textContent ?? "", /Paused/);
  assert.ok([...row.querySelectorAll("button")].some((button) => button.textContent === "Resume"), "Resume is a button on the row, not only in the menu");
  // The server never starts a paused connection, so the row offers Resume and no Sync now; it keeps its age.
  assert.ok(![...row.querySelectorAll("button")].some((button) => button.textContent === "Sync now"), "a paused row offers no Sync now");
  assert.ok(row.querySelector(".rr-s-row__last-sync"), "the paused row shows its age");
});

test("a removed account is told apart from its live siblings by the shared naming function", () => {
  const { summaries } = seededViews("mixed");
  const base = summaries.find((summary) => summary.source_visibility !== "archived");
  assert.ok(base);
  const steam = { ...base, connector_id: "steam", connector_display_name: "Steam", display_name: "Steam" };
  const views = toSourcesView([
    { ...steam, connection_id: "steam-1", connection_account_label: "Account 1" },
    { ...steam, connection_id: "steam-2", connection_account_label: "Account 2" },
    { ...steam, connection_id: "steam-removed", connection_account_label: "", source_visibility: "archived" },
  ], { now: NOW });
  assert.deepEqual(views.map((view) => view.displayName), ["Steam · Account 1", "Steam · Account 2", "Steam (removed)"]);
});

test("a late scheduled age stays plain when the row asks for no action", () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const late = { ...base, listSync: { at: "2026-11-19T12:00:00Z", scheduled: true, overdue: true, olderNeed: false } };
  const { document } = new JSDOM(renderSourcesView([late])).window;
  const age = document.querySelector(".rr-s-row__last-sync");
  assert.ok(age);
  assert.equal(age.getAttribute("data-overdue"), null);
});

test("every row you sync yourself has Sync now, including one whose status action starts the sync", () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const manual = {
    ...base,
    listSync: { at: new Date(NOW.getTime() - 86_400_000).toISOString(), scheduled: false, overdue: false, olderNeed: false },
    statusWords: { row: 17 as const, words: "Last synced yesterday. DataConnect checks it only when you ask.", tone: "plain" as const, needsYou: false, action: { kind: "sync_now" as const, label: "Sync now", filled: false } },
  };
  const html = renderSourcesView([manual]);
  assert.match(html, /You sync these yourself/);
  assert.ok([...new JSDOM(html).window.document.querySelectorAll("button")].some((button) => button.textContent === "Sync now"));
  assert.match(html, /rr-s-row__last-sync/);
});

test("a failed manual row has one start button and calls it Try again", () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const manual = {
    ...base,
    lastRunFailed: true,
    listSync: { at: null, scheduled: false, overdue: false, olderNeed: false },
    statusWords: { row: 16 as const, words: "The sync stopped.", tone: "plain" as const, needsYou: false,
      action: { kind: "sync_now" as const, label: "Try again", filled: false } },
  };
  assert.deepEqual(manualStarts(manual).controls, ["Try again"]);
});

test("a finished manual source can sync despite the server’s measurement advisory", () => {
  const [base] = buildSourcesDemoSummaries("healthy");
  assert.ok(base?.last_run && base.rendered_verdict);
  const manual = {
    ...base,
    schedule: null,
    manual_start: { admitted: true as const },
    owner_state: { ...base.owner_state!, resolver: "blocked_maintainer" as const },
    rendered_verdict: { ...base.rendered_verdict, required_actions: [{
      affects: [], audience: "maintainer", cta: "Some data from this source isn’t being measured yet".replace("’", "'"),
      kind: "code_fix", satisfied_when: { kind: "none" }, surface: { kind: "maintainer" },
      terminal: false, urgency: "soon",
    }] } as RefConnectorSummary["rendered_verdict"],
  };
  const [instance] = toSourcesView([manual], { now: NOW });
  assert.ok(instance);
  assert.match(renderSourcesView([instance]), /You sync these yourself/);
  assert.deepEqual(manualStarts(instance).controls, ["Sync now"]);
  const codeRequest = {
    actionTarget: "connection_detail",
    caveat: null,
    label: "Enter the code",
    notificationHint: null,
    variant: "structured" as const,
  };
  assert.deepEqual(sourceRowMenuItems({ ...instance, nextAction: codeRequest }).filter(item => item.kind === "sync"), []);
  const codeStatus = { ...instance.statusWords, action: { kind: "server_cta" as const, label: codeRequest.label, filled: true } };
  assert.deepEqual(sourceRowMenuItems({ ...instance, statusWords: codeStatus }).filter(item => item.kind === "sync"), []);
  const [withheld] = toSourcesView([{ ...manual, manual_start: null }], { now: NOW });
  assert.ok(withheld);
  assert.deepEqual(manualStarts(withheld).controls, []);
  assert.match(renderSourcesView([withheld]), /DataConnect can’t tell yet whether a sync can start/);
});

test("manual rows explain a withheld start and pushed copies stay with devices", () => {
  const [base] = buildSourcesDemoSummaries("healthy");
  assert.ok(base);
  const options = { now: NOW };
  const manual = { ...base, schedule: null, manual_start: null };
  const [unknown] = toSourcesView([manual], options);
  assert.ok(unknown);
  assert.match(renderSourcesView([unknown]), /DataConnect can’t tell yet whether a sync can start\./);
  assert.deepEqual(manualStarts(unknown).controls, []);
  const [device] = toSourcesView([{ ...manual, source_kind: "local_device" }], options);
  assert.ok(device);
  const html = renderSourcesView([device]);
  assert.match(html, /From your devices/);
  assert.doesNotMatch(html, /You sync these yourself/);
});

test("a source waiting for a security code leads to the sync where the code is entered", () => {
  const [base] = buildSourcesDemoSummaries("healthy");
  assert.ok(base);
  const waiting = {
    ...base,
    owner_state: { evidence_as_of: NOW.toISOString(), owner_of_state: "owner" as const, posture: "observed" as const, resolver: "needs_owner" as const },
    connection_health: { ...base.connection_health, conditions: [{ expires_at: null, id: "AttentionClear:otp_required", message: "x", observed_at: null, origin: "runtime", reason: "otp_required", remediation: null, sensitivity: "owner", severity: "blocked", status: "false", type: "AttentionClear" }] as never },
    rendered_verdict: {
      ...base.rendered_verdict!,
      required_actions: [{ affects: [], audience: "owner" as const, cta: "Complete the requested action", kind: "add_info" as const, satisfied_when: { kind: "attention_resolved" as const }, surface: { kind: "provider_interaction" as const }, target: { kind: "sync" as const, run_id: "run-code" }, terminal: false, urgency: "now" as const }],
    },
  };
  const html = renderSourcesView(toSourcesView([waiting], { now: NOW }));
  assert.match(html, /<a[^>]*href="\/sync-history\/run-code"[^>]*>Enter the code<\/a>/);

  // A sign-in the running sync waits for is a step for the person, not a sync that goes on by itself.
  assert.ok(base.last_run);
  const signIn = {
    ...waiting,
    last_run: { ...base.last_run, run_id: "run-code", status: "in_progress" as const },
    connection_health: { ...waiting.connection_health, conditions: [{ expires_at: null, id: "AttentionClear:manual_action_required", message: "x", observed_at: null, origin: "runtime", reason: "manual_action_required", remediation: null, sensitivity: "owner", severity: "blocked", status: "false", type: "AttentionClear" }] as never },
  };
  const signInHtml = renderSourcesView(toSourcesView([signIn], { now: NOW }));
  assert.match(signInHtml, /<a[^>]*href="\/sync-history\/run-code"[^>]*>Finish the step<\/a>/);
  assert.match(signInHtml, /Waiting for you to finish a step/);
  assert.doesNotMatch(signInHtml, /Syncing now/);
});


test("attention comes first, unknown counts and list schedules stay out", () => {
  const { instances } = seededViews("mixed");
  const active = instances.filter(row => !row.archived && !row.revoked && !row.setupFailed);
  const needs = active.find(row => row.statusWords.needsYou);
  const quiet = active.find(row => !row.statusWords.needsYou);
  assert.ok(needs && quiet);
  const html = renderSourcesView([{ ...quiet, recordsLabel: "—" }, { ...needs, recordsLabel: "—" }]);
  assert.ok(html.indexOf("Needs you") < html.indexOf(needs.displayName));
  assert.ok(html.indexOf(needs.displayName) < html.indexOf(quiet.displayName));
  assert.doesNotMatch(html, /—|Every hour|Manual|<details/);
});

test("the first status action is filled when the first source has no action", () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const status = { ...base.statusWords, needsYou: true, tone: "attention" as const };
  const html = renderSourcesView([
    { ...base, id: "waiting", needKind: "waiting", statusWords: { ...status, action: null } },
    { ...base, id: "sign-in", needKind: "sign_in", statusWords: {
      ...status, action: { kind: "repair_sign_in", label: "Sign in again", filled: true },
    } },
    { ...base, id: "install", needKind: "install", statusWords: {
      ...status, action: { kind: "install", label: "Reinstall", filled: true },
    } },
  ]);
  const actionlessRow = html.indexOf('data-source-row="waiting"');
  assert.ok(actionlessRow >= 0 && actionlessRow < html.indexOf('data-source-row="sign-in"'));
  const actions = [...html.matchAll(/<a class="([^"]*) rr-g-need-action"[^>]*>([^<]+)<\/a>/g)];
  assert.deepEqual(actions.map(([, style, label]) => [label, style]), [
    ["Sign in again", buttonClass({ tone: "filled" })],
    ["Reinstall", buttonClass({ tone: "outlined" })],
  ]);
});

test("round-4: the source menu is the row's only navigation affordance", () => {
  const {instances} = seededViews("mixed");
  assert.doesNotMatch(renderSourcesView(instances), /rr-g-row__chevron/);
});

test("a short page with a continuation keeps its local filter", () => {
  const { instances } = seededViews("healthy");
  const html = renderSourcesView(instances.slice(0, 1), true);
  assert.match(html, /id="sources-filter"/);
  assert.match(html, /Filtering the 1 data sources on this page/);
});

test("Data sources leaves out retired setup attempts and still opens live sources", () => {
  const [example] = buildSourcesDemoSummaries("mixed");
  assert.ok(example);
  const live = {
    ...example,
    connection_id: "live-source",
    connector_instance_id: "live-source",
    revoked_at: null,
    source_visibility: "active" as const,
    status: "active",
  };
  const retired = {
    ...live,
    connection_id: "retired-attempt",
    connector_instance_id: "retired-attempt",
    source_visibility: "setup_failed" as const,
    status: "revoked",
  };
  const html = renderSourcesView(toSourcesView([retired, live], { now: NOW }));
  assert.ok(!html.includes('href="/data-sources/retired-attempt"'), "retired setup attempt has a source detail link");
  assert.ok(html.includes(`href="/data-sources/${live.connection_id}"`));
});

test("an unknown scheduled failure shows its quiet Try again action", () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const instance = { ...base, lastRunFailed: true, statusWords: { row: 16 as const, words: "Something stopped Steam from syncing.", tone: "plain" as const, needsYou: false, action: { kind: "sync_now" as const, label: "Try again", filled: false } } };
  const html = renderSourcesView([instance]);
  assert.match(html, /Try again/);
  assert.doesNotMatch(html, /Needs you · 1/);
});

function tryAgainButton(html: string): string {
  const match = html.match(/<button[^>]*>Try again<\/button>/);
  assert.ok(match, "no Try again button rendered");
  return match[0];
}

test("the quiet first-failure retry is outlined and the required third-failure retry is filled; both are clickable in the product", () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const quiet = { ...base, lastRunFailed: true, statusWords: { row: 16 as const, words: "Something stopped Steam from syncing. DataConnect will try again at the next check.", tone: "plain" as const, needsYou: false, action: { kind: "sync_now" as const, label: "Try again", filled: false } } };
  const required = { ...base, lastRunFailed: true, statusWords: { row: 16 as const, words: "Steam has not synced since 1:00\u00a0PM. The last 3 checks did not finish.", tone: "plain" as const, needsYou: true, action: { kind: "sync_now" as const, label: "Try again", filled: true } } };
  const quietButton = tryAgainButton(renderSourcesView([quiet], false, true));
  assert.match(quietButton, /data-tone="outlined"/);
  assert.doesNotMatch(quietButton, /disabled/);
  const requiredButton = tryAgainButton(renderSourcesView([required], false, true));
  assert.match(requiredButton, /data-tone="filled"/);
  assert.doesNotMatch(requiredButton, /disabled/);
});

test("syncing a removed source again is a secondary action, not the list's primary", async () => {
  const source = await readFile(new URL("./sync-again.tsx", import.meta.url), "utf8");
  assert.match(source, /<PendingButton tone="outlined"[^>]*>Sync again<\/PendingButton>/);
});

// The row's "Update" does not run the update: the update lives on the source's own page, so the row opens it.
test("a row whose stop needs an update links to the source's page instead of acting in place", () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const instance = { ...base, statusWords: { row: 16 as const, words: "Steam changed its site, and this data source can't read it yet.", tone: "attention" as const, needsYou: true, action: { kind: "update_connector" as const, label: "Update", filled: true } } };
  const html = renderSourcesView([instance], false, true);
  const link = [...html.matchAll(/<a\b[^>]*>Update<\/a>/g)].map((match) => match[0]);
  assert.equal(link.length, 1, "one Update link");
  assert.ok(link[0]!.includes(`href="${instance.detailHref}"`), "the link opens the source's own page");
  assert.doesNotMatch(html, /<button[^>]*>Update<\/button>/);
  assert.match(html, /Needs you/);
});

// The words decide whether a manual start exists: the list adds no "Sync now" row button or menu item against them.
function stoppedInstance(connector_error: unknown, { armed, updateReady, manual_start }: { armed: boolean; updateReady?: boolean; manual_start?: RefConnectorSummary["manual_start"] }) {
  const summary = buildSourcesDemoSummaries("healthy").find((candidate) => candidate.source_kind === "account" || candidate.source_kind === undefined) ?? buildSourcesDemoSummaries("healthy")[0]!;
  const schedule = armed
    ? { ...(summary.schedule ?? {}), object: "schedule", interval_seconds: 3600, enabled: true, effective_mode: "automatic", human_attention_needed: false, ineligibility_reason: null, scheduler_backoff: null, next_due_at: new Date(NOW.getTime() + 30 * 60_000).toISOString() }
    : null;
  const stopped = { ...summary, schedule, manual_start, last_run: { ...summary.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", trigger_kind: "scheduled", connector_error } } as never;
  // The owner reads the list: they may update.
  const [instance] = toSourcesView([stopped], { now: NOW, updateReadyFor: updateReady === undefined ? undefined : () => updateReady, viewerCanUpdateConnectors: true });
  assert.ok(instance);
  return instance;
}

function manualStarts(instance: ReturnType<typeof stoppedInstance>) {
  const html = renderSourcesView([instance], false, true);
  const controls = [...html.matchAll(/<(?:button|a)\b[^>]*>(Sync now|Sync again|Try again|Retry sync)<\/(?:button|a)>/g)].map((match) => match[1]);
  const menu = sourceRowMenuItems(instance).filter((item) => item.kind === "sync").map((item) => item.label);
  return { html, controls, menu };
}

test("a stop with no hint still lets the list start a sync, so the checks below can fail", () => {
  const starts = manualStarts(stoppedInstance({ code: "some_new_source_code", retryable: false }, { armed: false }));
  assert.ok(starts.controls.length + starts.menu.length > 0, "the baseline stop offers a manual start");
});

const TRY_AGAIN_MENU = [{ kind: "sync", label: "Try again" }];
const TRY_AGAIN_LABELS = ["Try again"];

test("stops do not add a row button outside manual sync; all starts still follow the server", () => {
  const runtime = { code: "some_new_source_code", retryable: false, recovery_hint: { action: "retry_by_runtime" } };
  const terminal = { code: "some_new_source_code", retryable: false, recovery_hint: { action: "not_retriable" } };
  for (const armed of [true, false]) for (const manual_start of [undefined, { admitted: true as const }]) {
    const label = `${armed ? "armed" : "no schedule"}, ${manual_start ? "admitted" : "unknown"}`;
    const retry = manualStarts(stoppedInstance(runtime, { armed, manual_start }));
    assert.match(retry.html, /asked DataConnect to try again later\./, label);
    assert.equal(/try again on its own/.test(retry.html), armed, label);
    const expectedRow = armed ? [] : TRY_AGAIN_LABELS;
    assert.deepEqual(retry.controls, expectedRow, `runtime retry follows the group rule, ${label}`);
    assert.deepEqual(retry.menu, TRY_AGAIN_LABELS, `the menu keeps Try again where nothing refuses it, ${label}`);
    const never = manualStarts(stoppedInstance(terminal, { armed, manual_start }));
    assert.match(never.html, /said this sync can’t succeed by trying again\./, label);
    assert.doesNotMatch(never.html, /try again on its own|next check/, label);
    assert.deepEqual([never.controls, never.menu], [expectedRow, TRY_AGAIN_LABELS], `not_retriable, ${label}`);
  }
  // The server refused: nothing offers a start, whatever the stop suggests.
  for (const armed of [true, false]) for (const error of [runtime, terminal]) {
    const refused = manualStarts(stoppedInstance(error, { armed, manual_start: { admitted: false, reason: "provider_pressure_cooldown", until: null } }));
    assert.deepEqual([refused.controls, refused.menu], [[], []], `refused, ${armed ? "armed" : "no schedule"}`);
  }
});

test("a stop that needs an update shows one Update that opens the source, and no second sync button in the row", () => {
  for (const hint of ["update_selector", "retry_on_connector_upgrade"]) for (const armed of [true, false]) {
    const instance = stoppedInstance({ code: "some_new_source_code", retryable: false, recovery_hint: { action: hint } }, { armed, updateReady: true });
    const starts = manualStarts(instance);
    assert.equal(instance.statusWords.action?.kind, "update_connector", hint);
    assert.equal([...starts.html.matchAll(/<a\b[^>]*>Update<\/a>/g)].length, 1, `${hint}: one Update`);
    // The Update link is the stop's preferred step. The menu's Try again is the server's to give: nothing refuses it here.
    assert.deepEqual([starts.controls, starts.menu], [[], TRY_AGAIN_LABELS], `${hint}, schedule ${armed ? "armed" : "off"}: Update in the row, Try again only in the menu`);
    const refused = manualStarts(stoppedInstance({ code: "some_new_source_code", retryable: false, recovery_hint: { action: hint } }, { armed, updateReady: true, manual_start: { admitted: false, reason: "connector_not_installed", until: null } }));
    assert.deepEqual(refused.menu, [], `${hint}: the server refused, so the menu has no Try again`);
  }
});

test("the list keeps Try again through a failure back-off and under a paused schedule, and drops it only on the server's refusal", () => {
  const base = buildSourcesDemoSummaries("healthy")[0]!;
  const next = new Date(NOW.getTime() + 20 * 60_000).toISOString();
  const backoff = { ...(base.schedule ?? {}), object: "schedule", enabled: true, effective_mode: "automatic", human_attention_needed: false, ineligibility_reason: null, next_due_at: next,
    scheduler_backoff: { backoff_applied: true, recommended_health_state: "cooling_off", next_run_at: next, consecutive_failures: 2, reason_class: "upstream_unavailable" } };
  const failedRun = (connector_error: unknown) => ({ ...base.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", trigger_kind: "scheduled", connector_error });
  const outage = { code: "upstream_unavailable", message: "x", retryable: true };
  const cooling = toSourcesView([{ ...base, schedule: backoff, last_run: failedRun(outage) } as never], { now: NOW })[0]!;
  assert.match(cooling.statusWords.words, /on its own/);
  assert.equal(cooling.manualStartWithheld, false);
  assert.deepEqual(sourceRowMenuItems(cooling).filter((item) => item.kind === "sync"), TRY_AGAIN_MENU);
  // The same back-off with the server's refusal: no control anywhere. A cooling-off health with no refusal refuses nothing.
  const health = { ...base.connection_health, state: "cooling_off", reason_code: "source_pressure", next_attempt_at: next };
  const unrefused = toSourcesView([{ ...base, connection_health: health, schedule: backoff, last_run: failedRun(outage) } as never], { now: NOW })[0]!;
  assert.equal(unrefused.manualStartWithheld, false);
  const refused = toSourcesView([{ ...base, manual_start: { admitted: false, reason: "provider_pressure_cooldown", until: next }, schedule: backoff, last_run: failedRun(outage) } as never], { now: NOW })[0]!;
  assert.equal(refused.manualStartWithheld, true);
  assert.deepEqual(manualStarts(refused).controls, []);
  assert.deepEqual(sourceRowMenuItems(refused).filter((item) => item.kind === "sync"), []);
  // No answer from the server (null: left for later, or the read failed) is not an admission: no Try again in the row or the menu.
  const unknown = toSourcesView([{ ...base, manual_start: null, schedule: backoff, last_run: failedRun(outage) } as never], { now: NOW })[0]!;
  assert.equal(unknown.manualStartWithheld, true);
  assert.deepEqual(manualStarts(unknown).controls, []);
  assert.deepEqual(sourceRowMenuItems(unknown).filter((item) => item.kind === "sync"), []);
  // A schedule that is off after a not_retriable stop is not a pause (not row 10): the server decides the run-now.
  const paused = { ...base, schedule: { ...backoff, enabled: false, effective_mode: "paused", scheduler_backoff: null }, owner_state: { ...base.owner_state!, resolver: "owner_paused" }, last_run: failedRun({ code: "some_new_source_code", retryable: false, recovery_hint: { action: "not_retriable" } }) };
  const pausedView = toSourcesView([paused as never], { now: NOW })[0]!;
  assert.equal(pausedView.statusWords.row, 16);
  assert.equal(pausedView.manualStartWithheld, false);
  assert.deepEqual(manualStarts(pausedView).controls, ["Try again"]);
  const pausedRefused = toSourcesView([{ ...paused, manual_start: { admitted: false, reason: "run_already_active", until: null } } as never], { now: NOW })[0]!;
  assert.equal(pausedRefused.manualStartWithheld, true);
  assert.deepEqual([manualStarts(pausedRefused).controls, manualStarts(pausedRefused).menu], [[], []]);
  // The same paused schedule after an ordinary stop keeps the menu's Try again.
  const ordinary = toSourcesView([{ ...paused, last_run: failedRun({ code: "some_new_source_code", retryable: false }) } as never], { now: NOW })[0]!;
  assert.equal(ordinary.manualStartWithheld, false);
});

test("the list leaves record counts to each data source’s page", () => {
  const row = upToDateRow("Synced 3 minutes ago");
  const html = renderSourcesView([{ ...row, recordsLabel: "7,431", totalRecords: 7431 }]);
  assert.doesNotMatch(renderedCopy(html), /7,431 records/);
});

// Sweep row 23: the list never repeats what DataConnect has not checked under every data source row.
test("a data source row shows its status and never the unchecked-definition line", () => {
  const { instances } = seededViews("mixed");
  const [instance] = instances;
  assert.ok(instance);
  // A row carrying a definition origin of its own, as the list once read it, draws nothing about it.
  const markup = renderToStaticMarkup(createElement(SourceRowStatus, { instance: { ...instance, definitionOrigin: "added_on_server" } as typeof instance }));
  assert.doesNotMatch(renderedCopy(markup), /checked|added this data source|Added on this server/i);
});


// Sweep 12-14 row 31: a row in the "Syncing now" group does not repeat the
// group's name as its status line; it shows how long the sync has run.
test("a syncing row shows how long, not the group name again", () => {
  const { instances } = seededViews("healthy");
  const [base] = instances;
  assert.ok(base);
  const running = {
    ...base,
    isRunning: true,
    runningStartedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
    statusWords: { row: 11 as const, words: "Syncing now", tone: "plain" as const, needsYou: false, action: null },
  };
  const copy = renderedCopy(renderSourcesView([running])).replace(/\s+/g, " ");
  assert.equal((copy.match(/Syncing now/g) ?? []).length, 1, "the group heading only");
  assert.match(copy, /Started 3 minutes ago/);
  const unknown = renderedCopy(renderSourcesView([{ ...running, runningStartedAt: null }])).replace(/\s+/g, " ");
  assert.equal((unknown.match(/Syncing now/g) ?? []).length, 1, "no start known: nothing beyond the heading");
});

// Phone walk at 390x844: an up-to-date Jellyfin row drew "Last synced 3 minutes ago"
// over "synced 3 minutes ago" under "Up to date". The row shows when it last synced
// once, from the trailing relative time; the status keeps only its own words.
function upToDateRow(words: string) {
  const { instances } = seededViews("healthy");
  const source = instances.find((row) => !row.archived && !row.revoked && !row.setupUnfinished);
  assert.ok(source);
  return {
    ...source,
    listSync: { at: new Date(Date.now() - 3 * 60_000).toISOString(), scheduled: true, overdue: false, olderNeed: false },
    statusWords: { ...source.statusWords, row: 19 as const, words, needsYou: false, action: null },
  };
}

test("healthy rows show only the age while a row with a problem keeps its status", () => {
  const problem = {
    ...upToDateRow("Steam was not available · last synced 3 minutes ago"),
    id: "failed-source",
  };
  const withoutAge = {
    ...upToDateRow("Steam was not available"),
    id: "failed-first-sync",
    listSync: { at: null, scheduled: true, overdue: false, olderNeed: false },
  };
  for (const words of ["Up to date \u00b7 synced 3 minutes ago", "Last synced 3 minutes ago.", "Synced 3 minutes ago", "Imported 3 minutes ago", "Synced 5. Sept."]) {
    const html = renderSourcesView([upToDateRow(words), problem, withoutAge]);
    const { document } = new JSDOM(html).window;
    const [healthyRow] = document.querySelectorAll("li[data-source-row]:not([data-source-row^=failed])");
    assert.ok(healthyRow);
    assert.equal(healthyRow.querySelector(".rr-s-row__status"), null, words);
    assert.equal(healthyRow.querySelector(".rr-g-row__details time")?.textContent, "Last synced 3 minutes ago");
    assert.equal(healthyRow.querySelectorAll("time").length, 1);
    assert.equal(document.querySelector(".rr-s-last-sync-heading:has(+ .rr-s-list)")?.textContent, "Last synced");
    for (const id of [problem.id, withoutAge.id]) {
      const row = document.querySelector(`[data-source-row="${id}"]`);
      assert.equal(row?.querySelector(".rr-s-row__status")?.textContent, "Steam was not available");
      assert.equal(row?.querySelectorAll("time").length, id === problem.id ? 1 : 0);
    }
  }
});

test("wide, the Last synced heading replaces the label on every row for sight only; on a phone the row keeps it", async () => {
  const css = await readFile(new URL("./sources-view.css", import.meta.url), "utf8");
  assert.match(css, /\.rr-s-last-sync-heading \{\s*display: none;/);
  // The heading is aria-hidden, so the row label stays readable to a screen reader: clipped, never display: none.
  const wide = css.match(/@media \(width > 600px\) \{[\s\S]*?\.rr-s-last-sync-heading \{[\s\S]*?display: block;[\s\S]*?\.rr-s-row__last-sync-label \{([^}]*)\}/)?.[1] ?? "";
  assert.match(wide, /clip-path:\s*inset\(50%\)/);
  assert.doesNotMatch(wide, /display:\s*none/);
});

test("on a phone the age sits on its own line under the status, on every row", async () => {
  const css = await readFile(new URL("./sources-view.css", import.meta.url), "utf8");
  const phone = css.match(/@media \(max-width: 600px\) \{[\s\S]*?\.rr-s-count-row\[data-time-flow\] \.rr-g-row__details \{([^}]*)\}/)?.[1] ?? "";
  assert.match(phone, /flex-direction:\s*column/);
  assert.doesNotMatch(phone, /flex-wrap/);
});

test("at 390px a source name moves a long address to the next line whole", async () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const address = "weekly-shopping@example.com";
  const displayName = `Household grocery deliveries · ${address}`;
  const html = renderSourcesView([{ ...base, displayName, rowTitle: displayName }]);
  const extraCss = await readFile(new URL("./sources-view.css", import.meta.url), "utf8");
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, html, { extraCss, width: 390, viewportWidth: 390 });
    try {
      const lineCount = await page.evaluate(`(() => {
        const name = document.querySelector(".rr-s-count-row .rr-g-row__name");
        const address = "${address}";
        const walker = document.createTreeWalker(name, NodeFilter.SHOW_TEXT);
        const lines = new Set();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const offset = node.textContent.indexOf(address);
          if (offset < 0) continue;
          const range = document.createRange();
          range.setStart(node, offset);
          range.setEnd(node, offset + address.length);
          for (const rect of range.getClientRects()) lines.add(rect.top);
        }
        return lines.size;
      })()`);
      assert.equal(lineCount, 1, "the full address is drawn on one line");
    } finally {
      await page.close();
    }
  } finally {
    await closeBrowser(browser);
  }
});

test("at 390px the status and last-synced boxes do not intersect", async () => {
  const html = renderSourcesView([upToDateRow("Steam was not available \u00b7 last synced 3 minutes ago")]);
  const extraCss = await readFile(new URL("./sources-view.css", import.meta.url), "utf8");
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, html, { extraCss, width: 390, viewportWidth: 390 });
    try {
      // A string, not a function: the test loader adds helpers the page does not have.
      const boxes = (await page.evaluate(`(() => {
        const box = (selector) => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const rect = element.getBoundingClientRect();
          return { bottom: rect.bottom, left: rect.left, right: rect.right, top: rect.top };
        };
        return { lastSync: box(".rr-s-row__last-sync"), status: box(".rr-s-row__status") };
      })()`)) as Record<"lastSync" | "status", { bottom: number; left: number; right: number; top: number } | null>;
      assert.ok(boxes.status && boxes.lastSync, "status and last synced both drawn");
      const intersects = boxes.status.left < boxes.lastSync.right && boxes.lastSync.left < boxes.status.right &&
        boxes.status.top < boxes.lastSync.bottom && boxes.lastSync.top < boxes.status.bottom;
      assert.equal(intersects, false, JSON.stringify(boxes));
      assert.ok(boxes.lastSync.left >= 0 && boxes.lastSync.right <= 390, JSON.stringify(boxes));
    } finally {
      await page.close();
    }
  } finally {
    await closeBrowser(browser);
  }
});

test("sources that need installing again are in Needs you, with no Waiting more than a week box", () => {
  const [base] = seededViews("healthy").instances;
  assert.ok(base);
  const need = (id: string, olderNeed: boolean) => ({
    ...base,
    id,
    displayName: id,
    needKind: "install" as const,
    listSync: { at: new Date(NOW.getTime() - 30 * 86_400_000).toISOString(), scheduled: false, overdue: false, olderNeed },
    statusWords: { row: 4 as const, words: "Needs installing again", tone: "attention" as const, needsYou: true, action: { kind: "install" as const, label: "Reinstall", filled: true } },
  });
  const html = renderSourcesView([need("recent-install", false), need("old-install", true)]);
  assert.match(html, /Needs you · 2/);
  assert.doesNotMatch(html, /Waiting more than a week/);
  assert.match(html, /2 data sources need installing again\./);
});

const RESUME_SCHEDULE_VERDICT = { channel: "calm", forward_statement: "", annotations: [], streams: [], pill: { label: "Healthy", tone: "green" }, required_actions: [{ affects: [], audience: "owner", cta: "Resume schedule", kind: "reattach_schedule", satisfied_when: { kind: "schedule_attached_and_enabled" }, surface: { kind: "schedule" }, terminal: false, urgency: "soon" }] };

test("a switched-off schedule the server asks to resume still offers Sync now on the list", () => {
  const base = buildSourcesDemoSummaries("healthy").find((candidate) => candidate.source_kind === "account" || candidate.source_kind === undefined)!;
  const schedule = { ...(base.schedule ?? {}), object: "schedule", interval_seconds: 3600, enabled: false, effective_mode: "paused", human_attention_needed: false, ineligibility_reason: null, scheduler_backoff: null, next_due_at: null };
  const summary = { ...base, schedule, manual_start: { admitted: true }, owner_state: { ...base.owner_state, owner_of_state: "owner", resolver: "owner_paused" }, rendered_verdict: RESUME_SCHEDULE_VERDICT } as never;
  const [instance] = toSourcesView([summary], { now: NOW });
  assert.ok(instance);
  const html = renderSourcesView([instance], false, true);
  assert.doesNotMatch(html, /Resume schedule/);
  assert.ok(/<button\b[^>]*>Sync now<\/button>/.test(html) || sourceRowMenuItems(instance).some((item) => item.kind === "sync"), "Sync now is on the row or in its menu");
});

test("Sync again promises only what each kind of source does", async () => {
  const { ReactivateCeremony } = await import("./sync-again.tsx");
  const says = (sourceKind: "account" | "manual" | "local_device") => new JSDOM(renderToStaticMarkup(createElement(PersonDateProvider, {
    settings: { language: "en-US", zone: 0 },
    children: createElement(ReactivateCeremony, { action: noopFormAction, connectionId: "c", onCancel() {}, sourceKind, totalRecords: 2 }),
  }))).window.document.querySelector("p")?.textContent ?? "";
  assert.match(says("account"), /^You may need to sign in again\. After that, this data source syncs as it did before\. Your .*kept\.$/);
  assert.match(says("manual"), /^You can add a new file on its page\. Your .*kept\.$/);
  assert.match(says("local_device"), /^It starts again when that computer next sends records\. Your .*kept\.$/);
});
