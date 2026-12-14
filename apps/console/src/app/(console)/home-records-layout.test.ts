// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NewRecords } from "./components/views/new-records.tsx";
import { RecordRow } from "./components/record-row.tsx";
import { Row } from "./components/row.tsx";
import { SourceName } from "../../components/source-name.tsx";
import { closeBrowser, launchBrowser, openShippedPage } from "./explore/compiled-console-css.harness.ts";
Object.assign(globalThis, { React });

test("resolved empty, failed and one-record timelines have their natural height", async () => {
  const css = await readFile(new URL("./home-records.css", import.meta.url), "utf8");
  const browser = await launchBrowser();
  const entry = { connectorId: "steam", connectionId: "account-1", connectionDisplayName: "Steam", stream: "owned_games", recordId: "one", displayAt: "2026-11-29T12:00:00Z", emittedAt: "2026-11-29T12:00:00Z", displayIsSemantic: false, feedRole: "row" as const };
  try {
    for (const state of ["empty", "failed", "one"]) {
      const html = renderToStaticMarkup(React.createElement(NewRecords, { language: "en-US", entries: state === "one" ? [entry] : [], failed: state === "failed", now: Date.parse("2026-11-29T13:00:00Z"), timezoneOffset: 0 }));
      if (state === "empty") assert.match(html, /Your newest records will appear here\./);
      if (state === "failed") { assert.match(html, /Couldn’t load new records\./); assert.match(html, /Try again/); }
      const page = await openShippedPage(browser, `<div class="rr-g-group rr-home-records">${html}</div>`, { extraCss: css, width: 390 });
      try {
        const layout = await page.locator(".rr-home-records").evaluate(element => ({ minHeight: getComputedStyle(element).minHeight, height: element.getBoundingClientRect().height }));
        assert.equal(layout.minHeight, "0px", `${state} must not reserve eight rows`);
        assert.ok(layout.height < 220, `${state} must not leave a large blank gap`);
      } finally { await page.close(); }
    }
    const pending = await openShippedPage(browser, '<div class="rr-home-records__pending" aria-busy="true"></div>', { extraCss: css, width: 390 });
    try {
      assert.ok(await pending.locator('[aria-busy="true"]').evaluate(element => element.getBoundingClientRect().height) >= 448, "pending records still reserve eight rows");
    } finally { await pending.close(); }
  } finally { await closeBrowser(browser); }
});

test("a long address fits on one line beside a record or sync on a phone", async () => {
  const address = "weekly-shopping-archive@example.com";
  const source = `H-E-B · ${address}`;
  const at = "2026-12-14T13:18:00Z";
  const entry = {
    connectorId: "heb", connectionId: "account-1", connectionDisplayName: source,
    stream: "orders", recordId: "one", displayAt: at, emittedAt: at, displayIsSemantic: false,
    preview: { kind: "titled" as const, title: "Cedar Market pickup" },
  };
  const mark = React.createElement("span", null, "H");
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null,
    React.createElement(RecordRow, { account: source, entry, language: "en-US", now: Date.parse(at), timeLabel: "Dec 14, 1:19 PM", zone: 0 }),
    React.createElement(Row, { mark, name: React.createElement(SourceName, { value: source }), second: "Finished", time: "2 minutes ago" }),
    React.createElement(RecordRow, { account: address, entry, language: "en-US", now: Date.parse(at), timeLabel: "Dec 14, 1:19 PM", zone: 0 }),
    React.createElement(Row, { mark, name: React.createElement(SourceName, { value: address }), second: "Finished", time: "2 minutes ago" }),
    React.createElement(RecordRow, { account: "Gmail · long-inbox@example.com", entry, language: "en-US", now: Date.parse(at), timeLabel: "Dec 14, 1:19 PM", zone: 0 }),
    React.createElement(Row, { mark, name: React.createElement(SourceName, { value: `${"long-address-".repeat(8)}@example.com` }), second: "Finished", time: "2 minutes ago" }),
    React.createElement(Row, { mark, name: React.createElement(SourceName, { value: "H-E-B · shop@example.com" }), second: "Finished", time: "2 minutes ago" }),
  ));
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, html, { width: 358, viewportWidth: 390 });
    try {
      const lines = await page.locator(".rr-source-name__part").filter({ hasText: address }).evaluateAll(parts => parts.map(part => {
        const range = document.createRange();
        range.selectNodeContents(part);
        return new Set(Array.from(range.getClientRects(), rect => rect.top)).size;
      }));
      assert.deepEqual(lines, [1, 1, 1, 1], "joined and standalone addresses each get one full line");
      const medium = page.locator(".rr-source-name__part").filter({ hasText: "long-inbox@example.com" });
      assert.equal(await medium.evaluate(part => {
        const range = document.createRange();
        range.selectNodeContents(part);
        return new Set(Array.from(range.getClientRects(), rect => rect.top)).size;
      }), 1, "a date leaves room for a medium-length address");
      assert.equal(await page.locator(".rr-g-row").filter({ hasText: "long-address-long-address-" }).evaluate(row => row.scrollWidth > row.clientWidth), false, "an exceptionally long address wraps without overflowing");
      const short = page.locator(".rr-g-row").filter({ hasText: "shop@example.com" });
      const name = await short.locator(".rr-g-row__text").boundingBox();
      const time = await short.locator(".rr-g-row__trail").boundingBox();
      assert.ok(name && time && time.x >= name.x + name.width, "a short address keeps its time beside the name");
    } finally { await page.close(); }
  } finally { await closeBrowser(browser); }
});
