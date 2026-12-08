// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";
import { PATTERNS, reachedRepoPaths } from "../(console)/components/grammar-source.ts";

// A page does not set its own margins, padding, gaps or auto margins: the shapes do.
// The rule reads every file some page reaches.
export const rule: ScanRule = {
  ratchet: "shrink-only",
  rule: "page-spacing",
  scope: reachedRepoPaths(),
  violations: (source) => matchLines(withoutComments(source), PATTERNS.ownSpacing),
};
