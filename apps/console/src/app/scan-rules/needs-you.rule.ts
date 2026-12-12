// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ScanRule } from "../../lib/source-scan.ts";
import { copyPhraseViolations } from "./copy-phrase.ts";

export const rule: ScanRule = {
  rule: "needs-you",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/display/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/server/routes",
    "reference-implementation/server/web-push-notifications.ts",
  ],
  exempt: {
    "reference-implementation/vendor/display/src/identity/standing-words.ts": "One home for the approved attention phrase.",
  },
  violations(source, file) {
    return [
      ...copyPhraseViolations(source, file, /\bneeds\s+(?:you|your\s+action)\b/iu),
      // American spelling in person-facing text: British "-ise" verb forms
      // (recognise/organise/authorise and their endings) and "-our" forms
      // (colour/behaviour and kin). copyPhraseViolations reads string and JSX
      // text only, so identifiers and comments never count.
      ...copyPhraseViolations(
        source,
        file,
        /\b(?:un)?(?:recognis|organis|authoris|utilis|practis)(?:e|es|ed|ing|ation|ations)?\b|\b(?:colour|behaviour|favour|honour|labour|neighbour)(?:s|ed|ing|able|ably)?\b/iu,
      ),
    ];
  },
};
