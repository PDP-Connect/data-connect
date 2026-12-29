// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { HistoryFilters } from "../history/history-filters.tsx";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { HistoryDateFilter } from "./history-date-filter.tsx";

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });

// Risk: with the date control collapsed, the page shows one day's syncs but the control
// gives no sign of which day. Oracle: the trigger's text and accessible name, the native
// input's value once reopened, and the form's submitted `date`.
async function withFilter(date: string | undefined, run: (dom: JSDOM, submits: () => number) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/sync-history" });
  const previous = { document: globalThis.document, window: globalThis.window, HTMLElement: globalThis.HTMLElement, Element: globalThis.Element };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element });
  // A clock in the reader's year 2026, so a 2026 day is written without its year.
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 1, 12) });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(
      <PersonDateProvider settings={{ language: "en-US", zone: "America/Chicago" }}>
        <HistoryFilters path="/sync-history"><HistoryDateFilter date={date} /></HistoryFilters>
      </PersonDateProvider>,
    ));
    let submitted = 0;
    const form = dom.window.document.querySelector("form") as HTMLFormElement;
    form.requestSubmit = () => { submitted += 1; };
    await run(dom, () => submitted);
  } finally {
    mock.timers.reset();
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
}

// Intl joins date parts with no-break spaces; compare the words.
const plain = (text: string | null | undefined) => (text ?? "").replace(/[\u00a0\u202f]/g, " ");
const trigger = (dom: JSDOM) => dom.window.document.querySelector("button.rr-g-history-date-trigger") as HTMLButtonElement;
const accessibleName = (button: HTMLButtonElement) => button.getAttribute("aria-label") ?? button.textContent;
const submittedDates = (dom: JSDOM) => new dom.window.FormData(dom.window.document.querySelector("form") as HTMLFormElement).getAll("date");

test("with no date the control keeps its short name and submits no date", async () => {
  await withFilter(undefined, async (dom, submits) => {
    // Branch: `chosen ?? "Go to date"` with no chosen date, and no aria-label.
    assert.equal(trigger(dom).textContent, "Go to date");
    assert.equal(trigger(dom).getAttribute("aria-label"), null);
    assert.equal(trigger(dom).getAttribute("aria-expanded"), "false");
    assert.deepEqual(submittedDates(dom), []);
    await act(async () => trigger(dom).click());
    assert.equal(trigger(dom).textContent, "Go to date");
    assert.equal(dom.window.document.querySelector("input[type='date']")?.getAttribute("aria-label"), "Go to a date");
    assert.equal(submits(), 0);
  });
});

test("collapsed with an active date, the control names that date; reopening shows it in the native input", async () => {
  await withFilter("2026-03-14", async (dom, submits) => {
    // Open on arrival: the native input carries the date and the trigger keeps its short name.
    const input = () => dom.window.document.querySelector("input[type='date']") as HTMLInputElement | null;
    assert.equal(input()?.value, "2026-03-14");
    assert.equal(trigger(dom).textContent, "Go to date");
    assert.deepEqual(submittedDates(dom), ["2026-03-14"]);

    // Branch: `open ? null : chosenDateWords(date, language, zone)` once collapsed.
    await act(async () => trigger(dom).click());
    assert.equal(input(), null);
    assert.equal(trigger(dom).getAttribute("aria-expanded"), "false");
    assert.equal(plain(trigger(dom).textContent), "Mar 14", "the date shows visibly, in the reader's language, without the current year");
    assert.equal(plain(accessibleName(trigger(dom))), "Go to date, Mar 14", "the accessible name says what the control does and holds the visible date");
    assert.deepEqual(submittedDates(dom), ["2026-03-14"], "the hidden field still submits the same date, once");

    await act(async () => trigger(dom).click());
    assert.equal(input()?.value, "2026-03-14", "reopening shows the same chosen date in the native control");
    assert.equal(trigger(dom).textContent, "Go to date");
    assert.deepEqual(submittedDates(dom), ["2026-03-14"]);
    assert.equal(submits(), 0, "opening and closing the control does not submit the form");
  });
});

test("collapsed with a date in another year, the control writes the year", async () => {
  await withFilter("2025-12-31", async (dom) => {
    await act(async () => trigger(dom).click());
    assert.equal(plain(trigger(dom).textContent), "Dec 31, 2025");
    assert.deepEqual(submittedDates(dom), ["2025-12-31"]);
  });
});
