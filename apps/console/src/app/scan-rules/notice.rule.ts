// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";

// Exactly a 3px inset left shadow, not button bevels or general shadows. Also
// catch the bordered notice boxes (neutral and destructive edge), not the
// coloured timeline/event/source rows.
const INSET_EDGE = /(?:^|[\s"'\x60])shadow-\[inset_3px_0_0_0_[^\s"'\x60\]]+\](?=$|[\s"'\x60])/gmu;
const BORDER_EDGE = /\bborder-l-4\s+border-l-(?:border|destructive\/\d+)(?=$|[\s"'\x60])/gmu;

export const rule: ScanRule = {
  rule: "notice",
  scope: ["apps/console/src", "reference-implementation/vendor/operator-ui/src"],
  violations(source) {
    const code = withoutComments(source);
    return [...matchLines(code, INSET_EDGE), ...matchLines(code, BORDER_EDGE)];
  },
  exempt: { "apps/console/src/app/(console)/components/notice.tsx": "Home for left-edged notice markup." },
};
