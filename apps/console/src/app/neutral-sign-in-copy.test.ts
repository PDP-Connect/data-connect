// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SRC = fileURLToPath(new URL("../", import.meta.url));
const FRAMING = /\b(?:household|home\s+network|your\s+home)\b/iu;
const VISIBLE_ATTRIBUTES = new Set(["aria-label", "title", "placeholder", "alt"]);

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec|d)\.(?:ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

/** Only static display text in JSX or the authored copy modules, not identifiers or comments. */
function violations(source: string, path: string): string[] {
  const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const copyModule = /-(?:copy|words)\.ts$/.test(basename(path));
  const found = new Set<string>();
  const note = (node: ts.Node, value: string) => {
    if (FRAMING.test(value.replace(/&nbsp;|&#160;/gu, " "))) {
      const { line } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
      found.add(`${path}:${line + 1}`);
    }
  };
  const expression = (value: ts.Expression | undefined): void => {
    if (!value) return;
    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
      note(value, value.text);
    } else if (ts.isTemplateExpression(value)) {
      note(value, value.head.text);
      for (const span of value.templateSpans) note(span.literal, span.literal.text);
    } else if (ts.isParenthesizedExpression(value)) {
      expression(value.expression);
    } else if (ts.isConditionalExpression(value)) {
      expression(value.whenTrue);
      expression(value.whenFalse);
    } else if (ts.isBinaryExpression(value) &&
      (value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        value.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      expression(value.left);
      expression(value.right);
    }
  };
  function visit(node: ts.Node): void {
    if (ts.isJsxText(node)) note(node, node.getFullText(parsed));
    if (ts.isJsxAttribute(node) && VISIBLE_ATTRIBUTES.has(node.name.getText(parsed))) {
      if (node.initializer && ts.isStringLiteral(node.initializer)) expression(node.initializer);
      if (node.initializer && ts.isJsxExpression(node.initializer)) expression(node.initializer.expression);
    }
    if (ts.isJsxExpression(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) expression(node.expression);
    if (copyModule && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node))) expression(node);
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return [...found];
}

test("neutral product copy does not assume a home or household", () => {
  const hits = files(SRC).sort().flatMap(path => violations(readFileSync(path, "utf8"), relative(SRC, path)));
  assert.deepEqual(hits, []);
});

test("finds the old framing in display text, accessibility attributes and copy modules", () => {
  for (const source of [
    "<p>Your home is not the only place.</p>",
    "<img alt='A household logo' />",
    "<button aria-label={'Join your home network'} />",
    "<div title={ready ? 'Your home network' : 'This server'} />",
    "<input placeholder={`A household name`} />",
    "<div>{'Members of your household'}</div>",
  ]) {
    assert.equal(violations(source, "sample.tsx").length, 1, source);
  }
  assert.equal(violations("export const note = 'Your home network is ready.';", "example-words.ts").length, 1);
  assert.equal(violations("export const note = 'Your home network is ready.';", "example-copy.ts").length, 1);
});

test("preserves the Home page name, log-only strings, and internal identifiers", () => {
  assert.deepEqual(violations("// household\nconst household = true; export const nav = <a href='/' title='Home'>Home</a>;", "navigation.tsx"), []);
  assert.deepEqual(violations("console.debug('household')", "internal.ts"), []);
});
