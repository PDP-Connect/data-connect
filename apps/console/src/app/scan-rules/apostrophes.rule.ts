// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ScanRule } from "../../lib/source-scan.ts";
import { copyLiteralsIn, EXPRESSION_MARK, isSampleFile } from "./copy-literals.ts";

/**
 * One apostrophe style in words for people: the curly one (’). A straight one inside a word ("Couldn't",
 * "DataConnect's", "${name}'s") in a string, a template or JSX text fails the scan.
 *
 * Only an apostrophe between a letter (or a template value) and a letter is read as an apostrophe. A quote
 * around a raw value ('abc'), a CSS or SQL quote and a code string have a space, a symbol or a bracket on
 * one side, so they pass. Test files, sample-data files (`demo`, `practice`, `fixture`, `story`, `scene`),
 * program data in comments, regex literals and type positions are never read: only strings, templates and
 * JSX text are, and a data table of authored connector copy lives in the manifest, outside this scope.
 */

const SCOPE = [
  "apps/console/src",
  "reference-implementation/vendor/operator-ui/src",
  "reference-implementation/vendor/display/src",
];

const STRAIGHT_APOSTROPHE_IN_WORD = new RegExp(`[\\p{L}${EXPRESSION_MARK}]'\\p{L}`, "u");

function straightApostrophes(source: string, file: string): string[] {
  if (isSampleFile(file)) return [];
  const reported = new Set<string>();
  const found: string[] = [];
  for (const { staticText, line } of copyLiteralsIn(source, file)) {
    const match = STRAIGHT_APOSTROPHE_IN_WORD.exec(staticText);
    if (!match) continue;
    const at = match.index;
    const snippet = staticText.slice(Math.max(0, at - 20), at + 24).replace(/\s+/gu, " ").replaceAll(EXPRESSION_MARK, "${…}").trim();
    const entry = `line ${line}: "${snippet}" (use ’)`;
    if (!reported.has(entry)) {
      reported.add(entry);
      found.push(entry);
    }
  }
  return found;
}

export const rule: ScanRule = {
  rule: "apostrophes",
  scope: SCOPE,
  violations: straightApostrophes,
  exempt: {
    "apps/console/src/lib/source-scan.ts": "a test title in the scanner itself, never shown on a screen",
    "apps/console/src/lib/ask/harness/harness.ts": "the system prompt, written for the model and never shown to a person",
    "apps/console/src/lib/ask/harness/tool-set.ts": "a tool result for the model to read, never shown to a person",
  },
};
