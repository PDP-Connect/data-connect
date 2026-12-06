// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("narrow record rows bound the money/time column and allow its contents to wrap", async () => {
  const css = await readFile(new URL("../../../styles/grammar.css", import.meta.url), "utf8");
  const narrowRecords = css.match(/\.rr-g-record-name \{[^}]*\}\s*@media \(max-width: 600px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(narrowRecords, /\.rr-g-row:has\(> \.rr-g-row__text \.rr-g-record-name\)\s*\{\s*grid-template-columns: minmax\(0, 1fr\) fit-content\(40%\)/);
  assert.match(narrowRecords, /\.rr-g-row\[data-mark\]:has\(> \.rr-g-row__text \.rr-g-record-name\)\s*\{\s*grid-template-columns: var\(--row-mark\) minmax\(0, 1fr\) fit-content\(40%\)/);
  assert.match(narrowRecords, /> \.rr-g-row__trail \.rr-g-row__time\s*\{[^}]*overflow-wrap: anywhere;[^}]*white-space: normal;/);
});
