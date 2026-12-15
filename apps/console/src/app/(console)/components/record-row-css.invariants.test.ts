// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("shared record names clip to one desktop line or three phone lines", async () => {
  const css = await readFile(new URL("../../../styles/grammar.css", import.meta.url), "utf8");
  const base = css.match(/^\.rr-g-record-name \{([^}]+)\}\s*@media \(max-width: 600px\)/m)?.[1] ?? "";
  const phone = css.match(/\.rr-g-record-name \{[^}]+\}\s*@media \(max-width: 600px\)\s*\{\s*\.rr-g-record-name \{([^}]+)\}/)?.[1] ?? "";
  assert.match(base, /display:\s*-webkit-box;/);
  assert.match(base, /-webkit-box-orient:\s*vertical;/);
  assert.match(base, /-webkit-line-clamp:\s*1;/);
  assert.match(base, /overflow:\s*hidden;/);
  assert.match(base, /overflow-wrap:\s*break-word;/);
  assert.match(phone, /-webkit-line-clamp:\s*3;/);
  assert.doesNotMatch(phone, /overflow:\s*visible|text-overflow:\s*clip/);
});

test("narrow record rows without a time trail bound the money column and allow its contents to wrap", async () => {
  const css = await readFile(new URL("../../../styles/grammar.css", import.meta.url), "utf8");
  const narrowRecords = css.match(/\.rr-g-record-name \{[^}]*\}\s*@media \(max-width: 600px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(narrowRecords, /\.rr-g-row:has\(> \.rr-g-row__text \.rr-g-record-name\)\s*\{\s*grid-template-columns: minmax\(0, 1fr\) minmax\(0, 40%\)/);
  assert.match(narrowRecords, /\.rr-g-row\[data-mark\]:has\(> \.rr-g-row__text \.rr-g-record-name\)\s*\{\s*grid-template-columns: var\(--row-mark\) minmax\(0, 1fr\) minmax\(0, 40%\)/);
  assert.match(narrowRecords, /> \.rr-g-row__trail \.rr-g-row__time\s*\{[^}]*overflow-wrap: anywhere;[^}]*white-space: normal;/);
});

test("on a phone a record row with a time puts the words at full width and the time under them, on every page", async () => {
  const css = await readFile(new URL("../../../styles/grammar.css", import.meta.url), "utf8");
  const narrowRecords = css.match(/\.rr-g-record-name \{[^}]*\}\s*@media \(max-width: 600px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  const stacked = narrowRecords.slice(narrowRecords.indexOf(".rr-g-row:has(> .rr-g-row__text .rr-g-record-name):has(> .rr-g-row__trail .rr-g-row__time) {"));
  assert.match(stacked, /^\.rr-g-row:has\(> \.rr-g-row__text \.rr-g-record-name\):has\(> \.rr-g-row__trail \.rr-g-row__time\) \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(stacked, /& > \.rr-g-row__trail \{[^}]*grid-column: -2 \/ -1;[^}]*justify-content: start;/);
  assert.match(stacked, /& \.rr-g-row__time \{\s*text-align: start;/);
  // The stacked rule comes after the source-address rules, so it wins their equal-specificity ties.
  assert.ok(narrowRecords.lastIndexOf("[data-source-address]") < narrowRecords.indexOf(".rr-g-row:has(> .rr-g-row__text .rr-g-record-name):has(> .rr-g-row__trail .rr-g-row__time) {"));
});
