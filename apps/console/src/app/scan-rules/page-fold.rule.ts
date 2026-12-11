// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { join } from "node:path";
import { REPO_ROOT, type ScanRule } from "../../lib/source-scan.ts";
import { isTechnicalFile, nativeFolds, reachedRepoPaths } from "../(console)/components/grammar-source.ts";

// Nothing that matters is folded (GRAMMAR.md §7). A technical page may fold raw answers; nothing else
// draws a native `<details>`. The rule reads every file some page reaches.
export const rule: ScanRule = {
  ratchet: "shrink-only",
  rule: "page-fold",
  scope: reachedRepoPaths(),
  violations: (source, file) => (isTechnicalFile(join(REPO_ROOT, file)) ? [] : nativeFolds(source)),
};
