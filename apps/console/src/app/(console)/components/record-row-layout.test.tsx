// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { RecordRow } from "./record-row.tsx";

Object.assign(globalThis, { React });

test("on a phone every record row gives its words the full width and puts the time under them", async () => {
  // Home, a data source's "Newest records", an app's reading and Explore all draw this one row.
  const at = "2026-11-29T12:00:00Z";
  const money = {
    connectorId: "ynab",
    connectionId: "fixture-account",
    connectionDisplayName: "YNAB",
    stream: "transactions",
    recordId: "fixture-record",
    displayAt: at,
    emittedAt: at,
    displayIsSemantic: false,
    preview: { kind: "money" as const, title: "Fixture payee", amount: "$123,456,789,012,345,678,901,234,567,890,123,456,789,012,345,678.00", amountHasCurrency: true },
  };
  const longTitle = {
    ...money,
    connectorId: "gmail",
    connectionDisplayName: "Gmail · alex@example.com",
    stream: "messages",
    recordId: "fixture-long",
    preview: { kind: "generic" as const, title: "Meet at the bakery at noon. Bring your walking shoes for the park afterwards, and a jacket." },
  };
  const html = [money, longTitle].flatMap(entry => [true, false].map(hideMark => renderToStaticMarkup(
    React.createElement(RecordRow, { language: "en-US", entry, hideMark, now: Date.parse("2026-11-29T13:00:00Z"), zone: 0 }),
  ))).join("");
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, '<div style="margin-inline:16px">' + html + "</div>", { width: 390, viewportWidth: 390 });
    try {
      assert.ok(await page.evaluate(() => matchMedia("(max-width: 600px)").matches), "phone media query is active");
      const rows = page.locator("a.rr-g-row");
      assert.equal(await rows.count(), 4);
      for (const row of await rows.all()) {
        const layout = await row.evaluate(element => {
          const text = element.querySelector(".rr-g-row__text")!.getBoundingClientRect();
          const mark = element.querySelector(".rr-g-row__mark")?.getBoundingClientRect();
          const trail = element.querySelector(".rr-g-row__trail")!;
          const time = trail.getBoundingClientRect();
          const row = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const gap = mark ? Number.parseFloat(style.columnGap) || 0 : 0;
          return {
            textRight: row.right - Number.parseFloat(style.paddingRight) - text.right,
            textLeft: text.left - (mark ? mark.right + gap : row.left + Number.parseFloat(style.paddingLeft)),
            timeUnderText: time.top >= text.bottom - 1 && Math.abs(time.left - text.left) <= 1,
            trailOverflow: trail.scrollWidth - trail.clientWidth,
          };
        });
        assert.ok(Math.abs(layout.textRight) <= 1, "the words reach the row's right edge and no further");
        assert.ok(Math.abs(layout.textLeft) <= 1, "the words start right after the mark");
        assert.ok(layout.timeUnderText, "the time sits under the words");
        assert.ok(layout.trailOverflow <= 1, "the complete trail fits by wrapping");
      }
    } finally {
      await page.close();
    }
  } finally {
    await closeBrowser(browser);
  }
});
