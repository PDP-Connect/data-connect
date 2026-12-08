// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";

const COMPONENTS = "apps/console/src/app/(console)/components/";
const INPUT_NATIVE_TYPES = new Set(["hidden", "checkbox", "radio"]);

/** What is known of an attribute value: the leading text and whether that is all of it. */
interface Known {
  text: string;
  complete: boolean;
}

function plain(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  return current;
}

/** Evaluate string literals, templates and `+` joins; stop at the first part that is not fixed. */
function knownText(expression: ts.Expression): Known {
  const node = plain(expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { text: node.text, complete: true };
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const part = knownText(span.expression);
      if (!part.complete) {
        return { text: text + part.text, complete: false };
      }
      text += part.text + span.literal.text;
    }
    return { text, complete: true };
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = knownText(node.left);
    if (!left.complete) {
      return left;
    }
    const right = knownText(node.right);
    return { text: left.text + right.text, complete: right.complete };
  }
  return { text: "", complete: false };
}

function propertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    const inner = knownText(name.expression);
    return inner.complete ? inner.text : undefined;
  }
  return undefined;
}

const UNKNOWN: Known = { text: "", complete: false };

function applyObject(values: Map<string, Known>, object: ts.ObjectLiteralExpression): void {
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) {
      const inner = plain(property.expression);
      if (ts.isObjectLiteralExpression(inner)) {
        applyObject(values, inner);
      }
    } else if (ts.isPropertyAssignment(property)) {
      const name = propertyName(property.name);
      if (name !== undefined) {
        values.set(name.toLowerCase(), knownText(property.initializer));
      }
    } else if (ts.isShorthandPropertyAssignment(property)) {
      values.set(property.name.text.toLowerCase(), UNKNOWN);
    }
  }
}

/** Attribute values in source order, so a later attribute or object spread wins. */
function attributeValues(tag: ts.JsxOpeningLikeElement): Map<string, Known> {
  const values = new Map<string, Known>();
  for (const prop of tag.attributes.properties) {
    if (ts.isJsxAttribute(prop)) {
      if (!ts.isIdentifier(prop.name)) {
        continue;
      }
      const value = prop.initializer;
      if (value && ts.isStringLiteral(value)) {
        values.set(prop.name.text.toLowerCase(), { text: value.text, complete: true });
      } else if (value && ts.isJsxExpression(value) && value.expression) {
        values.set(prop.name.text.toLowerCase(), knownText(value.expression));
      } else {
        values.set(prop.name.text.toLowerCase(), UNKNOWN);
      }
    } else if (ts.isJsxSpreadAttribute(prop)) {
      const inner = plain(prop.expression);
      if (ts.isObjectLiteralExpression(inner)) {
        applyObject(values, inner);
      }
    }
  }
  return values;
}

function completeText(value: Known | undefined): string | undefined {
  return value?.complete ? value.text : undefined;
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
      return !INPUT_NATIVE_TYPES.has(completeText(attributeValues(tag).get("type"))?.trim().toLowerCase() ?? "");
    case "a": {
      const values = attributeValues(tag);
      return (
        completeText(values.get("target"))?.trim().toLowerCase() === "_blank" ||
        /^https?:\/\//iu.test(values.get("href")?.text.trimStart() ?? "")
      );
    }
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
    "reference-implementation/vendor/operator-ui/src/ui/input.tsx": "The existing operator-ui Input renders the native input.",
    "apps/console/src/components/ui/select.tsx": "The existing Console Select facade points to operator-ui’s native select.",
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
