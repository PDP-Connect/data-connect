// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { Button } from "./button.tsx";
import { Row } from "./row.tsx";
Object.assign(globalThis, { React });

const variants = {
  link: { href: "/data-sources/account-1" },
  button: { onClick: () => undefined },
};

test("a row's primary control and its separate action both stay whole and pressable on a phone", async () => {
  const browser = await launchBrowser();
  try {
    for (const [variant, press] of Object.entries(variants)) {
      const html = renderToStaticMarkup(React.createElement(Row, {
        ...press, name: "Work archive with a fairly long account name", second: "Updated recently",
        action: React.createElement(Button, { tone: "outlined" }, "Remove"),
      }));
      const page = await openShippedPage(browser, html, { width: 390 });
      try {
        await page.setViewportSize({ width: 390, height: 844 });
        // A string, not a function: the test runner's transform injects helpers a page cannot resolve.
        const layout = await page.evaluate(`(() => {
          const split = document.querySelector(".rr-g-row--split");
          const primary = split.querySelector("a, button");
          const action = split.querySelector(".rr-g-row__action button, .rr-g-row__action a");
          const rect = (el) => el.getBoundingClientRect();
          const hit = (el) => {
            const r = rect(el);
            const found = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return found === el || el.contains(found);
          };
          return {
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
            actionInView: rect(action).left >= 0 && rect(action).right <= window.innerWidth,
            gapBeforeAction: rect(action).left - rect(primary).right > 0.5,
            actionHit: hit(action),
            primaryHit: hit(primary),
          };
        })()`);
        assert.deepEqual(layout, { overflowX: false, actionInView: true, gapBeforeAction: true, actionHit: true, primaryHit: true }, `${variant} row at 390px`);
      } finally { await page.close(); }
    }
  } finally { await closeBrowser(browser); }
});
