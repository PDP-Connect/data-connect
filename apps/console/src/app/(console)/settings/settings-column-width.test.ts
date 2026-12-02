// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// On a 390 px phone the main is 380 px. A grid with no column template gets one
// automatic column that grows to its widest child's minimum (389 px), so the
// header and sections ran past the right edge. The column must be a shrinkable track.
// GRAMMAR.md 1: the page kind owns the column now, so the track is checked where it is drawn.
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const grammar = readFileSync(new URL("../../../styles/grammar.css", import.meta.url), "utf8");
const rule = (selector: string) => new RegExp(`^${selector.replace(/[.]/g, "\\.")} \\{([^}]*)\\}`, "m").exec(grammar)?.[1] ?? "";

test("the Settings column is a shrinkable single track", () => {
	assert.match(source, /<ListPage\b/);
	assert.match(rule(".rr-g-page"), /grid-template-columns: minmax\(0, 1fr\)/);
	assert.match(rule(".rr-g-page__body"), /grid-template-columns: minmax\(0, 1fr\)/);
	assert.match(rule(".rr-g-group__body"), /grid-template-columns: minmax\(0, 1fr\)/);
});

test("no fixed or minimum width on the Settings column", () => {
	assert.doesNotMatch(source, /className="/);
	assert.doesNotMatch(rule(".rr-g-page"), /^\s*(?:min-)?width: (?!100%|0)/m);
});

// The shared button is `whitespace-nowrap shrink-0`. Inside the pairing row's own grid, a
// long label then set that grid's column to the label's full width (389 px at 390).
// The toggle is a Row now: its name sits in a shrinkable track and wraps.
test("the pairing toggle can wrap its long label on a phone", () => {
	const pairing = readFileSync(new URL("./desktop-pairing-setting.tsx", import.meta.url), "utf8");
	assert.match(pairing, /<Row expanded=\{expanded\}[^>]*name="Connect a DataConnect app on another computer"/);
	assert.match(rule(".rr-g-row"), /grid-template-columns: minmax\(0, 1fr\) auto;/);
	assert.match(rule(".rr-g-row__text"), /min-width: 0;/);
	assert.match(rule(".rr-g-row__name"), /overflow-wrap: anywhere/);
});
