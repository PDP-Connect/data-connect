// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, withoutComments, type ScanRule } from "../../lib/source-scan.ts";

export const rule: ScanRule = {
  rule: "counts",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/display/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/server/routes",
    "reference-implementation/server/web-push-notifications.ts",
  ],
  exempt: {
    "reference-implementation/vendor/display/src/text/plain-words.ts": "One writer of localized counts and lists.",
  },
  violations(source) {
    const code = withoutComments(source);
    return [
      ...matchLines(code, /(?<!\b(?:index|idx|i|j)\s*)(?:===\s*1|!==\s*1|>\s*1|<\s*2)\s*\?(?!\s*(?:(?:null|undefined|true|false|-?\d)\b|["'\x60]\/))\s*(?:(?:"[^"\n]*[A-Za-z][^"\n]*"|'[^'\n]*[A-Za-z][^'\n]*'|\x60[^\x60]*[A-Za-z][^\x60]*\x60)|[^:;\n]+:\s*(?:"[^"\n]*[A-Za-z][^"\n]*"|'[^'\n]*[A-Za-z][^'\n]*'|\x60[^\x60]*[A-Za-z][^\x60]*\x60))/g),
      ...matchLines(code, /(?<!(?:[Dd]ate|[Tt]ime|[Tt]imestamp|[Aa]t|_at|Date\([^()]*\))\s*)\.\s*toLocaleString\s*\(\s*(?:["'][a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*["']|(?:[\w$]+\.)*(?:[\w$]*(?:Lang|Language|Locale|Locales)|lang|language|locale|locales))?\s*\)/g),
      ...matchLines(code, /\bnew\s+Intl\.(?:NumberFormat(?![^)]{0,200}\bstyle\s*:)|ListFormat|PluralRules)\s*\(/g),
      ...matchLines(code, /\.\s*join\s*\(\s*["'],\s*["']\s*\)[^\n;]*(?:\band\s+|\bor\s+)/g),
      ...matchLines(code, /\.\s*pop\s*\(\s*\)[\s\S]{0,180}?(?:\x60[^\x60]*\s(?:and|or)\s[^\x60]*\x60|["']\s+(?:and|or)\s+["'])/g),
    ];
  },
};
