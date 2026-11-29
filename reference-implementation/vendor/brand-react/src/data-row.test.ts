// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Monogram } from "./data-row.tsx";

const MONOGRAM_CLASS = /class="pdpp-monogram"/;
const ARIA_HIDDEN_TRUE = /aria-hidden="true"/;
const CLAUDE_INITIALS_DATA = /data-initials="CL"/;
const CLAUDE_INITIALS_TEXT = />CL</;

test("Monogram renders decorative initials without polluting accessible labels", () => {
  const html = renderToStaticMarkup(createElement(Monogram, { name: "Claude" }));

  assert.match(html, MONOGRAM_CLASS);
  assert.match(html, ARIA_HIDDEN_TRUE);
  assert.match(html, CLAUDE_INITIALS_DATA);
  assert.doesNotMatch(html, CLAUDE_INITIALS_TEXT);
});

for (const [name, initials] of [["(Work) Gmail", "WG"], ["@tim", "TI"], ["  ", "?"], ["éa", "ÉA"], ["123 Main", "1M"], ["e\u0301a", "ÉA"], ["ßx", "ßX"], ["ﬃx", "ﬃX"], ["!!!", "?"], ["𐐨x", "𐐀X"]] as const) {
  test(`Monogram uses letters or digits from ${JSON.stringify(name)}`, () => {
    const html = renderToStaticMarkup(createElement(Monogram, { name }));
    assert.ok(html.includes(`data-initials="${initials}"`), html);
  });
}
