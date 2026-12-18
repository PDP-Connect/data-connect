// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mock, test } from "node:test";
import postcss from "postcss";
import { chromium } from "playwright-core";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { shippedConsoleCss } from "./compiled-console-css.harness.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });

// A kind's name in the facet list is never cut with an ellipsis: it wraps.
test("Explore facet names wrap instead of ending in an ellipsis", () => {
  const css = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  // The same rule keeps both the facet name container and its label from clipping.
  const rule = /\.explore-page \.rr-x-facet__name,\s*\.explore-page \.rr-x-facet__label\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(rule, /white-space:\s*normal/);
  assert.match(rule, /overflow:\s*visible/);
  assert.match(rule, /overflow-wrap:\s*anywhere/);
});

test("Explore source and account names each stay on one line with ellipsis", () => {
  const css = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  const identity = /\.rr-x-facet__identity > span,[^{]*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(identity, /white-space:\s*nowrap/);
  assert.match(identity, /overflow:\s*hidden/);
  assert.match(identity, /text-overflow:\s*ellipsis/);
  const account = /\.rr-x-facet__account\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.doesNotMatch(account, /white-space|overflow/);
  assert.match(css, /\.rr-x\.explore-page\s*\{\s*grid-template-columns:\s*clamp\(280px, 23vw, 320px\) minmax\(0, 1fr\)/);
  assert.match(css, /\.rr-x\.explore-page\.has-selection\s*\{\s*grid-template-columns:\s*250px minmax\(0, 1fr\)/);
  assert.match(css, /\.rr-x-facet-row\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(css, /\.rr-x-facet-not,\s*\.explore-page \.rr-x-source-disclosure\s*\{[^}]*flex:\s*0 0 auto/);
});

test("Explore disclosure marks are the app's chevron icon, not bare glyphs", () => {
  const src = readFileSync(new URL("./explore-canvas.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /[▸▾▶]/u);
  assert.match(src, /ChevronRight/);
  assert.match(src, /ChevronDown/);
});

const accountLabels = ".rr-x-facet__identity > span";
const sourceLabels = ".rr-x-facet__name--source > .rr-x-facet__label";
const unbroken = "UnbrokenSourceName".repeat(9);

async function realFacets() {
  const { ConnectionFacets } = await import("./explore-canvas.tsx");
  const connections = [
    { connectionId: "mail-1", connectorId: "gmail", displayName: "A long shared mailbox name · A long workplace account name with several words", streams: [] },
    { connectionId: "calendar-1", connectorId: "google_calendar", displayName: unbroken, streams: [] },
  ];
  const noop = () => undefined;
  const markup = renderToStaticMarkup(React.createElement(ConnectionFacets, {
    connections, connectorIcons: {}, groups: [], selected: [], excluded: [],
    onToggle: noop, onToggleExclude: noop, onToggleStream: noop, onToggleExcludeStream: noop,
  }));
  const routeCss = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  return { markup, css: (await shippedConsoleCss()) + "\n" + routeCss };
}

test("touchscreen wrapping rules cover both real facet label shapes", async () => {
  const { markup, css } = await realFacets();
  const dom = new JSDOM('<main class="explore-page">' + markup + '</main>');
  try {
    const labels = [...dom.window.document.querySelectorAll(`${accountLabels}, ${sourceLabels}`)];
    assert.equal(dom.window.document.querySelectorAll(accountLabels).length, 2);
    assert.equal(dom.window.document.querySelectorAll(sourceLabels).length, 1);
    const covered = new Set<Element>();
    postcss.parse(css).walkRules((rule) => {
      const parent = rule.parent;
      if (parent?.type !== "atrule" || parent.name !== "media" ||
        !/^\(\s*any-pointer\s*:\s*coarse\s*\)$/.test(parent.params)) return;
      const props = new Map(rule.nodes.flatMap((node) =>
        node.type === "decl" ? [[node.prop, node.value] as const] : []));
      if (props.get("white-space") !== "normal" ||
        props.get("overflow") !== "visible" ||
        props.get("text-overflow") !== "clip" ||
        props.get("overflow-wrap") !== "anywhere") return;
      for (const label of labels) {
        for (const selector of rule.selectors) {
          try {
            if (label.matches(selector)) covered.add(label);
          } catch {
            // Other route selectors can use features not implemented by this DOM engine.
          }
        }
      }
    });
    assert.equal(covered.size, labels.length, "any coarse pointer must wrap both actual label forms");
  } finally {
    dom.window.close();
  }
});

test("Explore touch labels compute as wrapping and an unbroken label stays in its column", async (t) => {
  const executablePath = process.env.SCENE_CHROMIUM || chromium.executablePath();
  if (!existsSync(executablePath)) {
    t.skip("Playwright Chromium executable unavailable in this test environment");
    return;
  }
  const { markup, css } = await realFacets();
  const browser = await chromium.launch({ executablePath });
  try {
    for (const touch of [true, false]) {
      const page = await browser.newPage({ hasTouch: touch, isMobile: touch, viewport: { width: 360, height: 700 } });
      try {
        await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>
          <main class="explore-page" style="inline-size: 164px; font: 14px/20px Arial">${markup}</main>`);
        const result = await page.evaluate(({ accountLabels, sourceLabels, unbroken }) => {
          const labels = [...document.querySelectorAll(`${accountLabels}, ${sourceLabels}`)];
          const word = labels.find((label) => label.textContent === unbroken);
          if (!word) throw new Error("The real source facet did not render the unbroken label");
          const range = document.createRange();
          range.selectNodeContents(word);
          const rects = [...range.getClientRects()];
          const bounds = word.getBoundingClientRect();
          return {
            coarse: matchMedia("(any-pointer: coarse)").matches,
            lines: new Set(rects.map((rect) => rect.top)).size,
            fits: rects.every((rect) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1),
            styles: labels.map(label => {
              const style = getComputedStyle(label);
              return { overflowWrap: style.overflowWrap, textOverflow: style.textOverflow, whiteSpace: style.whiteSpace };
            }),
          };
        }, { accountLabels, sourceLabels, unbroken });
        assert.equal(result.coarse, touch);
        assert.equal(result.styles.length, 3);
        for (const style of result.styles) {
          assert.equal(style.whiteSpace, touch ? "normal" : "nowrap");
          assert.equal(style.textOverflow, touch ? "clip" : "ellipsis");
          if (touch) assert.equal(style.overflowWrap, "anywhere");
        }
        if (touch) {
          assert.ok(result.lines > 1, "a long unbroken name occupies multiple lines");
          assert.ok(result.fits, "every text fragment fits inside the real label column");
        } else {
          assert.equal(result.lines, 1);
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});
