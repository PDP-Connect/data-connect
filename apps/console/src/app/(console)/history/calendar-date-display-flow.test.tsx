// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { CalendarDateInput } from "./calendar-date-input.tsx";
import { PersonDateProvider } from "./person-date-context.tsx";

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });

async function exerciseCalendar(
  exercise: (show: (value: string, language: string) => Promise<void>, verify: (iso: string, caption: RegExp) => void) => Promise<void>,
) {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://console.example/" });
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await exercise(async (value, language) => {
      await act(async () => root.render(
        <PersonDateProvider settings={{ language, zone: "America/Los_Angeles" }}>
          <form><CalendarDateInput name="date" aria-label="Date" value={value} onChange={() => {}} /></form>
        </PersonDateProvider>,
      ));
    }, (iso, caption) => {
      const input = dom.window.document.querySelector("input");
      assert.ok(input);
      assert.equal(input.type, "date");
      assert.equal(input.value, iso);
      assert.equal(new dom.window.FormData(input.form!).get("date"), iso);
      // The resting caption is drawn over the native input. It must describe
      // the same ISO value users will submit, not a stale or differently formatted day.
      assert.match(dom.window.document.querySelector("span[aria-hidden='true']")?.textContent ?? "", caption);
    });
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
}

test("calendar caption follows an updated controlled date without a native input event", async () => {
  await exerciseCalendar(async (show, verify) => {
    await show("2001-11-25", "en-GB");
    verify("2001-11-25", /^25\u00a0Nov\u00a02001$/);
    await show("2001-12-01", "en-GB");
    verify("2001-12-01", /^1\u00a0Dec\u00a02001$/);
    await show("", "en-GB");
    verify("", /^Choose a date$/);
  });
});

test("calendar caption updates with reader language while retaining native date", async () => {
  await exerciseCalendar(async (show, verify) => {
    await show("2001-11-25", "en-GB");
    verify("2001-11-25", /^25\u00a0Nov\u00a02001$/);
    await show("2001-11-25", "en-US");
    verify("2001-11-25", /^Nov\u00a025,\u00a02001$/);
  });
});
