// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";
import { matchLines, withoutComments } from "../../lib/source-scan.ts";

const MARK_CLASS = /(?:^|[\s"'`])(?:rr-g-state(?:__dot)?|pdpp-status-badge)(?=[\s"'`]|$)/u;
// A modifier such as rr-g-state--sentence is how a caller styles StateMark/StatusBadge; only a bare element carrying one is hand-built.
const MARK_MODIFIER = /(?:^|[\s"'`])rr-g-state--[\w-]+(?=[\s"'`]|$)/u;
const MARK_COMPONENTS = new Set(["StateMark", "StatusBadge"]);
const ROUNDED = /(?:^|[\s"'`])rounded-full(?=[\s"'`]|$)/u;
const COLOR = /(?:^|[\s"'`])(?:bg-(?:red|amber|green)-\d{2,3}(?:\/\d+)?|text-danger)(?=[\s"'`]|$)/u;
const STATUS =
  /^(?:active|blocked|complete(?:d)?|connected|disconnected|failed|healthy|inactive|needs attention|not connected|pending|ready|running|signed out|stopped|success|synced|syncing|unavailable|waiting)$/iu;

export const rule: ScanRule = {
  rule: "status-badge",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/vendor/display/src",
  ],
  exempt: {
    "reference-implementation/vendor/brand-react/src/status-badge.tsx": "The shared badge itself.",
  },
  violations(source, file) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    function visit(node: ts.Node): void {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
        const cls = attrs.find((attr) => attr.name.getText(tree) === "className")?.initializer;
        const classes = cls ? withoutComments(cls.getText(tree)) : "";
        const tag = node.tagName.getText(tree);
        // data-tone alone is also how buttons and toasts pick a colour; only a bare <span> that carries it is a state mark.
        const usesTone = tag === "span" && attrs.some((attr) => attr.name.getText(tree) === "data-tone");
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
          tag === "span" &&
          STATUS.test(label) &&
          matchLines(classes, ROUNDED).length > 0 &&
          matchLines(classes, COLOR).length > 0;
        const markClass =
          matchLines(classes, MARK_CLASS).length > 0 ||
          (!MARK_COMPONENTS.has(tag) && matchLines(classes, MARK_MODIFIER).length > 0);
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
