// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import postcss from "postcss";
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

test("real Explore account names wrap only on touch under the compiled Console CSS", async () => {
  const { ConnectionFacets } = await import("./explore-canvas.tsx");
  const displayName = "A long shared mailbox name that has several words · A long workplace account name with several words";
  const connection = { connectionId: "mail-1", connectorId: "gmail", displayName, streams: [] };
  const noop = () => undefined;
  const markup = renderToStaticMarkup(React.createElement(ConnectionFacets, {
    connections: [connection], connectorIcons: {}, groups: [], selected: [], excluded: [],
    onToggle: noop, onToggleExclude: noop, onToggleStream: noop, onToggleExcludeStream: noop,
  }));
  // Next loads the plain route-local CSS alongside the compiled global sheet.
  const routeCss = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  const shipped = (await shippedConsoleCss()) + "\n" + routeCss;
  const stripped = postcss.parse(shipped);
  let removed = 0;
  stripped.walkRules((rule) => {
    const parent = rule.parent;
    if (parent?.type === "atrule" && parent.name === "media" &&
      /\(\s*hover\s*:\s*none\s*\)/.test(parent.params) && /\(\s*pointer\s*:\s*coarse\s*\)/.test(parent.params) &&
      /\.rr-x-facet__identity\s*>\s*span/.test(rule.selector)) {
      rule.remove();
      removed++;
    }
  });
  assert.ok(removed > 0, "the compiled touch-only selector is present under the hover gate");
  const dom = new JSDOM('<main class="explore-page">' + markup + '</main>');
  try {
    const labels = [...dom.window.document.querySelectorAll(".rr-x-facet__identity > span")];
    assert.equal(labels.length, 2);
    const ruleFillsLabels = (css: string) => {
      const covered = new Set<Element>();
      postcss.parse(css).walkRules((rule) => {
        const parent = rule.parent;
        if (parent?.type !== "atrule" || parent.name !== "media" ||
          !/\(\s*hover\s*:\s*none\s*\)/.test(parent.params) ||
          !/\(\s*pointer\s*:\s*coarse\s*\)/.test(parent.params)) return;
        const cssDeclarations = new Map(rule.nodes.flatMap((node) =>
          node.type === "decl" ? [[node.prop, node.value] as const] : []));
        if (cssDeclarations.get("white-space") !== "normal" ||
          cssDeclarations.get("overflow") !== "visible" ||
          cssDeclarations.get("text-overflow") !== "clip" ||
          cssDeclarations.get("overflow-wrap") !== "anywhere") return;
        for (const label of labels) {
          for (const selector of rule.selectors) {
            try {
              if (label.matches(selector)) covered.add(label);
            } catch {
              // Other rules can contain selectors the DOM test engine does not implement.
            }
          }
        }
      });
      assert.equal(covered.size, labels.length, "the touch-only wrapping rule must match both actual name spans");
    };
    ruleFillsLabels(shipped);
    assert.throws(() => ruleFillsLabels(stripped.toString()), /touch-only wrapping rule must match/);
  } finally {
    dom.window.close();
  }
});
