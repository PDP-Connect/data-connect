// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { join, relative } from "node:path";
import { REPO_ROOT, type ScanRule } from "../../lib/source-scan.ts";
import { APP, pageFilledButtons, pageRepoPaths } from "../(console)/components/grammar-source.ts";

// A screen has one primary action (GRAMMAR.md §3). The rule reads each page and counts the filled
// buttons it shows at once, the files it reaches included.
export const rule: ScanRule = {
  rule: "page-filled-buttons",
  scope: pageRepoPaths(),
  violations(_source, file) {
    const filled = pageFilledButtons(relative(APP, join(REPO_ROOT, file)));
    return filled > 1 ? [`${filled} filled buttons on one screen`] : [];
  },
};
