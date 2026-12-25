// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";

export const timeScope = [
  "apps/console/src",
  "reference-implementation/vendor/display/src",
  "reference-implementation/vendor/operator-ui/src",
  "reference-implementation/server/routes",
  "reference-implementation/server/web-push-notifications.ts",
] as const;

/** Walk actual source syntax, not matches in comments or inside quoted code examples. */
export function findTimeViolations(source: string, file: string, violation: (node: ts.Node) => string | undefined): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const lines = new Set<string>();
  function visit(node: ts.Node): void {
    const reason = violation(node);
    if (reason) {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      lines.add("line " + (line + 1) + ": " + reason);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return [...lines];
}

export function timeCopyText(node: ts.Node): string | undefined {
  return ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node)
    || ts.isTemplateTail(node) || ts.isJsxText(node) ? node.text : undefined;
}

export function timeMember<Name extends string>(node: ts.Node, name: Name): node is ts.PropertyAccessExpression & { name: { text: Name } } {
  return ts.isPropertyAccessExpression(node) && node.name.text === name;
}

export function intlConstructor(node: ts.Node, name: string): node is ts.NewExpression | ts.CallExpression {
  return (ts.isNewExpression(node) || ts.isCallExpression(node)) && timeMember(node.expression, name)
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Intl";
}

export const rule: ScanRule = {
  rule: "rel-time",
  scope: timeScope,
  exempt: {
    "reference-implementation/vendor/display/src/time/relative-time.ts": "The shared writer for relative time.",
  },
  violations(source, file) {
    return findTimeViolations(source, file, node => {
      if (intlConstructor(node, "RelativeTimeFormat")) return "Intl.RelativeTimeFormat";
      // The person (language and zone) is the third argument: no path words a time in the process's own language or zone.
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "formatRelative" && node.arguments.length < 3) {
        return "formatRelative without the person's language and zone";
      }
      const copy = timeCopyText(node);
      // These two fixed pieces of approval advice ask the reader to recall an action. Neither reports a timestamp.
      if (copy === "Approve only if you started this yourself a moment ago.") return undefined;
      if (copy === "Allow this only if you started it yourself a moment ago.") return undefined;
      return copy && /\b(?:ago|just\s+now)\b/iu.test(copy) ? copy.trim().slice(0, 80) : undefined;
    });
  },
};
