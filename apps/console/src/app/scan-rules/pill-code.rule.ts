// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";

// The qualified forms catch comparisons with constants too; don't mistake an
// unrelated menu/item label compared with an unrelated value for this contract.
const PILL_LABEL = String.raw`\b\w*(?:[Pp]ill|[Vv]erdict)(?:\?\.|\.)label\b`;
const LABEL_MEMBER = new RegExp(
  String.raw`(?:\bswitch\s*\([^\n)]*${PILL_LABEL}\s*\)|${PILL_LABEL}\s*(?:===|!==)|(?:===|!==)\s*\w*(?:(?:\?\.|\.)\w+)*?(?:\?\.|\.)?${PILL_LABEL})`,
  "gu",
);

// Also find direct/reversed comparisons copied from the exact shipped labels,
// even after the label is passed to another helper or assigned to a local.
const LABELS = [
  "Archived",
  "Can't collect",
  "Checking",
  "Collected, not independently checked",
  "Healthy",
  "Import complete",
  "Missing data",
  "Missing optional data",
  "Some records stuck",
  "Needs refresh",
  "Not measured",
  "Expired while waiting for you",
  "Setup never completed",
  "Syncing",
];
const ESCAPE_REGEX = /[.*+?^${}()|[\]\\]/gu;
const WORDS = LABELS.map((label) => label.replace(ESCAPE_REGEX, "\\$&").replaceAll("'", "\\\\?'")).join("|");
const COPIED_LABEL = new RegExp(
  String.raw`(?:===|!==)[ \t\r\n]*(["'\x60])(?:${WORDS})\1|(["'\x60])(?:${WORDS})\2[ \t\r\n]*(?:===|!==)`,
  "gu",
);

export const rule: ScanRule = {
  rule: "pill-code",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/display/src",
    "reference-implementation/vendor/operator-ui/src",
  ],
  violations(source) {
    const code = withoutComments(source);
    const qualified = matchLines(code, LABEL_MEMBER);
    const qualifiedLines = new Set(qualified.map((match) => match.split(":")[0]));
    return [...qualified, ...matchLines(code, COPIED_LABEL).filter((match) => !qualifiedLines.has(match.split(":")[0]))];
  },
  exempt: { "reference-implementation/runtime/rendered-verdict.ts": "Owns the stable codes and their user-facing labels." },
};
