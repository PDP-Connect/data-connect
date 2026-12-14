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

function historyMarkup(sourceName?: string, params?: Record<string, string>) {
  const model = syncPractice("mixed", 120);
  const daily = syncDayPractice("three", 120);
  assert.equal(model.history.mode, "days");
  assert.equal(daily.mode, "syncs");
  const source = model.sources[0]!;
  const sources = sourceName ? [{ ...source, name: sourceName }] : model.sources;
  return renderToStaticMarkup(
    <DailySyncsView language="en-US" rows={model.history.data} runs={daily.data} sources={sources} offset={120} params={params && { connection_id: source.id, ...params }} />
  );
}

test("Sync history keeps its filter controls on one line at 390px", async () => {
  const name = "Household grocery receipts and deliveries from the shared account across several years";
  const cases = [
    { html: historyMarkup(), source: "All data sources", dateOpen: false },
    { html: historyMarkup(name, {}), source: name, dateOpen: false },
    { html: historyMarkup(name, { date: "2026-12-01" }), source: name, dateOpen: true },
  ];
  for (const { html, source, dateOpen } of cases) {
    const page = await openShippedPage(browser, html, { width: 348, viewportWidth: 390 });
    try {
      const filter = page.getByRole("button", { name: `Data source: ${source}` });
      const problems = page.getByText("Only problems", { exact: true });
      const date = page.getByRole("button", { name: "Go to date" });
      const boxes = await Promise.all([filter.boundingBox(), problems.boundingBox(), date.boundingBox()]);
      const centers = boxes.map(box => {
        assert.ok(box);
        assert.ok(box.x >= 0 && box.x + box.width <= 390, "the control fits the phone");
        return box.y + box.height / 2;
      });
      assert.ok(Math.max(...centers) - Math.min(...centers) < 1, "all three filters share a line");
      assert.ok(await page.locator("html").evaluate(root => root.scrollWidth <= root.clientWidth), "the page fits the phone");
      for (const control of [filter, problems, date]) {
        assert.ok(await control.evaluate(node => node.scrollWidth <= node.clientWidth), "the control fits its contents");
      }
      if (source === "All data sources") {
        const label = filter.getByText(source, { exact: true });
        assert.ok(await label.evaluate(node => node.scrollWidth <= node.clientWidth), "the default filter label is fully visible");
      }
      assert.equal(await date.getAttribute("data-tone"), "link");
      assert.equal(await date.evaluate(node => getComputedStyle(node).textDecorationLine), "underline");
      assert.equal(await date.getAttribute("aria-expanded"), String(dateOpen));
      if (dateOpen) {
        const field = await page.getByLabel("Go to a date").boundingBox();
        assert.ok(field && field.y > centers[2]!, "the open field sits below the filters");
        assert.ok(field.x >= 0 && field.x + field.width <= 390, "the open field fits the phone");
      }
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
