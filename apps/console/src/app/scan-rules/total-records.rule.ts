// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, withoutComments, type ScanRule } from "../../lib/source-scan.ts";

export const rule: ScanRule = {
  rule: "total-records",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/operator-ui/src",
  ],
  exempt: {
    "reference-implementation/vendor/operator-ui/src/lib/total-records-label.ts": "Reads authoritative total record evidence.",
  },
  violations(source) {
    const code = withoutComments(source);
    const lines = code.split("\n");
    // A read that sits on the same line as its `total_records_state` is the home's own call shape: (value, state).
    const unguarded = (found: string) => !lines[Number(/^line (\d+)/u.exec(found)?.[1]) - 1]?.includes("total_records_state");
    return [
      ...matchLines(code, /\.\s*total_records\b|\[\s*["']total_records["']\s*\]/g).filter(unguarded),
      // Destructuring: a declaration, an assignment, or a function's own parameter, never an object written into a call.
      ...matchLines(code, /\b(?:const|let|var)\s*\{[^{};]*\btotal_records\b[^{};]*\}\s*(?::[^=;\n]+)?=(?!=)|\(\s*\{[^{};]*\btotal_records\b[^{};]*\}\s*(?::[^,)=]+)?\)\s*(?::[^=>{;]+)?(?:=>|\{)|\(\s*\{[^{};]*\btotal_records\b[^{};]*\}\s*=(?!=)/g).filter(unguarded),
    ];
  },
};
