// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";

const MARK_CLASSES = new Set(["rr-g-state", "rr-g-state__dot", "pdpp-status-badge"]);
// A modifier such as rr-g-state--sentence is how a caller styles StateMark/StatusBadge; only a bare element carrying one is hand-built.
const MARK_MODIFIER_PREFIX = "rr-g-state--";
const MARK_COMPONENTS = new Set(["StateMark", "StatusBadge"]);
// The tones StatusBadge itself accepts; a span carrying one literally is a hand-built badge. Other tone words belong to buttons, toasts and so on.
const BADGE_TONES = new Set(["attention", "accent", "danger", "none"]);
const COLOR_TOKEN = /^(?:bg-(?:red|amber|green|blue)-\d{2,3}(?:\/\d+)?|text-danger)$/u;
const STATUS =
  /^(?:active|blocked|complete(?:d)?|connected|disconnected|failed|healthy|inactive|needs attention|not connected|pending|ready|running|signed out|stopped|success|synced|syncing|unavailable|waiting)$/iu;
const MAX_CONSTANT_DEPTH = 4;

/** `const name = "text"` (or a plain template) anywhere in the file: name -> its expression. */
function collectConstants(tree: ts.SourceFile): Map<string, ts.Expression> {
  const constants = new Map<string, ts.Expression>();
  function visit(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.parent) &&
      node.parent.flags & ts.NodeFlags.Const
    ) {
      constants.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return constants;
}

/** Local names under which the file imports StateMark or StatusBadge. */
function collectComponentAliases(tree: ts.SourceFile): Set<string> {
  const names = new Set(MARK_COMPONENTS);
  for (const statement of tree.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (!(bindings && ts.isNamedImports(bindings))) continue;
    for (const element of bindings.elements) {
      if (MARK_COMPONENTS.has((element.propertyName ?? element.name).text)) names.add(element.name.text);
    }
  }
  return names;
}

/** Every string a class expression can contribute: literals, template parts, and constants it names (conservative: all branches). */
function stringsOf(expression: ts.Node, constants: Map<string, ts.Expression>, depth = 0): string[] {
  const out: string[] = [];
  function visit(node: ts.Node, level: number): void {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      out.push(node.text);
      return;
    }
    if (ts.isIdentifier(node)) {
      const initializer = constants.get(node.text);
      if (initializer && level < MAX_CONSTANT_DEPTH) visit(initializer, level + 1);
      return;
    }
    // Bracket access with a literal key, such as styles["badge"], contributes nothing here; its key is not a class.
    if (ts.isElementAccessExpression(node)) return;
    if (ts.isPropertyAssignment(node)) {
      // clsx({ "rr-g-state": on }): the key is the class.
      if (ts.isStringLiteralLike(node.name) || ts.isIdentifier(node.name)) out.push(node.name.text);
      visit(node.initializer, level);
      return;
    }
    ts.forEachChild(node, (child) => visit(child, level));
  }
  visit(expression, depth);
  return out;
}

function tokens(strings: readonly string[]): string[] {
  // A variant prefix (dark:, hover:) does not change which colour a token is.
  return strings.flatMap((text) => text.split(/\s+/u)).filter(Boolean).map((token) => token.slice(token.lastIndexOf(":") + 1));
}

function tagParts(tag: ts.JsxTagNameExpression): { local: string; last: string } {
  if (ts.isPropertyAccessExpression(tag)) return { last: tag.name.text, local: tag.getText() };
  const text = tag.getText();
  return { last: text, local: text };
}

function literalText(initializer: ts.JsxAttribute["initializer"], constants: Map<string, ts.Expression>): string[] {
  return initializer ? stringsOf(initializer, constants) : [];
}

export const rule: ScanRule = {
  rule: "status-badge",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/brand-react/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/vendor/display/src",
  ],
  exempt: {
    "reference-implementation/vendor/brand-react/src/status-badge.tsx": "The shared badge itself.",
  },
  violations(source, file) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.[jt]sx$/u.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const constants = collectConstants(tree);
    const aliases = collectComponentAliases(tree);
    const found: string[] = [];
    function visit(node: ts.Node): void {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
        const attr = (name: string) => attrs.find((candidate) => candidate.name.getText(tree) === name);
        const classes = tokens(literalText(attr("className")?.initializer, constants));
        const { local, last } = tagParts(node.tagName);
        const intrinsic = /^[a-z]/u.test(local) && !local.includes(".");
        const isMarkComponent = aliases.has(local) || MARK_COMPONENTS.has(last);
        // data-tone alone is also how buttons and toasts pick a colour; only a bare <span> carrying one of the badge's own tones is a state mark.
        const usesTone =
          local === "span" && literalText(attr("data-tone")?.initializer, constants).some((tone) => BADGE_TONES.has(tone));
        const children = ts.isJsxOpeningElement(node) && ts.isJsxElement(node.parent) ? node.parent.children : [];
        const label = children
          .map((child) =>
            ts.isJsxText(child)
              ? child.text
              : ts.isJsxExpression(child) && child.expression && ts.isStringLiteralLike(child.expression)
                ? child.expression.text
                : ""
          )
          .join("")
          .trim();
        const pill =
          intrinsic && STATUS.test(label) && classes.includes("rounded-full") && classes.some((token) => COLOR_TOKEN.test(token));
        const markClass =
          classes.some((token) => MARK_CLASSES.has(token)) ||
          (!isMarkComponent && classes.some((token) => token.startsWith(MARK_MODIFIER_PREFIX)));
        if (usesTone || markClass || pill) {
          const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
          found.push(
            "line " +
              (line + 1) +
              ": " +
              (usesTone
                ? "hand-built data-tone attribute"
                : pill
                  ? "rounded colored status pill: " + label
                  : "hand-built badge class")
          );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    return found;
  },
};
