// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { RecordRow } from "./record-row.tsx";

Object.assign(globalThis, { React });

test("a wide money trail does not hide record text or overflow at 390px", async () => {
  const entry = {
    connectorId: "ynab",
    connectionId: "fixture-account",
    connectionDisplayName: "YNAB",
    stream: "transactions",
    recordId: "fixture-record",
    displayAt: "2026-11-29T12:00:00Z",
    emittedAt: "2026-11-29T12:00:00Z",
    displayIsSemantic: false,
    preview: { kind: "money" as const, title: "Fixture payee", amount: "$123,456,789,012,345,678,901,234,567,890,123,456,789,012,345,678.00", amountHasCurrency: true },
  };
  const html = [true, false].map(hideMark => renderToStaticMarkup(
    React.createElement(RecordRow, { language: "en-US", entry, hideMark, now: Date.parse("2026-11-29T13:00:00Z"), zone: 0 }),
  )).join("");
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, '<div style="margin-inline:16px">' + html + "</div>", { width: 390, viewportWidth: 390 });
    try {
      assert.ok(await page.evaluate(() => matchMedia("(max-width: 600px)").matches), "phone media query is active");
      const rows = page.locator("a.rr-g-row");
      assert.equal(await rows.count(), 2);
      for (const row of await rows.all()) {
        const layout = await row.evaluate(element => {
          const title = element.querySelector(".rr-g-record-name")!;
          const trail = element.querySelector(".rr-g-row__trail")!;
          return {
            width: element.getBoundingClientRect().width,
            name: title.getBoundingClientRect().width,
            titleHeight: title.getBoundingClientRect().height,
            trailWidth: trail.getBoundingClientRect().width,
            trailOverflow: trail.scrollWidth - trail.clientWidth,
          };
        });
        assert.ok(layout.name >= layout.width / 3 && layout.titleHeight > 0, "record title is readable");
        assert.ok(layout.trailWidth > 0 && layout.trailWidth <= layout.width * 0.41, "the amount and time have a bounded trail");
        assert.ok(layout.trailOverflow <= 1, "the complete trail fits by wrapping");
      }
    } finally {
      await page.close();
    }
  } finally {
    await closeBrowser(browser);
  }
});
