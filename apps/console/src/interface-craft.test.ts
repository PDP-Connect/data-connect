import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import postcss from "postcss";
const root = resolve(import.meta.dirname, "../../..");
const scopes = ["apps/console/src", "reference-implementation/vendor/brand-react/src", "reference-implementation/vendor/operator-ui/src", "reference-implementation/vendor/brand/styles"];
const files = scopes.flatMap(dir => readdirSync(resolve(root, dir), {recursive:true}).map(file => resolve(root, dir, file))).filter(file => /\.(css|tsx)$/.test(file) && !/\.test\./.test(file));
files.push(resolve(root, "reference-implementation/server/hosted-ui.ts"));
// Token definitions are the sole allowed source of authored motion literals.
const literalAllowlist = new Set([resolve(root, "reference-implementation/vendor/brand/styles/tokens/motion.css")]);
test("motion declarations and utilities use shared tokens", () => {
 const violations: string[] = [];
 for (const file of files) {
  if (literalAllowlist.has(file)) continue;
  const text = readFileSync(file,"utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  if (/(?:transition|animation)(?:-duration|-timing-function)?:[^;\n"}]*\b\d+(?:\.\d+)?m?s\b|\bduration-\d+\b/.test(text)) violations.push(file);
 }
 assert.deepEqual(violations, []);
});
function cssSources() {
 return files.filter(file => file.endsWith(".css")).map(file => [file, readFileSync(file,"utf8")] as const).concat([[resolve(root,"reference-implementation/server/hosted-ui.ts"), readFileSync(resolve(root,"reference-implementation/server/hosted-ui.ts"),"utf8").match(/export const HOSTED_UI_CSS = `([\s\S]*?)`;/)?.[1] ?? ""]]);
}
test("raw hover rules require a fine hover pointer", () => {
 const violations: string[] = [];
 for (const [file, css] of cssSources()) postcss.parse(css).walkRules(rule => {
  if (!rule.selector.includes(":hover")) return;
  let parent = rule.parent;
  while (parent && !(parent.type === "atrule" && parent.name === "media" && parent.params.includes("hover: hover") && parent.params.includes("pointer: fine"))) parent = parent.parent;
  if (!parent) violations.push(`${file}: ${rule.selector}`);
 });
 assert.deepEqual(violations, []);
});
