// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Only these packaged assets can be served. No request value becomes a file path.
export const HOSTED_UI_FONTS = [
  { name: "InterVariable.ttf", style: "normal" },
  { name: "InterVariable-Italic.ttf", style: "italic" },
].map(({ name, style }) => {
  const bytes = readFileSync(new URL(`../vendor/brand/fonts/${name}`, import.meta.url));
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return {
    bytes,
    style,
    url: `/__pdpp/fonts/${name.replace(".ttf", `.${hash}.ttf`)}`,
  };
});

export const HOSTED_UI_FONT_CSS = HOSTED_UI_FONTS.map(
  ({ style, url }) => `
@font-face {
  font-family: "Inter Variable";
  font-style: ${style};
  font-weight: 100 900;
  font-display: optional;
  src: url("${url}") format("truetype");
}`
).join("\n");
