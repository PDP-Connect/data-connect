// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createElement } from "react";
import * as React from "react";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectorMark, isSingleColorConnectorIcon } from "./connector-mark.tsx";

Object.assign(globalThis, { React });

// Brief decision 5: single-colour marks must use the text-colour mask in both themes.
test("single-colour SVG marks are masked while multi-colour marks stay full colour", () => {
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg><path fill="#fff" d="M0 0"/></svg>' }), true);
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg><path fill="#fff"/><path fill="#111"/></svg>' }), false);
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg><path fill="#fff"/><path d="M0 0"/></svg>' }), false);
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg><g fill="#fff"><path d="M0 0"/></g></svg>' }), true);
  // Brief decision 5: resolve inherited fill and stroke before deciding whether a mark has one colour.
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg fill="#fff"><g><path fill="inherit"/><circle fill="unset"/></g></svg>' }), true);
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg stroke="#fff"><g><path fill="none" stroke="inherit"/></g></svg>' }), true);
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg fill="#fff"><path fill="inherit"/><path fill="#111"/></svg>' }), false);
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg><path style="fill:#fff"/></svg>' }), false);
  assert.equal(isSingleColorConnectorIcon({ kind: "inline_svg", svg: '<svg><path fill="url(#paint)"/></svg>' }), false);
  assert.equal(isSingleColorConnectorIcon(null), false);
  const whiteMark = renderToStaticMarkup(createElement(ConnectorMark, {
    connectorId: "mask-test",
    icon: { kind: "inline_svg", svg: '<svg viewBox="0 0 10 10"><path fill="#fff" d="M0 0h10v10H0z"/></svg>' },
    name: "Mask test",
  }));
  assert.match(whiteMark, /mask-image:/);
  assert.match(whiteMark, /bg-foreground/);
  const colorMark = renderToStaticMarkup(createElement(ConnectorMark, {
    connectorId: "color-test",
    icon: { kind: "inline_svg", svg: '<svg viewBox="0 0 10 10"><path fill="#fff"/><path fill="#111"/></svg>' },
    name: "Color test",
  }));
  assert.doesNotMatch(colorMark, /mask-image:/);
  assert.match(colorMark, /<svg/);

  // Brand tiles keep their declared background even when the glyph itself has one colour.
  const tiledMark = renderToStaticMarkup(createElement(ConnectorMark, {
    connectorId: "tiled-mask-test",
    icon: { backgroundColor: "#FF9900", kind: "inline_svg", svg: '<svg viewBox="0 0 10 10"><path fill="#fff" d="M0 0h10v10H0z"/></svg>' },
    name: "Tiled mask test",
  }));
  assert.doesNotMatch(tiledMark, /mask-image:/);
  assert.match(tiledMark, /pdpp-connector-icon--branded/);
  assert.match(tiledMark, /background-color:#FF9900/i);
  assert.match(tiledMark, /fill="#fff"/i);
});

test("Explore, Sync history and App Access share the same dark letter tile", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of ["../explore/explore-canvas.tsx", "../syncs/daily-syncs-view.tsx", "../apps/[grantId]/app-page.tsx"]) {
    assert.match(readFileSync(new URL(file, import.meta.url), "utf8"), /<ConnectorMark\b/, file);
  }
  const base = renderToStaticMarkup(createElement(ConnectorMark, { connectorId: "no-catalogue-probe", name: "Readwise" }));
  const supplied = renderToStaticMarkup(createElement(ConnectorMark, { connectorId: "no-catalogue-probe", name: "Readwise", icon: { kind: "letter-tile", backgroundColor: "#222222" } }));
  assert.match(base, /pdpp-connector-icon--letter/);
  assert.match(supplied, /pdpp-connector-icon--letter/);
  // The dark surface ignores the optional tile colour, so a page that loaded the manifest and one that did not look the same.
  const css = readFileSync(new URL("../../../../../../reference-implementation/vendor/brand-react/src/connector-icon.css", import.meta.url), "utf8");
  assert.match(css, /\[data-theme="dark"\] \.pdpp-connector-icon--letter \{\s*background-color: var\(--muted-foreground\);/);
});

test("a letter tile passes its brand colour to the shared theme rule", () => {
  const tile = renderToStaticMarkup(createElement(ConnectorMark, {
    connectorId: "letter-test",
    icon: { kind: "letter-tile", backgroundColor: "#222222" },
    name: "Readwise",
  }));
  assert.match(tile, /pdpp-connector-icon--letter/);
  assert.match(tile, /--connector-letter-brand:#222222/);
  assert.match(tile, />R<\/span>/);
});

test("one connector tile distinguishes the subject from a compact list", () => {
  const subject = renderToStaticMarkup(createElement(ConnectorMark, { connectorId: "tile-test", name: "Subject", tileSize: "subject" }));
  const list = renderToStaticMarkup(createElement(ConnectorMark, { connectorId: "tile-test", name: "List" }));
  assert.match(subject, /pdpp-connector-icon--subject/);
  assert.match(list, /pdpp-connector-icon--list/);
});

test("a mark whose artwork reaches its edge is drawn whole, not cut by the mark's own box", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../../../../../../reference-implementation/vendor/brand-react/src/connector-icon.css", import.meta.url), "utf8");
  const rule = /\.pdpp-connector-icon > svg \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(rule, /overflow:\s*visible/);
});
