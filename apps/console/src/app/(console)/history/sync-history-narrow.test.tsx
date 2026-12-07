// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright-core";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { DailySyncsView } from "../syncs/daily-syncs-view.tsx";
import { syncDayPractice, syncPractice } from "./practice.ts";

Object.assign(globalThis, { React });

let browser: Browser;
before(async () => {
  browser = await launchBrowser();
});
after(() => closeBrowser(browser));

function historyMarkup(sourceName?: string) {
  const model = syncPractice("mixed", 120);
  const daily = syncDayPractice("three", 120);
  assert.equal(model.history.mode, "days");
  assert.equal(daily.mode, "syncs");
  const source = model.sources[0]!;
  const sources = sourceName ? [{ ...source, name: sourceName }] : model.sources;
  return renderToStaticMarkup(
    <DailySyncsView language="en-US" rows={model.history.data} runs={daily.data} sources={sources} offset={120} />
  );
}

test("the three Sync history filters stay visible at 390px, and Go to date wraps alone when space runs out", async () => {
  const html = historyMarkup();
  for (const constrained of [false, true]) {
    // Widen the source chip enough that only the first two controls fit.
    const page = await openShippedPage(browser, html, {
      width: 390,
      extraCss: constrained ? ".rr-g-filters .rr-g-chip { min-width: 230px; }" : "",
    });
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      const layout = await page.evaluate(`(() => {
        const form = document.querySelector("form.rr-g-filters");
        const controls = [...form.querySelectorAll("button, label")];
        const rects = controls.map(control => control.getBoundingClientRect());
        const center = rect => (rect.top + rect.bottom) / 2;
        const [source, problems, date] = rects;
        return {
          labels: controls.map(control => control.textContent.trim()),
          fits: rects.every(rect => rect.left >= 0 && rect.right <= innerWidth) &&
            controls.every(control => control.scrollWidth <= control.clientWidth) &&
            document.documentElement.scrollWidth <= innerWidth,
          firstTwoTogether: Math.abs(center(source) - center(problems)) < 1,
          dateOnNextLine: date.top >= Math.max(source.bottom, problems.bottom) &&
            Math.abs(date.left - source.left) < 1,
        };
      })()`);
      assert.deepEqual(layout, {
        labels: ["All data sources⌄", "Only problems", "Go to date"],
        fits: true,
        firstTwoTogether: true,
        dateOnNextLine: constrained,
      });
    } finally {
      await page.close();
    }
  }
});

test("a long Sync history source name wraps within its column and leaves the time visible at 390px", async () => {
  const name = "Household grocery receipts and deliveries from the shared account across several years";
  const page = await openShippedPage(browser, historyMarkup(name), { width: 390 });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const layout = await page.evaluate(`(() => {
      const row = document.querySelector('[data-row="sync"]');
      const name = row.querySelector(".rr-g-row__name");
      const time = row.querySelector(".rr-g-row__time");
      const nameBox = name.getBoundingClientRect();
      const timeBox = time.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(name);
      const lines = [...range.getClientRects()];
      return {
        name: name.textContent,
        wrappedUnderName: lines.length > 1 && lines.every(line =>
          Math.abs(line.left - nameBox.left) < 1 && line.right <= nameBox.right + 1),
        timeInView: time.textContent.trim().length > 0 && timeBox.left >= nameBox.right &&
          timeBox.right <= row.getBoundingClientRect().right && timeBox.right <= innerWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    })()`);
    assert.deepEqual(layout, { name, wrappedUnderName: true, timeInView: true, overflow: false });
  } finally {
    await page.close();
  }
});
