// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { mock, test } from "node:test";
import type { RefConnectorSummary } from "../lib/ref-client.ts";
import { formatIntervalWords } from "./schedule-cadence-words.ts";

const deleteCalls: unknown[][] = [];
const syncingCalls: unknown[][] = [];
let upsertResult: { ok: true } | { message: string; ok: false } = { ok: true };
let syncingResult: { ok: true } | { message: string; ok: false } = { ok: true };
mock.module(new URL("./actions.ts", import.meta.url).href, {
  namedExports: {
    deleteScheduleAction: async (...args: unknown[]) => {
      deleteCalls.push(args);
      return { ok: true };
    },
    pauseScheduleAction: async () => ({ ok: true }),
    pauseSyncingAction: async (id: string) => { syncingCalls.push(["pause", id]); return syncingResult; },
    resumeSyncingAction: async (id: string) => { syncingCalls.push(["resume", id]); return syncingResult; },
    upsertScheduleAction: async () => upsertResult,
  },
});
mock.module("next/navigation", {
  namedExports: {
    usePathname: () => "/schedules",
    useRouter: () => ({ refresh() {} }),
    useSearchParams: () => new URLSearchParams(),
  },
});

(globalThis as typeof globalThis & { React?: typeof React }).React = React;

const ROW_FILE = new URL("schedule-row.tsx", import.meta.url);

const CONNECTION_TARGET = /summary\.connection_id \?\? summary\.connector_instance_id \?\? null/;
const UPSERT_RECEIVES_CONNECTION =
  /upsertScheduleAction\(summary\.connector_id,[\s\S]*connectionId: summary\.connection_id \?\? summary\.connector_instance_id \?\? null/;
const PAUSE_RECEIVES_CONNECTION = /action\(summary\.connection_id \?\? summary\.connector_instance_id \?\? summary\.connector_id\)/;
const PAUSE_AND_RESUME_ARE_THE_SOURCE_PAGES = /changeSyncing\(paused \? resumeSyncingAction : pauseSyncingAction, /;
const DELETE_RECEIVES_CONNECTION =
  /deleteScheduleAction\([\s\S]*?summary\.connector_id,[\s\S]*?summary\.connection_id \?\? summary\.connector_instance_id \?\? null[\s\S]*?\)/;
const ONLY_WHEN_YOU_ASK_RE = /Only when you ask/;
const FINAL_SCHEDULE_ROW_BORDER_RE = /className="border-border\/70 border-b py-3 last:border-b-0"/;

test("schedule-row mutates the concrete connection when one is present", async () => {
  const src = await readFile(ROW_FILE, "utf8");
  assert.match(src, CONNECTION_TARGET);
  assert.match(src, UPSERT_RECEIVES_CONNECTION);
  assert.match(src, PAUSE_RECEIVES_CONNECTION);
  assert.match(src, PAUSE_AND_RESUME_ARE_THE_SOURCE_PAGES);
  assert.match(src, DELETE_RECEIVES_CONNECTION);
});

test("schedule cadence is shown in plain words", () => {
  // DIRECTION.md, Values: times use words, not compact unit labels.
  assert.equal(formatIntervalWords(21_600), "Every 6 hours");
  assert.equal(formatIntervalWords(86_400), "Every day");
  assert.equal(formatIntervalWords(1_800), "Every 30 minutes");
});

test("schedule editor warnings use plain data source and sync wording", async () => {
  const src = await readFile(ROW_FILE, "utf8");
  const warningStart = src.indexOf("function frictionWarning");
  const warning = src.slice(warningStart, src.indexOf("function ScheduleEditor", warningStart));
  // PAGE-RULES.md #4: keep system words out of visible copy.
  assert.match(warning, /This data source/);
  assert.doesNotMatch(warning, /\b(?:connector|runs?)\b/i);
});

test("schedule deletion asks before calling the existing delete action", async () => {
  const src = await readFile(ROW_FILE, "utf8");
  // DIRECTION.md, What must stay true #5: destructive actions have a confirmation step.
  assert.match(src, /onClick=\{\(\) => setConfirmingDelete\(true\)\}[^>]*>Delete<\/Button>/);
  assert.match(src, /role="alertdialog"/);
  assert.match(src, /Delete the schedule for \{displayName\}\? Automatic syncs will stop; your records will stay\./);
  assert.match(src, /onClick=\{handleDelete\}[^>]*>Delete schedule<\/Button>/);
});

test("Cancel on the delete confirmation sends nothing; only Delete schedule calls the delete action", async () => {
  // RAISE-RULES 5: a destructive action asks first, and backing out changes nothing.
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/schedules", pretendToBeVisual: true });
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  const names = ["document", "window", "self", "IS_REACT_ACT_ENVIRONMENT", "Node", "Element", "HTMLElement",
    "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "ShadowRoot",
    "DocumentFragment", "HTMLInputElement", "HTMLButtonElement", "SVGElement", "CSS", "MutationObserver",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"];
  for (const name of names) {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    const value = name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "self" ? dom.window : Reflect.get(dom.window, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true,
      value: typeof value === "function" && /^[a-z]/u.test(name) ? value.bind(dom.window) : value });
  }
  // Base UI's DOM-dependent modules must initialize in the client harness,
  // just as in filter-pill.test.tsx, rather than in the Node/SSR environment.
  const { ScheduleRow } = await import("./schedule-row.tsx");
  const pointer = (type: string, buttons: number) => {
    const init = { bubbles: true, cancelable: true, button: 0, buttons, detail: 1 };
    if (typeof dom.window.PointerEvent === "function") {
      return new dom.window.PointerEvent(type, { ...init, pointerType: "mouse", width: 1, height: 1 });
    }
    const event = new dom.window.MouseEvent(type, init);
    Object.defineProperty(event, "pointerType", { value: "mouse" });
    return event;
  };
  const frame = () => new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  const button = (label: string) => {
    const found = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
    assert.ok(found, `button "${label}" must be present`);
    return found;
  };
  deleteCalls.length = 0;
  try {
    await act(async () => root.render(createElement(ScheduleRow, { runsHref: "/sync-history", summary: makeSummary({ schedule: makeSchedule() }) })));
    await act(async () => button("Delete").click());
    assert.match(container.textContent ?? "", /Delete the schedule for Example source\?/);
    await act(async () => button("Cancel").click());
    assert.equal(deleteCalls.length, 0, "Cancel must not call the delete action");
    assert.doesNotMatch(container.textContent ?? "", /Delete the schedule for/);

    await act(async () => button("Delete").click());
    await act(async () => button("Delete schedule").click());
    assert.deepEqual(deleteCalls, [["sample", "source-test-id"]]);
    assert.match(container.textContent ?? "", /Only when you choose Sync now/);
    assert.equal(container.querySelector('[role="alertdialog"]'), null);

    // Keep the old server summary to exercise the action acknowledgement, not a test refetch.
    await act(async () => root.render(createElement(ScheduleRow, {
      key: "plain", presentation: "plain", runsHref: "/sync-history", summary: makeSummary({ schedule: makeSchedule() }),
    })));
    const cadence = container.querySelector<HTMLButtonElement>('button[aria-label="How often Example source syncs"]');
    assert.ok(cadence, "the frequency menu is visible without clicking Change");
    assert.equal(cadence.getAttribute("aria-expanded"), "false");
    assert.equal(deleteCalls.length, 1, "opening the row never changes the schedule");
    await act(async () => { cadence.focus(); });
    await act(async () => {
      cadence.dispatchEvent(pointer("pointerdown", 1));
      cadence.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, detail: 1 }));
      // SelectRoot uses useClick("mousedown"), which opens on the next frame.
      await frame();
    });
    assert.equal(cadence.getAttribute("aria-expanded"), "true", "the actual Select opened");
    const manual = [...dom.window.document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent?.replace("✓", "").trim() === "Only when you choose Sync now");
    assert.ok(manual, "the portalled menu offers a manual cadence");
    assert.equal(deleteCalls.length, 1, "opening the cadence menu does not change the schedule");
    await act(async () => {
      // SelectItem deliberately ignores a mouse click that did not start on it.
      cadence.dispatchEvent(pointer("pointerup", 0));
      manual.dispatchEvent(pointer("pointerdown", 1));
      manual.dispatchEvent(pointer("pointerup", 0));
      manual.dispatchEvent(pointer("click", 0));
    });
    assert.equal(cadence.textContent?.trim(), "Only when you choose Sync now",
      "the acknowledged stop remains selected with the old server summary");
    assert.deepEqual(deleteCalls, [["sample", "source-test-id"], ["sample", "source-test-id"]]);
    assert.match(container.textContent ?? "", /Only when you choose Sync now/);
    assert.equal(container.querySelector('[role="alertdialog"]'), null);
    assert.equal(container.querySelector('button[aria-label="Pause syncing Example source"]'), null);

    // A source that never finished its set-up is listed here, and the server refuses a schedule for it.
    upsertResult = { message: "connector_instance_inactive", ok: false };
    await act(async () => root.render(createElement(ScheduleRow, {
      key: "draft", presentation: "plain", runsHref: "/sync-history", summary: makeSummary({ status: "draft" as never }),
    })));
    const draftCadence = container.querySelector<HTMLButtonElement>('button[aria-label="How often Example source syncs"]');
    assert.ok(draftCadence);
    await act(async () => { draftCadence.focus(); });
    await act(async () => {
      draftCadence.dispatchEvent(pointer("pointerdown", 1));
      draftCadence.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, detail: 1 }));
      await frame();
    });
    const daily = [...dom.window.document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent?.replace("✓", "").trim() === "About every day");
    assert.ok(daily, "the menu offers a frequency");
    await act(async () => {
      draftCadence.dispatchEvent(pointer("pointerup", 0));
      daily.dispatchEvent(pointer("pointerdown", 1));
      daily.dispatchEvent(pointer("pointerup", 0));
      daily.dispatchEvent(pointer("click", 0));
    });
    const refusal = container.querySelector('[role="status"]')?.textContent ?? "";
    assert.match(refusal, /Example source is not set up yet\. Finish setting it up, then choose how often it syncs\./);
    assert.doesNotMatch(refusal, /Try again|Copy details/);
  } finally {
    upsertResult = { ok: true };
    await act(async () => root.unmount());
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    dom.window.close();
  }
});

test("schedule rows use the shared source status and identify the same data source", async () => {
  const src = await readFile(ROW_FILE, "utf8");
  // DIRECTION.md, One status, from one place: never write a page-local classifier.
  // Keep the shared classifier and the person's language/zone for any date its words name.
  assert.match(src, /sourceAnswer\(confirmedOff \? \{ \.\.\.summary, schedule: null \} : summary, \{ \.\.\.dates, now: new Date\(\) \}\)/);
  assert.match(src, /data-source-id=\{summary\.connection_id\} data-status-row=\{sourceStatus\.row\}/);
  assert.match(src, /<SourceStatusText status=\{sourceStatus\} \/>/);
});

test("schedule editor and action errors remain visible when row details are closed", async () => {
  const src = await readFile(ROW_FILE, "utf8");
  // PAGE-RULES.md #1: moving technical facts into Details must keep controls usable.
  const editorIndex = src.indexOf("{!policyPaused && editState === \"editing\" && (");
  const detailsIndex = src.indexOf("<details className=\"rr-g-text-small text-muted-foreground\">");
  assert.ok(editorIndex >= 0 && editorIndex < detailsIndex);
  assert.match(src, /Next sync <IcTimestamp mode="relative" value=\{schedule\.next_due_at\} \/>/);

  const { container, root, close } = openDom();
  const { ScheduleRow } = await import("./schedule-row.tsx");
  syncingResult = { message: "server unavailable", ok: false };
  try {
    await act(async () => root.render(createElement(ScheduleRow, {
      runsHref: "/sync-history", summary: makeSummary({ source_kind: "account" as never, schedule: makeSchedule() }),
    })));
    assert.equal(container.querySelector("details")?.open, false);
    const pause = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Pause");
    assert.ok(pause);
    await act(async () => pause.click());
    const error = container.querySelector('[role="status"]');
    assert.equal(error?.textContent, "server unavailable");
    assert.equal(error?.closest("details"), null);
  } finally {
    syncingResult = { ok: true };
    await close();
  }
});

/** A browser for one drawn row; `close` unmounts it and puts the globals back. */
function openDom() {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/schedules", pretendToBeVisual: true });
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const name of ["document", "window", "self", "IS_REACT_ACT_ENVIRONMENT", "Node", "Element", "HTMLElement",
    "Event", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    const value = name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "self" ? dom.window : Reflect.get(dom.window, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true,
      value: typeof value === "function" && /^[a-z]/u.test(name) ? value.bind(dom.window) : value });
  }
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  const close = async () => {
    await act(async () => root.unmount());
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
  return { container, root, close };
}

test("schedule row empty and populated states use plain visible words", async () => {
  const { ScheduleRow } = await import("./schedule-row.tsx");
  const emptyMarkup = renderToStaticMarkup(createElement(ScheduleRow, { runsHref: "/sync-history", summary: makeSummary() }));
  const emptyDocument = new JSDOM(emptyMarkup).window.document;
  for (const details of emptyDocument.querySelectorAll("details")) details.remove();
  const emptyText = emptyDocument.body.textContent ?? "";
  assert.match(emptyText, /Example source/);
  assert.match(emptyText, /Manual/);
  // history-repair brief P3: Manual already means "Only when you ask" on this row.
  assert.doesNotMatch(emptyText, ONLY_WHEN_YOU_ASK_RE);
  assert.doesNotMatch(emptyText, BANNED_VISIBLE_WORDS);

  const scheduled = makeSummary({ schedule: makeSchedule() });
  const rowMarkup = renderToStaticMarkup(createElement(ScheduleRow, { runsHref: "/sync-history", summary: scheduled }));
  const rowDocument = new JSDOM(rowMarkup).window.document;
  for (const details of rowDocument.querySelectorAll("details")) details.remove();
  const rowText = rowDocument.body.textContent ?? "";
  assert.match(rowText, /Every 6 hours/);
  assert.match(rowText, /Next sync/);
  assert.match(rowText, /Pause/);
  assert.match(rowText, /Edit/);
  assert.doesNotMatch(rowText, BANNED_VISIBLE_WORDS);
});

test("schedule rows use the manifest name when the saved connection name is its key", async () => {
  const { ScheduleRow } = await import("./schedule-row.tsx");
  const markup = renderToStaticMarkup(
    createElement(ScheduleRow, {
      runsHref: "/sync-history",
      summary: makeSummary({ connector_display_name: "Sample", display_name: "SAMPLE" }),
    })
  );
  const text = new JSDOM(markup).window.document.body.textContent ?? "";

  assert.match(text, /Sample/);
  assert.doesNotMatch(text, /SAMPLE/);
});

test("the final Schedules row leaves one hairline before page Details", async () => {
  const src = await readFile(ROW_FILE, "utf8");
  // history-repair brief P3: the final row border must not double with the page Details border.
  assert.match(src, FINAL_SCHEDULE_ROW_BORDER_RE);
});

const BANNED_VISIBLE_WORDS = /\b(verdict|coverage|fleet|projection|grant|bearer|manifest|runs?|stream|connector|instance|reference server)\b/i;

function makeSummary(overrides: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  return {
    connection_health: {
      axes: { attention: "none", coverage: "complete", freshness: "fresh", outbox: "idle" },
      badges: { stale: false, syncing: false },
      last_success_at: null,
      lateness: { state: "on_time" },
      next_action: null,
      next_attempt_at: null,
      reason_code: null,
      state: "healthy",
      unknown_reasons: [],
    },
    connection_id: "source-test-id",
    connector_id: "sample",
    display_name: "Example source",
    freshness: {},
    last_run: null,
    last_successful_run: null,
    manifest_version: null,
    next_action: null,
    rendered_verdict: null,
    schedule: null,
    source_kind: "manual",
    status: "active",
    streams: [],
    total_records: 0,
    ...overrides,
  } as RefConnectorSummary;
}

function makeSchedule(): NonNullable<RefConnectorSummary["schedule"]> {
  return {
    active_run_id: null,
    automation_mode: "unattended",
    automation_summary: "Automatic",
    connector_id: "sample",
    created_at: "2026-11-24T10:00:00.000Z",
    effective_mode: "automatic",
    enabled: true,
    human_attention_needed: false,
    ineligibility_reason: null,
    interval_seconds: 21_600,
    jitter_seconds: 0,
    last_error_code: null,
    last_finished_at: null,
    last_started_at: null,
    last_successful_at: null,
    minimum_interval_warning: null,
    next_due_at: "2026-11-24T18:00:00.000Z",
    notification_posture: "none",
    object: "schedule",
    recommended_policy: null,
    scheduler_backoff: null,
    trigger_kind: "scheduled",
    updated_at: "2026-11-24T10:00:00.000Z",
  };
}

for (const state of ["mixed", "paused", "none"]) {
  test(`plain schedule practice ${state} has one schedule sentence and no diagnostics`, async () => {
    const { buildSchedulePractice } = await import("./schedule-presentation.ts");
    const { ScheduleRow } = await import("./schedule-row.tsx");
    const rows = buildSchedulePractice(state)!;
    const markup = rows.map((summary) => renderToStaticMarkup(createElement(ScheduleRow, { summary, runsHref: "/sync-history", presentation: "plain", practice: true }))).join("");
    const document = new JSDOM(markup).window.document;
    assert.equal(document.querySelectorAll("details").length, 0);
    assert.doesNotMatch(document.body.textContent ?? "", /Synced|Manual|Jitter|heartbeat|connector|PDPP|Last success/);
    if (state === "paused") assert.equal(document.querySelectorAll("li").length, 32);
  });
}

test("hourly schedules say about every hour", () => {
  assert.equal(formatIntervalWords(3600), "About every hour");
});

const plainRow = async (summary: RefConnectorSummary, noDevices = false) => {
  const { ScheduleRow } = await import("./schedule-row.tsx");
  return new JSDOM(renderToStaticMarkup(createElement(ScheduleRow, { summary, noDevices, runsHref: "/sync-history", presentation: "plain" }))).window.document;
};

test("a paused source says so, can be resumed, and shows the frequency it goes back to in a menu that waits", async () => {
  for (const schedule of [makeSchedule(), null]) {
    const document = await plainRow(makeSummary({ status: "paused", source_kind: "account", schedule }));
    assert.match(document.body.textContent ?? "", /Paused\. It won’t sync until you resume it\. /);
    assert.doesNotMatch(document.body.textContent ?? "", /on its own page|Automatic sync is off/);
    assert.ok(document.querySelector('button[aria-label="Resume syncing Example source"]'));
    const menu = document.querySelector('button[aria-label="How often Example source syncs"]');
    assert.equal(menu?.hasAttribute("disabled") || menu?.hasAttribute("data-disabled"), true);
    assert.match(menu?.textContent ?? "", schedule ? /About every 6 hours/ : /Only when you choose Sync now/);
  }
});

test("a schedule that is off on a connected source is that choice, not a pause", async () => {
  const document = await plainRow(makeSummary({
    source_kind: "account",
    schedule: { ...makeSchedule(), enabled: false, effective_mode: "paused" },
    owner_state: { resolver: "owner_paused" } as RefConnectorSummary["owner_state"],
  }));
  assert.match(document.querySelector('button[aria-label="How often Example source syncs"]')?.textContent ?? "", /Only when you choose Sync now/);
  assert.ok(document.querySelector('button[aria-label="Pause syncing Example source"]'));
  assert.doesNotMatch(document.body.textContent ?? "", /Paused|Resume|Automatic sync is off/);
});

test("a draft and a device source offer no Pause", async () => {
  for (const summary of [makeSummary({ status: "draft" as never, schedule: makeSchedule() }), makeSummary({ source_kind: "local_device" })]) {
    assert.equal((await plainRow(summary)).querySelector('button[aria-label$="syncing Example source"]'), null);
  }
});

test("a scheduled row that is turned off or waiting for a sign-in says so instead of its cadence", async () => {
  const { buildSchedulePractice } = await import("./schedule-presentation.ts");
  const { ScheduleRow } = await import("./schedule-row.tsx");
  const base = buildSchedulePractice("mixed")!.find((row) => row.schedule?.enabled && !row.schedule.ineligibility_reason)!;
  assert.ok(base, "practice data has an enabled, eligible schedule");
  const text = (summary: RefConnectorSummary) =>
    new JSDOM(renderToStaticMarkup(createElement(ScheduleRow, { summary, runsHref: "/sync-history", presentation: "plain", practice: true }))).window.document.body.textContent ?? "";
  const paused = { ...base, status: "paused" } as RefConnectorSummary;
  assert.match(text(paused), /Paused\. It won’t sync/);
  const signIn = {
    ...base,
    owner_state: { evidence_as_of: "2026-11-24T10:00:00Z", owner_of_state: "owner", posture: "observed", resolver: "needs_owner" },
    rendered_verdict: { annotations: [], channel: "calm", detail: {}, forward_statement: "Sign in again.", pill: { label: "Can’t collect", tone: "amber" }, progress: { gaps_drained_last_run: null, headline: "Sign in again.", last_refreshed_at: null, mode: "scheduled", records_committed_last_run: null, retained_records: null }, required_actions: [{ affects: [], audience: "owner", cta: "Sign in again", kind: "reauth", satisfied_when: { kind: "credential_present_and_unrejected" }, surface: { kind: "browser_session" }, terminal: false, urgency: "now" }], streams: [], trace: {} },
  } as unknown as RefConnectorSummary;
  assert.match(text(signIn), /Needs you to sign in again/);
});

test("a paused archive resumes by its sign-in, a paused account by a button, and a failure says which change failed", async () => {
  const { container, root, close } = openDom();
  const { ScheduleRow } = await import("./schedule-row.tsx");
  const draw = (key: string, overrides: Partial<RefConnectorSummary>) => act(async () => root.render(createElement(ScheduleRow, {
    key, presentation: "plain", runsHref: "/sync-history", summary: makeSummary({ source_kind: "account" as never, schedule: makeSchedule(), ...overrides }),
  })));
  const control = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label} syncing Example source"]`);
  const said = () => container.querySelector('[role="status"]')?.textContent ?? "";
  syncingCalls.length = 0;
  try {
    await draw("archive", { status: "paused" as never, source_binding_kind: "historical_archive" as never });
    const link = control("Resume");
    assert.equal(link?.tagName, "A");
    assert.equal(link?.getAttribute("href"), "/data-sources/source-test-id");
    assert.equal(syncingCalls.length, 0);

    syncingResult = { message: "server unavailable", ok: false };
    await draw("paused", { status: "paused" as never });
    assert.equal(control("Resume")?.tagName, "BUTTON");
    await act(async () => control("Resume")?.click());
    assert.match(said(), /Example source could not be resumed\. Try again\./);

    await draw("active", {});
    await act(async () => control("Pause")?.click());
    assert.match(said(), /Example source could not be paused\. Try again\./);
    // The same row, refreshed: it was paused somewhere else, so the Pause got what it asked for.
    await draw("active", { status: "paused" as never });
    assert.equal(said(), "");
    assert.deepEqual(syncingCalls, [["resume", "source-test-id"], ["pause", "source-test-id"]]);
  } finally {
    syncingResult = { ok: true };
    await close();
  }
});

test("a row says when its source last synced; a paused row and a never-synced one keep their own words", async () => {
  const synced = { last_successful_run: { last_at: new Date(Date.now() - 3 * 86_400_000).toISOString() } as never, source_kind: "account" as never };
  assert.match((await plainRow(makeSummary({ ...synced, schedule: makeSchedule() }))).body.textContent ?? "", /Last synced 3 days ago/);
  assert.doesNotMatch((await plainRow(makeSummary({ ...synced, status: "paused", schedule: makeSchedule() }))).body.textContent ?? "", /Last synced/);
  assert.doesNotMatch((await plainRow(makeSummary({ source_kind: "account", schedule: makeSchedule() }))).body.textContent ?? "", /Last synced/);
});

test("a source that cannot sync gives its reason above its last sync, and a device row keeps its own date", async () => {
  const at = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const last_successful_run = { last_at: at } as never;
  const broken = (await plainRow(makeSummary({
    connector_implementation: { state: "not_published" } as never, last_successful_run, schedule: makeSchedule(), source_kind: "account" as never,
  }))).body;
  assert.match(broken.textContent ?? "", /can’t sync in this version of DataConnect yet\..*Last synced 3 days ago/);
  assert.equal(broken.querySelector(".rr-g-need-note")?.textContent, "Last synced 3 days ago");
  const device = (await plainRow(makeSummary({
    local_device_progress: { last_heartbeat_at: at, last_heartbeat_status: "healthy", last_ingest_at: at, records_pending: 0, source_count: 1 } as never,
    schedule: null, source_kind: "local_device" as never,
  }))).body.textContent ?? "";
  assert.match(device, /Syncs when .* sends records · Last synced 3 days ago/);
});

test("a reason that already names the last sync leaves the date to the row's own line", async () => {
  const { withoutLastSync } = await import("../sources/source-row-status.tsx");
  assert.equal(withoutLastSync("Not copied: photos. Last synced 3 days ago"), "Not copied: photos.");
  assert.equal(withoutLastSync("Example has not synced since Dec 9, 3:04 p.m. The last 3 checks did not finish."), "The last 3 checks did not finish.");
  assert.equal(withoutLastSync("Example has not synced yet. The last 3 checks did not finish."), "Example has not synced yet. The last 3 checks did not finish.");
  const at = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const text = (await plainRow(makeSummary({
    last_run: { failure_reason: "unclassified_failure", run_id: "r", status: "failed" } as never, last_successful_run: { last_at: at } as never,
    schedule: { ...makeSchedule(), next_due_at: new Date(Date.now() + 3_600_000).toISOString() }, scheduled_failure_streak: 3, source_kind: "account" as never,
  } as never))).body.textContent ?? "";
  assert.match(text, /The last 3 checks did not finish\./);
  assert.equal(text.match(/synced/giu)?.length, 1, text);
});

test("a schedule that can ask for sign-in warns in advance and offers notifications only without a device", async () => {
  const refresh_policy = { recommended_mode: "manual" as const, background_safe: false };
  const summary = makeSummary({ refresh_policy });
  assert.match((await plainRow(summary)).body.textContent ?? "", /Example source may ask you to sign in/);
  const chosen = { ...summary, schedule: makeSchedule() };
  const row = await plainRow(chosen, true);
  assert.equal(row.querySelector('a[href="/notifications"]')?.textContent, "Turn on notifications");
  assert.match(row.body.textContent ?? "", /No device/);
  assert.doesNotMatch(row.body.textContent ?? "", /Copy details|Sync now/);
  assert.equal((await plainRow(chosen)).querySelector('a[href="/notifications"]'), null);
  const waiting = await plainRow({ ...chosen, schedule: { ...chosen.schedule, hold: { crashes: 0, reason: "asked", start: "person" } } });
  assert.match(waiting.body.textContent ?? "", /waiting for you to sign in/i);
  assert.doesNotMatch(waiting.body.textContent ?? "", /may ask/);
  const paused = await plainRow({ ...summary, refresh_policy: { recommended_mode: "paused" } });
  assert.equal(paused.querySelector('[aria-label^="How often"]'), null);
  assert.match(paused.body.textContent ?? "", /paused/);
  const old = await plainRow({ ...summary, schedule: { ...makeSchedule(), ineligibility_reason: "manual" } });
  assert.equal(old.querySelector('[aria-label^="How often"]')?.textContent?.trim(), "Only when you choose Sync now");
  assert.doesNotMatch(old.body.textContent ?? "", /every 6 hours/);
  assert.ok(![...old.querySelectorAll("button, a")].some(control => control.textContent?.trim() === "Sync now"));
});
