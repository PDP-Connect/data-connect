// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { matchLines, type ScanRule, withoutComments } from "../../lib/source-scan.ts";

/**
 * The widths where a layout switches are named once, in
 * `reference-implementation/vendor/brand/styles/tokens/breakpoints.json`. The
 * Tailwind variants `sm:` `md:` `lg:` `xl:` are those names (640, 768, 1024 and
 * 1280px, the Tailwind defaults, which nothing here overrides). A media query,
 * a container query, a `matchMedia` string or an arbitrary variant that spells
 * a raw width breaks the rule; `theme(--breakpoint-<name>)` and the named
 * variants do not.
 */
const WIDTH_QUERY = /\(\s*(?:min|max)-width\s*:\s*[\d.]+\s*(?:px|rem|em)\s*\)/g;
const RANGE_QUERY = /\(\s*width\s*(?:<=|>=|<|>)\s*[\d.]+\s*(?:px|rem|em)\s*\)/g;
const ARBITRARY_VARIANT = /(?<![\w-])@?(?:min|max)-\[[\d.]+(?:px|rem|em)?\]:/g;

export const rule: ScanRule = {
  exempt: {
    "apps/console/src/styles/grammar-tokens.css": "token file: sets the phone-size text tokens at the phone width",
    "apps/console/src/styles/ink-carbon.css": "token file: sets the phone-size text tokens at the phone width",
  },
  extensions: [".ts", ".tsx", ".css"],
  rule: "breakpoints",
  scope: ["apps/console/src", "reference-implementation/vendor/operator-ui/src", "reference-implementation/vendor/brand-react/src"],
  violations: (source) => {
    const code = withoutComments(source);
    return [...matchLines(code, WIDTH_QUERY), ...matchLines(code, RANGE_QUERY), ...matchLines(code, ARBITRARY_VARIANT)];
  },
};
