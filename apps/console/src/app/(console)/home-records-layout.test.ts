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

test("a record preview stays clamped when its text mentions an address", async () => {
  const at = "2026-12-14T13:18:00Z";
  const preview = "Please check the details and let us know whether the date still works. ".repeat(5);
  const entry = {
    connectorId: "gmail", connectionId: "account-1", connectionDisplayName: "Gmail",
    stream: "messages", recordId: "draft", displayAt: at, emittedAt: at, displayIsSemantic: false,
  };
  const row = (title: string, body: string, account: string, author?: string) => React.createElement(RecordRow, {
    account, entry: { ...entry, preview: { kind: "titled", title, body, ...(author ? { author } : {}) } },
    language: "en-US", now: Date.parse(at), timeLabel: "Dec 14, 1:19 PM", zone: 0,
  });
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null,
    row("Plain preview", preview, "Gmail"),
    row("Email in preview", `Write to pickup@example.com. ${preview}`, "Gmail"),
    row("Named account", preview, "Gmail · account@example.com"),
    row("Sender address", preview, "Gmail", "sender@example.com"),
  ));
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, html, { width: 358, viewportWidth: 390 });
    try {
      const layout = await page.locator(".rr-g-row").evaluateAll(rows => rows.map(element => {
        const snippet = element.querySelector(".rr-g-record-second:not(.rr-g-record-second--source)");
        return {
          previewHeight: snippet?.getBoundingClientRect().height,
          timeLeft: element.querySelector(".rr-g-row__trail")?.getBoundingClientRect().left,
          addresses: Array.from(element.querySelectorAll("[data-source-address]"), address => address.textContent?.trim().replace(/ ·$/u, "")),
          clamp: snippet ? getComputedStyle(snippet).webkitLineClamp : undefined,
        };
      }));
      assert.ok(layout[0]?.previewHeight);
      assert.equal(layout[1]?.previewHeight, layout[0].previewHeight);
      assert.equal(layout[1]?.timeLeft, layout[0].timeLeft);
      assert.deepEqual(layout[1]?.addresses, []);
      assert.equal(layout[1]?.clamp, "2");
      assert.deepEqual(layout[2]?.addresses, ["account@example.com"]);
      assert.equal(layout[2]?.clamp, "2");
      assert.equal(layout[2]?.previewHeight, layout[0].previewHeight);
      assert.deepEqual(layout[3]?.addresses, ["sender@example.com"]);
    } finally { await page.close(); }
  } finally { await closeBrowser(browser); }
});
