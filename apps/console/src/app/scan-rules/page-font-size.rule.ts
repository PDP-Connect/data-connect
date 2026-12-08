// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";
import { PATTERNS, reachedRepoPaths } from "../(console)/components/grammar-source.ts";

// A page does not size its own type: it uses the text components and the shapes' type scale.
// The rule reads every file some page reaches.
export const rule: ScanRule = {
  ratchet: "shrink-only",
  rule: "page-font-size",
  scope: reachedRepoPaths(),
  violations: (source) => matchLines(withoutComments(source), PATTERNS.ownFontSize),
};
