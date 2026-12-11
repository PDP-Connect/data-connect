// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ScanRule } from "../../lib/source-scan.ts";
import { copyPhraseViolations } from "./copy-phrase.ts";

/** "not copied", "has not been copied", "could not be copied", "couldn't be copied", "did not copy", "didn't copy". */
const NOT_COPIED =
  /\b(?:(?:not|never)\s+(?:yet\s+)?(?:been\s+|be\s+)?copied|(?:could|did|does|do|can|will|would)(?:\s+not|n['’]t)\s+(?:be\s+)?copy|(?:could|can)not\s+(?:be\s+)?copied|(?:couldn|wasn|weren)['’]t\s+(?:be\s+)?copied)\b/iu;

export const rule: ScanRule = {
  rule: "not-copied",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/display/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/server/routes",
    "reference-implementation/server/web-push-notifications.ts",
  ],
  exempt: {
    "apps/console/src/app/(console)/lib/not-copied-words.ts": "One home for what did not copy: the count, the reason and the date.",
    // Each of these says a copy to the person's clipboard failed, which is not about a sync.
    "apps/console/src/app/(console)/settings/copy-text.ts": "A failed copy to the clipboard.",
    "apps/console/src/app/(console)/settings/recovery-key-setting.tsx": "A failed copy to the clipboard.",
    "apps/console/src/app/(console)/sources/add/connect-copy.ts": "A failed copy to the clipboard.",
    "apps/console/src/components/copy-report-button.tsx": "A failed copy to the clipboard.",
  },
  violations(source, file) {
    return copyPhraseViolations(source, file, NOT_COPIED);
  },
};
