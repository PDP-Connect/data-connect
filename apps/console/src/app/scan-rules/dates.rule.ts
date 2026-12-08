// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import { withoutComments, type ScanRule } from "../../lib/source-scan.ts";
import { findTimeViolations, intlConstructor, timeCopyText, timeMember, timeScope } from "./rel-time.rule.ts";

const DATE_OPTION = /\b(?:weekday|era|year|month|day|hour|minute|second|fractionalSecondDigits|dayPeriod|hourCycle|hour12|timeZone|timeZoneName|dateStyle|timeStyle)\b["']?\s*:/u;

function onlyResolvesTimeZone(node: ts.Node): boolean {
  const member = node.parent;
  if (!member || !timeMember(member, "resolvedOptions") || member.expression !== node) return false;
  const call = member.parent;
  if (!call || !ts.isCallExpression(call) || call.expression !== member) return false;
  return Boolean(call.parent && timeMember(call.parent, "timeZone") && call.parent.expression === call);
}

/** A template span whose literal text has words around the value, so the value is read by a person, not sent as a query value. */
function insideSentence(parent: ts.Node): boolean {
  if (!ts.isTemplateSpan(parent) || !ts.isTemplateExpression(parent.parent)) return false;
  const { head, templateSpans } = parent.parent;
  return [head.text, ...templateSpans.map(span => span.literal.text)].some(text => /[A-Za-z]{3}/u.test(text));
}

export const rule: ScanRule = {
  rule: "dates",
  scope: timeScope,
  exempt: {
    "reference-implementation/vendor/display/src/time/date-words.ts": "The shared writer for dates and times.",
    "reference-implementation/vendor/display/src/time/relative-time.ts": "The shared relative writer selects the absolute-date fallback.",
    "reference-implementation/vendor/display/src/time/zone-calendar.ts": "Only calendar boundary math, never display copy.",
  },
  violations(source, file) {
    // Technical pages may use ISO timestamps. This does not exempt other date formatting or fallback copy.
    const technical = file.split("/").includes("technical");
    return findTimeViolations(source, file, node => {
      if (intlConstructor(node, "DateTimeFormat") && !onlyResolvesTimeZone(node)) return "Intl.DateTimeFormat";
      const copy = timeCopyText(node);
      if (copy && /\b(?:(?:an\s+)?unknown\s+time|time\s+not\s+known|date\s+not\s+known)\b/iu.test(copy)) {
        return copy.trim().slice(0, 80);
      }
      if (copy && /^(?:en-GB|en-CA)$/iu.test(copy)) {
        if (!node.parent || !intlConstructor(node.parent, "DateTimeFormat") || !onlyResolvesTimeZone(node.parent)) {
          return "hard-coded date locale: " + copy;
        }
      }
      if (!ts.isCallExpression(node)) return undefined;
      const callee = node.expression;
      if (timeMember(callee, "toLocaleDateString") || timeMember(callee, "toLocaleTimeString")) return callee.name.text;
      if (timeMember(callee, "toLocaleString") && node.arguments[1]
          && DATE_OPTION.test(withoutComments(node.arguments[1].getText()))) return "toLocaleString with date options";
      if (technical || !timeMember(callee, "slice") && !timeMember(callee, "replace")) return undefined;
      if (!ts.isCallExpression(callee.expression) || !timeMember(callee.expression.expression, "toISOString")) return undefined;
      // `toISOString().slice(0, 10)` is also how calendar math and query keys are built; only text put on the page is display.
      if (timeMember(callee, "slice") && node.parent && (ts.isJsxExpression(node.parent) || insideSentence(node.parent))) {
        return "toISOString().slice() written into the page";
      }
      const [pattern] = node.arguments;
      if (timeMember(callee, "replace") && pattern && ts.isStringLiteralLike(pattern) && pattern.text === "T") {
        return "toISOString() rewritten into text";
      }
      return undefined;
    });
  },
};
