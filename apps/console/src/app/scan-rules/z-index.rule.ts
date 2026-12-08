// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";

/**
 * Which layer sits on top (menu, sheet, dialog, toast) is named once, in the
 * `--z-*` variables in `reference-implementation/vendor/brand/styles/tokens/primitive.css`.
 * Code asks for a layer by name (`z-index: var(--z-menu)`, `z-(--z-menu)`),
 * never by number, so moving one layer cannot silently put it under another.
 */
const CSS_OR_STYLE = /\bz-?index\s*:\s*-?\d+/gi;
const TAILWIND = /(?<![\w-])-?z-(?:\d+|\[-?\d+\])(?![\w-])/g;

export const rule: ScanRule = {
  extensions: [".ts", ".tsx", ".css"],
  rule: "z-index",
  scope: ["apps/console/src", "reference-implementation/vendor/operator-ui/src", "reference-implementation/vendor/brand-react/src"],
  violations: (source) => {
    const code = withoutComments(source);
    return [...matchLines(code, CSS_OR_STYLE), ...matchLines(code, TAILWIND)];
  },
};
