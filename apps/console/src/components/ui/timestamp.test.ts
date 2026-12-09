// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { IcTimestamp } from "@pdpp/brand-react";
import { JSDOM } from "jsdom";
import { createRoot } from "react-dom/client";
import React, { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { parseTimestampValue, Timestamp } from "./timestamp.tsx";

Object.assign(globalThis, { React });

test("date-only strings are calendar dates, not localizable instants", () => {
  const parsed = parseTimestampValue("2005-07-10");

  assert.equal(parsed?.kind, "calendar-date");
  assert.equal(parsed.dateTime, "2005-07-10");
  assert.equal(parsed.date.toISOString(), "2005-07-10T00:00:00.000Z");
});

test("invalid date-only strings do not normalize into another calendar day", () => {
  assert.equal(parseTimestampValue("2026-02-31"), null);
});

test("date-time strings are instants", () => {
  const parsed = parseTimestampValue("2026-04-25T18:30:00-05:00");

  assert.equal(parsed?.kind, "instant");
  assert.equal(parsed.dateTime, "2026-04-25T23:30:00.000Z");
});

test("explicit calendar-date display uses the source date component", () => {
  const parsed = parseTimestampValue("2026-04-25T23:30:00Z", "calendar-date");

  assert.equal(parsed?.kind, "calendar-date");
  assert.equal(parsed.dateTime, "2026-04-25");
});

test("SQL date-times remain written wall times", () => {
  const parsed = parseTimestampValue("2026-04-25 18:30:00");

  assert.equal(parsed?.kind, "wall-time");
  assert.equal(parsed.dateTime, "2026-04-25T18:30:00");
});

test("both timestamp components render a written clock without adding a zone", () => {
  const value = "2026-11-25T00:30:00";
  const options = { mode: "relative", value } as const;
  for (const html of [
    renderToStaticMarkup(createElement(IcTimestamp, options)),
    renderToStaticMarkup(createElement(Timestamp, options)),
  ]) {
    assert.match(html, /dateTime="2026-11-25T00:30:00"/u);
    assert.match(html, /Nov\u00a025.*12:30\u00a0AM/u);
    assert.doesNotMatch(html, /(?:UTC|GMT|PST|minutes ago)/u);
  }
});

const renderedVariants = [
  { kind: "calendar day", value: "2026-11-25", dateTime: "2026-11-25", date: /^Nov\u00a025$/u },
  { kind: "wall time", value: "2026-11-25T00:30:00", dateTime: "2026-11-25T00:30:00", date: /Nov\u00a025.*12:30\u00a0AM/u },
  { kind: "SQL wall time", value: "2026-11-25 00:30:00", dateTime: "2026-11-25T00:30:00", date: /Nov\u00a025.*12:30\u00a0AM/u },
  { kind: "Z instant after midnight", value: "2026-11-25T00:30:00Z", dateTime: "2026-11-25T00:30:00.000Z" },
  { kind: "offset instant across the clock change", value: "2026-03-08T03:01:00-07:00", dateTime: "2026-03-08T10:01:00.000Z" },
  { kind: "future instant", value: "2026-11-25T00:35:00Z", dateTime: "2026-11-25T00:35:00.000Z" },
  { kind: "padded", value: "  2026-11-25T00:30:00  ", dateTime: "2026-11-25T00:30:00", date: /Nov\u00a025.*12:30\u00a0AM/u },
  { kind: "bad day", value: "2026-02-30" },
  { kind: "bad hour", value: "2026-11-25T25:30:00Z" },
  { kind: "hour 24", value: "2026-11-25T24:00:00Z" },
  { kind: "empty", value: "" },
  { kind: "missing", value: undefined },
] as const;

test(`both mounted timestamp components render every time kind in ${Intl.DateTimeFormat().resolvedOptions().timeZone}`, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-25T00:32:00Z") });
  const dom = new JSDOM('<div id="root"></div>');
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const host = dom.window.document.querySelector("#root");
  assert.ok(host);
  const root = createRoot(host);
  try {
    for (const variant of renderedVariants) {
      for (const [name, Component] of [["brand", IcTimestamp], ["operator", Timestamp]] as const) {
        const props = { mode: "absolute", value: variant.value } as const;
        await act(() => { root.render(createElement(Component, props)); });
        const element: HTMLTimeElement | null = host.querySelector("time");
        const context = `${name} ${variant.kind}`;
        if (!("dateTime" in variant)) {
          assert.equal(element, null, context);
          assert.equal(host.textContent, "—", context);
          continue;
        }
        assert.equal(element?.dateTime, variant.dateTime, context);
        if ("date" in variant) {
          assert.match(element?.textContent ?? "", variant.date, context);
          assert.doesNotMatch(element?.title ?? "", /(?:UTC|GMT|PST|PDT)/u, context);
        } else {
          const expected = new Intl.DateTimeFormat("en-US", {
            day: "numeric", hour: "numeric", minute: "2-digit", month: "short",
          }).format(Date.parse(variant.dateTime));
          // The writer joins the words of one date and one clock with no-break spaces; the words are the same.
          assert.equal(element?.textContent?.replaceAll("\u00a0", " "), expected, context);
        }
      }
    }
    for (const Component of [IcTimestamp, Timestamp]) {
      await act(() => { root.render(createElement(Component, { mode: "relative", value: "2026-11-25T00:30:00" })); });
      assert.match(host.textContent ?? "", /Nov\u00a025.*12:30\u00a0AM/u);
      await act(() => { root.render(createElement(Component, { mode: "relative", value: "2026-11-25T00:30:00Z" })); });
      assert.equal(host.textContent, "2 minutes ago");
      await act(() => { root.render(createElement(Component, { mode: "relative", value: "2026-11-25T00:35:00Z" })); });
      const futureDay = Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(Date.parse("2026-11-25T00:35:00Z"));
      assert.equal(host.textContent?.replaceAll("\u00a0", " "), futureDay);
    }
  } finally {
    await act(() => root.unmount());
    dom.window.close();
  }
});

// Risk: the hover over a recorded time lost its weekday, seconds and zone name when the timestamp components moved to the date home.
// A written clock has no zone, so its hover still names none.
for (const [name, Component] of [["brand", IcTimestamp], ["operator", Timestamp]] as const) {
  test(`the mounted ${name} timestamp keeps the hover of a zoned instant, and gives a written clock none`, async (t) => {
    const zone = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-08T20:00:00Z") });
    const dom = new JSDOM('<div id="root"></div>');
    Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
    const host = dom.window.document.querySelector("#root");
    assert.ok(host);
    const root = createRoot(host);
    try {
      await act(() => { root.render(createElement(Component, { mode: "absolute", value: "2026-11-30T03:04:05Z" })); });
      assert.match(host.querySelector("time")?.title ?? "", /^Sun, Nov\u00a029,\u00a02026, 7:04:05\u00a0PM\u00a0(?:PST|GMT-8)$/u);
      await act(() => { root.render(createElement(Component, { mode: "absolute", value: "2026-11-30T03:04:05" })); });
      assert.equal(host.querySelector("time")?.title, "Nov\u00a030, 3:04\u00a0AM");
    } finally {
      await act(() => root.unmount());
      dom.window.close();
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
  });
}
