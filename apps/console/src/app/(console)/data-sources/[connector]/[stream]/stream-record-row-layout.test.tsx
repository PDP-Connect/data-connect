// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeBrowser, launchBrowser, openShippedPage } from "../../../explore/compiled-console-css.harness.ts";
import { StreamRecordRow } from "./record-row.tsx";

Object.assign(globalThis, { React });

test("on a phone a long record title takes the full width and the wide money trail sits under it", async () => {
  const html = renderToStaticMarkup(
    React.createElement(StreamRecordRow, { language: "en-US",
      connectionDisplayName: "Fixture source",
      displayAt: "2026-11-29T12:00:00Z",
      href: "/data-sources/fixture-account/fixture-stream/fixture-record",
      now: Date.parse("2026-11-29T13:00:00Z"),
      preview: {
        amount: "$123,456,789,012,345,678,901,234,567,890,123,456,789,012,345,678.00",
        amountHasCurrency: true,
        kind: "money" as const,
        title: "A fixture payee name long enough to squeeze a phone-width row into a sliver",
      },
      stream: "transactions",
      zone: 0,
    }),
  );
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, '<div style="margin-inline:16px">' + html + "</div>", { width: 390, viewportWidth: 390 });
    try {
      assert.ok(await page.evaluate(() => matchMedia("(max-width: 600px)").matches), "phone media query is active");
      const rows = page.locator("a[href='/data-sources/fixture-account/fixture-stream/fixture-record']");
      assert.equal(await rows.count(), 1, "the record row is one tappable link");
      const layout = await rows.first().evaluate((element) => {
        // The title column under either row anatomy: the shared grid row's
        // record name, or the explore-style flex row's title span.
        const title = element.querySelector(".rr-g-record-name") ?? element.querySelector(".rr-x-row__title");
        const trail = element.querySelector(".rr-g-row__trail") ?? element.lastElementChild;
        const rect = element.getBoundingClientRect();
        return {
          height: rect.height,
          name: title ? title.getBoundingClientRect().width : -1,
          titleHeight: title ? title.getBoundingClientRect().height : -1,
          rowWidth: rect.width,
          textRight: rect.right - Number.parseFloat(getComputedStyle(element).paddingRight) - (element.querySelector(".rr-g-row__text")?.getBoundingClientRect().right ?? 0),
          trailUnderTitle: Boolean(title && trail && trail.getBoundingClientRect().top >= title.getBoundingClientRect().bottom - 1),
          trailOverflow: trail ? trail.scrollWidth - trail.clientWidth : -1,
        };
      });
      assert.ok(layout.name >= layout.rowWidth / 3 && layout.titleHeight > 0, "the record title keeps a readable width");
      assert.ok(Math.abs(layout.textRight) <= 1, "the title reaches the row's right edge, the same row as Home and Explore");
      assert.ok(layout.trailUnderTitle, "the amount and time sit under the title");
      assert.ok(layout.trailOverflow <= 1, "the complete trail fits by wrapping");
      assert.ok(layout.height >= 44, "the row is tall enough to tap");
    } finally {
      await page.close();
    }
  } finally {
    await closeBrowser(browser);
  }
});