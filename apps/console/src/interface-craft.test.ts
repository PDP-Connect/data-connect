// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import postcss from "postcss";
const root = resolve(import.meta.dirname, "../../..");
const scopes = ["apps/console/src", "reference-implementation/vendor/brand-react/src", "reference-implementation/vendor/operator-ui/src", "reference-implementation/vendor/brand/styles"];
const files = scopes.flatMap(dir => readdirSync(resolve(root, dir), {recursive:true, encoding:"utf8"}).map(file => resolve(root, dir, file))).filter(file => /\.(css|tsx)$/.test(file) && !/\.test\./.test(file));
files.push(resolve(root, "reference-implementation/server/hosted-ui.ts"));
// Token definitions are the sole allowed source of authored motion literals.
const literalAllowlist = new Set([resolve(root, "reference-implementation/vendor/brand/styles/tokens/motion.css")]);
test("motion declarations and utilities use shared tokens", () => {
 const violations: string[] = [];
 for (const file of files) {
  if (literalAllowlist.has(file)) continue;
  const text = readFileSync(file,"utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  if (/(?:transition|animation)(?:-duration|-timing-function)?:[ \t]*["\']?[^;\n"}]*\b\d+(?:\.\d+)?m?s\b|\bduration-\d+\b/.test(text)) violations.push(file);
  if (file.endsWith(".tsx") && /\bduration-\(/.test(text)) violations.push(`${file}: a duration without an explicit motion property`);
 }
 assert.deepEqual(violations, []);
});
function cssSources() {
 return files.filter(file => file.endsWith(".css")).map(file => [file, readFileSync(file,"utf8")] as const).concat([[resolve(root,"reference-implementation/server/hosted-ui.ts"), readFileSync(resolve(root,"reference-implementation/server/hosted-ui.ts"),"utf8").match(/export const HOSTED_UI_CSS = `([\s\S]*?)`/)?.[1] ?? ""]]);
}
test("raw hover rules require a fine hover pointer", () => {
 const violations: string[] = [];
 for (const [file, css] of cssSources()) postcss.parse(css).walkRules(rule => {
  if (!rule.selector.includes(":hover")) return;
  let parent: postcss.AtRule | postcss.Rule | postcss.Root | postcss.Document | undefined = rule.parent;
  while (parent && !(parent.type === "atrule" && parent.name === "media" && parent.params.includes("hover: hover") && parent.params.includes("pointer: fine"))) parent = parent.parent;
  if (!parent) violations.push(`${file}: ${rule.selector}`);
 });
 assert.deepEqual(violations, []);
});
test("console and hosted pages share reduced-motion policy", () => {
 const css = readFileSync(resolve(root,"reference-implementation/vendor/brand/styles/interaction.css"),"utf8");
 assert.match(css, /prefers-reduced-motion: reduce/);
 assert.match(css, /transition-property: opacity !important/);
 assert.match(css, /animation: none !important/);
 assert.match(readFileSync(resolve(root,"reference-implementation/vendor/brand/styles/index.css"),"utf8"), /interaction.css/);
 assert.match(readFileSync(resolve(root,"reference-implementation/server/hosted-ui.ts"),"utf8"), /interaction.css/);
});
test("pointer presses remain visible after keyboard focus, while touch excludes keyboard activation", () => {
 const ast = postcss.parse(readFileSync(resolve(root,"reference-implementation/vendor/brand/styles/interaction.css"),"utf8"));
 const presses: { selector: string; media: string[] }[] = [];
 ast.walkRules(rule => {
  if (!rule.nodes.some(node => node.type === "decl" && node.prop === "transform" && node.value === "scale(0.97)")) return;
  const media: string[] = [];
  for (let parent: postcss.AtRule | postcss.Rule | postcss.Root | postcss.Document | undefined = rule.parent; parent; parent = parent.parent) if (parent.type === "atrule" && parent.name === "media") media.push(parent.params);
  presses.push({ selector: rule.selector, media });
 });
 const mouse = presses.find(rule => rule.media.some(media => media.includes("hover: hover") && media.includes("pointer: fine")));
 assert.ok(mouse);
 assert.match(mouse.selector, /:active:hover/);
 assert.doesNotMatch(mouse.selector, /:not\(:focus-visible\)/);
 const touch = presses.find(rule => rule.media.some(media => media.includes("hover: none")));
 assert.ok(touch);
 assert.match(touch.selector, /:active:not\(:focus-visible\)/);
 assert.ok(presses.every(rule => rule.media.includes("(prefers-reduced-motion: no-preference)")));
});
test("authored motion animates compositor properties only", () => {
 for (const [file, css] of cssSources()) {
  const ast = postcss.parse(css);
  ast.walkDecls("transition", declaration => {
   if (declaration.value === "none") return;
   for (const value of postcss.list.comma(declaration.value)) assert.match(value, /^(?:opacity|transform)\s/, `${file}: ${declaration}`);
  });
  ast.walkAtRules("keyframes", animation => animation.walkDecls(declaration => {
   assert.ok(["opacity", "transform"].includes(declaration.prop), `${file}: ${declaration}`);
  }));
 }
});
