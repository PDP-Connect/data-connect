// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";
import { PATTERNS, rawListItems, reachedRepoPaths } from "../(console)/components/grammar-source.ts";

// Structured lists use Row (GRAMMAR.md §3). Divided lists, tables and raw entity items break it.
// Literal prose and semantic wrappers around Row do not. Read every file a page reaches.
export const rule: ScanRule = {
  ratchet: "shrink-only",
  rule: "page-list-row",
  scope: reachedRepoPaths(),
  violations: (source) => [...matchLines(withoutComments(source), PATTERNS.listWithoutRow), ...rawListItems(source)],
};
