// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { RecordRow } from "./record-row.tsx";
import { buildRecordPreview, type DeclaredFieldRoles } from "@pdpp/display";

Object.assign(globalThis, { React });

const mint = "Try mint in its own pot. Parsley can handle morning sun too, but mint is more forgiving when the soil dries out during a warm afternoon.";
const extraLong = `${mint} ${mint} A final note is still available to a screen reader.`;
const titles = [mint, extraLong];
const titleMarkup = () => titles.map((title, index) => {
  const roleMap = { subject: "primary-title" } as DeclaredFieldRoles;
  const preview = buildRecordPreview("message", { subject: title }, null, roleMap);
  assert.ok(preview);
  assert.notEqual(preview.title, title, "compact preview stays compact");
  return renderToStaticMarkup(
    React.createElement(RecordRow, {
      entry: { connectorId: "fixture", connectionId: "fixture-account", connectionDisplayName: "Fixture", stream: "messages",
        recordId: `record-${index}`, emittedAt: "2026-11-29T12:00:00Z", displayAt: "2026-11-29T12:00:00Z",
        displayIsSemantic: false, preview },
      language: "en-US", now: Date.parse("2026-11-29T13:00:00Z"), zone: 0,
    })
  );
});

test("the shared row renders full title text even when its compact preview is shortened", () => {
  for (const [index, html] of titleMarkup().entries()) {
    assert.equal(/class="rr-g-record-name">([^<]*)<\/span>/.exec(html)?.[1], titles[index]);
  }
});

test("shared titles clamp by line and remain accessible at phone and laptop widths", async () => {
  const browser = await launchBrowser();
  try {
    for (const [width, expectedLines] of [[390, 3], [1024, 1]] as const) {
      const page = await openShippedPage(browser, '<div style="margin-inline:16px">' + titleMarkup().join("") + "</div>", { width, viewportWidth: width });
      try {
        for (const [index, title] of titles.entries()) {
          // The longer title starts with the shorter one, so its link also matches the shorter name.
          const holders = titles.filter(other => other.includes(title)).length;
          assert.equal(await page.getByRole("link", { name: title, exact: false }).count(), holders);
          const name = page.locator(".rr-g-record-name").nth(index);
          assert.equal(await name.textContent(), title);
          const box = await name.evaluate((node) => {
            const css = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            const text = node.firstChild;
            if (!(text instanceof Text)) throw new Error("Title does not contain a text node");
            const lines = new Map<number, string>();
            const range = document.createRange();
            for (let i = 0; i < text.length; i++) {
              range.setStart(text, i);
              range.setEnd(text, i + 1);
              const bounds = range.getBoundingClientRect();
              if (bounds.height > 0 && bounds.top < rect.bottom - 1) {
                lines.set(bounds.top, (lines.get(bounds.top) ?? "") + text.data[i]);
              }
            }
            return { clamp: css.getPropertyValue("-webkit-line-clamp"), height: rect.height,
              leading: Number.parseFloat(css.lineHeight), visible: [...lines.values()] };
          });
          assert.equal(box.clamp, String(expectedLines));
          assert.ok(box.height <= box.leading * expectedLines + 1);
          if (width > 600) assert.ok(box.height <= box.leading + 1);
          else {
            assert.ok(box.visible.length <= 3);
            assert.ok(box.visible.every(line => !/^\p{L}\s*…?$/u.test(line.trim())),
              "no line is only one letter from a character-capped title");
          }
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    await closeBrowser(browser);
  }
});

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
