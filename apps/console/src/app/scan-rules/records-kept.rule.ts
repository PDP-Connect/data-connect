// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ScanRule } from "../../lib/source-scan.ts";
import { copyPhraseViolations } from "./copy-phrase.ts";

export const rule: ScanRule = {
  rule: "records-kept",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/display/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/server/routes",
    "reference-implementation/server/web-push-notifications.ts",
  ],
  exempt: {
    "reference-implementation/vendor/display/src/identity/standing-words.ts": "One home for the approved kept-records promise.",
  },
  violations(source, file) {
    return copyPhraseViolations(source, file, /\brecords(?:\s*,[^.!?]*)?\s+(?:are\s+kept|stay\b(?!\s+here\b))/iu);
  },
};
