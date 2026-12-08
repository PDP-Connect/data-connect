// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";
import { PATTERNS, rawListItems, reachedRepoPaths } from "../(console)/components/grammar-source.ts";

// Every list uses Row (GRAMMAR.md §3). A divided list, a table or a raw list item breaks it; an `li`
// that holds a Row is only the semantic wrapper. The rule reads every file some page reaches.
export const rule: ScanRule = {
  ratchet: "shrink-only",
  rule: "page-list-row",
  scope: reachedRepoPaths(),
  violations: (source) => [...matchLines(withoutComments(source), PATTERNS.listWithoutRow), ...rawListItems(source)],
};
