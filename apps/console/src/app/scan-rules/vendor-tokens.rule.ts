// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";

/**
 * Component code paints with the design colours (`bg-muted`, `text-warning`,
 * `var(--status-danger-fg)`), never with a raw palette colour, a hex value or
 * an `oklch(` literal. A raw colour does not follow dark mode or a later change
 * to the palette. The values live in `brand/styles/tokens/primitive.css` and
 * `apps/console/src/styles/ink-carbon.css`; both are exempt as token files.
 */
const PALETTE_CLASS = /(?<![\w-])(?:bg|text|border|ring|fill|stroke)-(?:red|amber|yellow|green|emerald|blue|sky|gray|slate|zinc|neutral|stone)-\d{2,3}(?![\w-])/g;
const HEX = /(?<!href=["'`])(?<=["'`(:\s])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![\w-])/g;
const OKLCH = /(?<![\w-])oklch\(/g;

export const rule: ScanRule = {
  exempt: {
    "apps/console/src/app/(console)/explore/compiled-console-css.harness.ts": "test harness: `#123456` is a sentinel colour the harness looks for in compiled CSS, not painted UI",
    "apps/console/src/styles/grammar-tokens.css": "token file",
    "apps/console/src/styles/ink-carbon.css": "token file: the console's palette values",
  },
  extensions: [".ts", ".tsx", ".css"],
  rule: "vendor-tokens",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/vendor/brand-react/src",
    "reference-implementation/vendor/display/src",
  ],
  violations: (source) => {
    const code = withoutComments(source);
    return [...matchLines(code, PALETTE_CLASS), ...matchLines(code, HEX), ...matchLines(code, OKLCH)];
  },
};
