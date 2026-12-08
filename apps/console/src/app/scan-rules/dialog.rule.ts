// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";
import { matchLines, withoutComments } from "../../lib/source-scan.ts";

// Dialog primitives (Radix or Base UI, including the alert variants) and the Tailwind-look skin over them
// (`ui/dialog` in operator-ui, re-exported by the console). The home is brand-react's dialog.
const PRIMITIVES = new Set([
  "@radix-ui/react-dialog",
  "@radix-ui/react-alert-dialog",
  "@base-ui/react/dialog",
  "@base-ui/react/alert-dialog",
  "@base-ui-components/react/dialog",
  "@base-ui-components/react/alert-dialog",
]);
const NON_HOME_SKIN = /(?:^|\/)ui\/dialog(?:\.tsx?)?$/u;
const FIXED = /(?:^|[\s"'`])fixed(?=[\s"'`]|$)/u;
const FULL = /(?:^|[\s"'`])inset-0(?=[\s"'`]|$)/u;
const BACKDROP =
  /(?:^|[\s"'`])(?:bg-(?!transparent(?:[\s"'`]|$))[\w/.-]+|bg-\[[^\]]+\]|z-[\w-]+|z-\[[^\]]+\])(?=[\s"'`]|$)/u;

function attrValue(attribute: ts.JsxAttribute) {
  const value = attribute.initializer;
  return value && ts.isJsxExpression(value) ? value.expression : value;
}

function roleOf(element: ts.JsxOpeningLikeElement): string | undefined {
  for (const attr of element.attributes.properties) {
    if (ts.isJsxAttribute(attr) && attr.name.getText() === "role") {
      const value = attrValue(attr);
      return value && ts.isStringLiteralLike(value) ? value.text : undefined;
    }
  }
  return undefined;
}

export const rule: ScanRule = {
  rule: "dialog",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/vendor/brand-react/src",
  ],
  exempt: {
    "reference-implementation/vendor/brand-react/src/dialog.tsx": "The shared brand-react dialog home.",
  },
  violations(source, file) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    function report(node: ts.Node, reason: string): void {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      found.push("line " + (line + 1) + ": " + reason);
    }
    function visit(node: ts.Node): void {
      const module =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) &&
              (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === "require"))
            ? node.arguments[0]
            : undefined;
      if (
        module &&
        ts.isStringLiteralLike(module) &&
        (PRIMITIVES.has(module.text) || NON_HOME_SKIN.test(module.text))
      ) {
        report(
          node,
          PRIMITIVES.has(module.text)
            ? "direct dialog primitive import"
            : "dialog from the Tailwind skin, not the shared dialog"
        );
      }
      if (ts.isJsxOpeningLikeElement(node) && ts.isIdentifier(node.tagName) && node.tagName.text === "dialog") {
        report(node, "native <dialog> element");
      }
      if (ts.isJsxAttribute(node)) {
        const name = node.name.getText(tree);
        const value = attrValue(node);
        if (name === "aria-modal") {
          report(node, "hand-built aria-modal");
        }
        if (name === "role" && value && ts.isStringLiteralLike(value) && value.text === "dialog") {
          report(node, "hand-built role=dialog");
        }
        if (name === "role" && value && ts.isStringLiteralLike(value) && value.text === "alertdialog") {
          report(node, "hand-built role=alertdialog");
        }
        // A full-screen role="status" element is a loading screen or a wait notice, not a dialog.
        const isStatus = ts.isJsxOpeningLikeElement(node.parent.parent) && roleOf(node.parent.parent) === "status";
        if (name === "className" && value && !isStatus) {
          const classes = withoutComments(value.getText(tree));
          if (
            matchLines(classes, FIXED).length &&
            matchLines(classes, FULL).length &&
            matchLines(classes, BACKDROP).length
          ) {
            report(node, "fixed full-screen overlay with a backdrop color or z-index");
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    return found;
  },
};
