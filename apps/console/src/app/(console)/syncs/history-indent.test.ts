// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Closing judge, round 6 (F28): detail lines sit under the source's name, not under its logo.
test("a history row's detail lines and next-step button are indented to the source name", () => {
  const src = readFileSync(new URL("./daily-syncs-view.tsx", import.meta.url), "utf8");
  // GRAMMAR.md 3: the lines and the button are what the row opened, under a row with a mark;
  // grammar.css starts that content where the name starts.
  assert.match(src, /mark=\{<ConnectorMark connectorId=\{row\.connector_id\}/);
  // round-5.md moves per-kind lines off history; the remaining action still uses Row children.
  assert.match(src, /\{action \? <div>\{action\}<\/div> : null\}/);
  const css = readFileSync(new URL("../../../styles/grammar.css", import.meta.url), "utf8");
  assert.match(css, /\.rr-g-row\[data-mark\] \+ \.rr-g-row__more \{\s*padding-left: calc\(var\(--row-mark\) \+ var\(--row-gap\)\);/);
});
