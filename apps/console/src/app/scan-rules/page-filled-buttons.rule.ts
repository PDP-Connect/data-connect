// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { join, relative } from "node:path";
import { REPO_ROOT, type ScanRule } from "../../lib/source-scan.ts";
import { APP, pageFilledButtons, pageRepoPaths } from "../(console)/components/grammar-source.ts";

// A screen has one primary action (GRAMMAR.md §3). The rule reads each page and counts the filled
// buttons it shows at once, the files it reaches included.
export const rule: ScanRule = {
  ratchet: "shrink-only",
  rule: "page-filled-buttons",
  scope: pageRepoPaths(),
  violations(_source, file) {
    const filled = pageFilledButtons(relative(APP, join(REPO_ROOT, file)));
    // One break for each button past the first, so a page that adds a third button grows.
    return Array.from({ length: Math.max(0, filled - 1) }, () => `a filled button past the first (${filled} on one screen)`);
  },
};
