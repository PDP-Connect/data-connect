// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Exclude is drawn for the row you point at or reach by keyboard, where it is on, and always without hover", async () => {
  const css = await readFile(new URL("./explore-page.css", import.meta.url), "utf8");
  const start = css.indexOf("@media (hover: hover) and (pointer: fine) {\n  .explore-page .rr-x-facet-not:not(.is-on)");
  assert.ok(start >= 0, "it is hidden only where the device can hover, and never where it is on");
  const block = css.slice(start, css.indexOf("\n}\n", start));
  assert.match(block, /opacity: 0;/);
  assert.match(block, /\.rr-x-facet-row:is\(:hover, :focus-within\) \.rr-x-facet-not \{\s*opacity: 1;/);
  // Opacity keeps the keyboard path. Out of the flow, the hidden control takes no room and moves nothing.
  assert.doesNotMatch(block, /display|visibility/);
  assert.match(block, /\.rr-x-facet-not:not\(\.is-on\) \{\s*position: absolute;/);
  assert.match(block, /:has\(\.rr-x-source-disclosure\)[^{]*\{\s*inset-inline-end: var\(--button-regular\);/, "the arrow stays clear");
});
