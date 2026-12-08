// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";

const COMPONENTS = "apps/console/src/app/(console)/components/";
const INPUT_NATIVE_TYPES = new Set(["hidden", "checkbox", "radio"]);

function literalAttribute(tag: ts.JsxOpeningLikeElement, name: string): string | undefined {
  const attribute = tag.attributes.properties.find(
    (prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name
  );
  const value = attribute?.initializer;
  if (!value) {
    return undefined;
  }
  if (ts.isStringLiteral(value)) {
    return value.text;
  }
  const expression = ts.isJsxExpression(value) ? value.expression : undefined;
  if (expression && (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression))) {
    return expression.text;
  }
  if (name === "href" && expression && ts.isTemplateExpression(expression)) {
    return expression.head.text;
  }
  return undefined;
}

function breaksRule(tag: ts.JsxOpeningLikeElement): boolean {
  if (!ts.isIdentifier(tag.tagName)) {
    return false;
  }
  switch (tag.tagName.text) {
    case "button":
    case "select":
    case "textarea":
      return true;
    case "input":
      return !INPUT_NATIVE_TYPES.has(literalAttribute(tag, "type")?.toLowerCase() ?? "");
    case "a":
      return (
        literalAttribute(tag, "target")?.toLowerCase() === "_blank" ||
        /^https?:\/\//iu.test(literalAttribute(tag, "href")?.trimStart() ?? "")
      );
    default:
      return false;
  }
}

export const rule: ScanRule = {
  rule: "raw-controls",
  scope: ["apps/console/src"],
  extensions: [".tsx"],
  exempt: {
    [COMPONENTS + "button.tsx"]: "The shared button renders the native button.",
    [COMPONENTS + "text-input.tsx"]: "The shared text control renders the native input.",
    [COMPONENTS + "select-input.tsx"]: "The shared native select renders the options.",
    [COMPONENTS + "open-external-link.tsx"]: "The existing external-link control renders the anchor.",
    [COMPONENTS + "copy-field.tsx"]: "The shared copy field owns the inline copy action.",
    [COMPONENTS + "file-picker.tsx"]: "The shared file picker owns the file input and label.",
  },
  violations(source, file) {
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
    const findings: string[] = [];
    function visit(node: ts.Node): void {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && breaksRule(node)) {
        const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
        findings.push(`line ${line}: <${node.tagName.getText(parsed)}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(parsed);
    return findings;
  },
};
