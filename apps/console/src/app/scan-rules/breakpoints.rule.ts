// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ScanRule } from "../../lib/source-scan.ts";
import { cssPreludes, cssStatements, matchPieces, stringPieces } from "./code-text.ts";

/**
 * The widths where a layout switches are named once, in
 * `reference-implementation/vendor/brand/styles/tokens/breakpoints.json`. The
 * Tailwind variants `sm:` `md:` `lg:` `xl:` are those names (640, 768, 1024 and
 * 1280px, the Tailwind defaults, which nothing here overrides). A media query,
 * a container query, a `matchMedia` string, an arbitrary variant or a named
 * container variant (`@md:`) spells another width and breaks the rule;
 * `theme(--breakpoint-<name>)` and the named viewport variants do not.
 *
 * Code is read from strings, templates and JSX attribute strings (not JSX text
 * or comments); a stylesheet is read from the conditions of its at-rules.
 */
const WIDTH = "(?:width|inline-size)";
const LENGTH = String.raw`\d*\.?\d+(?:px|rem|em|ch)`;
const COMPARE = String.raw`(?:<=|>=|<|>|=)`;
/** `(min-width: 860px)`, `(width: 600px)`, `(width >= 600px)`, `(600px <= width)`, `(400px < width < 800px)`. */
const WIDTH_QUERY = new RegExp(String.raw`\(\s*(?:(?:min-|max-)?${WIDTH}\s*(?::|${COMPARE})\s*${LENGTH}|${LENGTH}\s*${COMPARE}\s*${WIDTH}\b)`, "g");
/** `min-[860px]:`, `@max-[20rem]/main:`. */
const ARBITRARY_VARIANT = /(?<![\w-])@?(?:min|max)-\[[\d.]+(?:px|rem|em)?\](?:\/[\w-]+)?:/g;
/** `@sm:`, `@min-md/main:`: Tailwind's own container widths, not ours. */
const NAMED_CONTAINER_VARIANT = /(?<![\w-])@(?:(?:min|max)-)?(?:[2-9]?xs|sm|md|lg|[2-9]?xl)(?:\/[\w-]+)?:/g;

export const rule: ScanRule = {
  exempt: {
    "apps/console/src/styles/grammar-tokens.css": "token file: sets the phone-size text tokens at the phone width",
    "apps/console/src/styles/ink-carbon.css": "token file: sets the phone-size text tokens at the phone width",
  },
  extensions: [".ts", ".tsx", ".css"],
  rule: "breakpoints",
  scope: ["apps/console/src", "reference-implementation/vendor/operator-ui/src", "reference-implementation/vendor/brand-react/src"],
  violations: (source, file) => {
    const css = file.endsWith(".css");
    const pieces = css ? cssStatements(source).filter((piece) => piece.text.startsWith("@apply")) : stringPieces(source, file);
    const queries = css ? cssPreludes(source) : pieces;
    return [...matchPieces(queries, WIDTH_QUERY), ...matchPieces(pieces, ARBITRARY_VARIANT), ...matchPieces(pieces, NAMED_CONTAINER_VARIANT)];
  },
};
