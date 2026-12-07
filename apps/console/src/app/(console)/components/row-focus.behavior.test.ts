// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { Row } from "./row.tsx";
import { Button } from "./button.tsx";
Object.assign(globalThis, { React });

test("keyboard focus identifies only the active row target", async () => {
  const browser = await launchBrowser();
  try {
    for (const width of [390, 1440]) {
      const html = renderToStaticMarkup(React.createElement(Row, {
        href: "/data-sources/account-1", name: "Work archive", second: "Updated recently",
        action: React.createElement(Button, { tone: "outlined" }, "Remove"),
      }));
      const page = await openShippedPage(browser, html, { width });
      try {
        await page.setViewportSize({ width, height: 180 });
        for (const expected of ["A", "BUTTON"]) {
          await page.keyboard.press("Tab");
          const focus = await page.evaluate(() => {
            const target = document.activeElement!;
            const targetStyle = getComputedStyle(target);
            const wrapper = document.querySelector(".rr-g-row--split")!;
            const overlay = getComputedStyle(wrapper, "::after");
            return {
              tag: target.tagName,
              ownRing: targetStyle.outlineStyle !== "none" && Number.parseFloat(targetStyle.outlineWidth) > 0,
              wrapperRing: overlay.content !== "none" && overlay.outlineStyle !== "none" && Number.parseFloat(overlay.outlineWidth) > 0,
            };
          });
          assert.equal(focus.tag, expected);
          assert.equal(focus.ownRing, true, `the focused ${expected} must show its own ring at ${width}px`);
          assert.equal(focus.wrapperRing, false, "focus must not enclose the other control");
        }
      } finally { await page.close(); }
    }
  } finally { await closeBrowser(browser); }
});
