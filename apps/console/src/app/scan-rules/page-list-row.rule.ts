// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";
import { PATTERNS, rawListItems, reachedRepoPaths } from "../(console)/components/grammar-source.ts";

// Setup instructions are authored sentences (assistant-instructions.ts), not assistant or grant
// entities. Keep the native ordered list's markers and layout. Exempt only this exact item shape
// in this exact file: a different or duplicate block must be reviewed normally.
const CONNECT_SETUP_PROSE_FILE = "apps/console/src/app/(console)/connect/connect-page.tsx";
const CONNECT_SETUP_PROSE = [
  "<ol className=\"rr-g-steps\">",
  "{assistant.steps.map((step) => (",
  "<li key={step}>{step.replace(\"address above\", \"address below\")}</li>",
  "))}",
  "</ol>",
] as const;

function connectSetupProseItem(source: string, file: string): string | undefined {
  if (file !== CONNECT_SETUP_PROSE_FILE) return undefined;
  const lines = source.split(/\r?\n/u).map((line) => line.trim());
  let item: string | undefined;
  for (let start = 0; start <= lines.length - CONNECT_SETUP_PROSE.length; start += 1) {
    if (!CONNECT_SETUP_PROSE.every((line, offset) => lines[start + offset] === line)) continue;
    if (item !== undefined) return undefined;
    item = `line ${start + 3}: <li> without Row`;
  }
  return item;
}

// Structured lists use Row (GRAMMAR.md §3). Divided lists, tables and raw entity items break it.
// Literal prose and semantic wrappers around Row do not. Read every file a page reaches.
export const rule: ScanRule = {
  ratchet: "shrink-only",
  rule: "page-list-row",
  scope: reachedRepoPaths(),
  violations(source, file) {
    const proseItem = connectSetupProseItem(source, file);
    return [
      ...matchLines(withoutComments(source), PATTERNS.listWithoutRow),
      ...rawListItems(source).filter((finding) => finding !== proseItem),
    ];
  },
};
