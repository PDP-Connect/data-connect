// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NewRecords } from "./components/views/new-records.tsx";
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
