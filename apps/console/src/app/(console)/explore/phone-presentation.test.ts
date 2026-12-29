// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordBodyText } from "../components/record-body-text.tsx";
import { closeBrowser, launchBrowser, openShippedPage } from "./compiled-console-css.harness.ts";

Object.assign(globalThis, { React });

test("a wide date leaves both controls reachable and each message follows its own text direction", async () => {
  const extraCss = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  const html = `<div class="explore-page"><div class="rr-x-searchrow__controls">
    <div class="rr-x-datechip"><div class="rr-x-datechip__chip is-active">
      <button class="rr-x-datechip__trigger"><span class="rr-x-datechip__phrase" style="font-size: 24px">September 2025 – September 2026</span></button>
      <button class="rr-x-datechip__x" aria-label="Clear date filter">✕</button>
    </div></div>
    <button class="rr-x-toolbar-button">Data sources</button>
  </div></div>`;
  const bodies = [false, true].map((markdown) =>
    renderToStaticMarkup(React.createElement(RecordBodyText, { markdown, text: "مرحبا بالعالم" }))
  ).join("");
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, html + bodies, { extraCss, viewportWidth: 360, width: 320 });
    const layout = await page.evaluate(() => {
      const controls = document.querySelector(".rr-x-searchrow__controls")!;
      const clear = document.querySelector(".rr-x-datechip__x")!.getBoundingClientRect();
      const sources = document.querySelector(".rr-x-toolbar-button")!.getBoundingClientRect();
      return {
        fits: controls.scrollWidth <= controls.clientWidth,
        separate: sources.top >= clear.bottom,
        touch: clear.width >= 44 && clear.height >= 44,
        directions: [...document.querySelectorAll(".rr-g-record-text")].map((el) => getComputedStyle(el).direction),
      };
    });
    assert.deepEqual(layout, { fits: true, separate: true, touch: true, directions: ["rtl", "rtl"] });
  } finally {
    await closeBrowser(browser);
  }
});
