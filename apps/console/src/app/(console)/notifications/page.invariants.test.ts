// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { needsYouOf } from "@pdpp/display/standing-words";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PAGE_FILE = `${HERE}page.tsx`;

const WEB_PUSH_SETTINGS_RE = /<WebPushSettings plain deviceZone=\{deviceZone\} deviceNow=\{deviceNow\} config=\{state\.config\} subscriptions=\{state\.subscriptions\} \/>/;
const WEB_PUSH_CONFIG_RE = /getWebPushConfig\(\)/;
const WEB_PUSH_SUBSCRIPTIONS_RE = /listWebPushSubscriptions\(\)/;
const OLD_PAGE_COPY_RE = /Enable owner-action alerts|What DataConnect sends/;

// Verify the actual ListPage intro, including its shared wording dependency.
function assertDeviceScopedIntro(src: string): void {
  const tree = ts.createSourceFile(PAGE_FILE, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const intros: ts.Expression[] = [];
  function visit(node: ts.Node): void {
    if (ts.isJsxOpeningLikeElement(node) && node.tagName.getText(tree) === "ListPage") {
      for (const attr of node.attributes.properties) {
        if (ts.isJsxAttribute(attr) && attr.name.getText(tree) === "intro" &&
            attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          intros.push(attr.initializer.expression);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.equal(intros.length, 1);
  const intro = intros[0];
  assert.ok(intro && ts.isTemplateExpression(intro));
  assert.equal(intro.templateSpans.length, 1);
  const span = intro.templateSpans[0];
  assert.ok(span && ts.isCallExpression(span.expression));
  const { expression, arguments: args } = span.expression;
  assert.ok(ts.isIdentifier(expression));
  assert.equal(expression.text, "needsYouOf");
  assert.equal(args.length, 1);
  const subject = args[0];
  assert.ok(subject && ts.isStringLiteral(subject));
  assert.equal(`${intro.head.text}${needsYouOf(subject.text)}${span.literal.text}`,
    "A message on this device when a data source needs you.");
}

test("notifications page renders the Web Push setup surface from live owner state", async () => {
  const src = await readFile(PAGE_FILE, "utf8");

  assert.match(src, WEB_PUSH_CONFIG_RE);
  assert.match(src, WEB_PUSH_SUBSCRIPTIONS_RE);
  assert.match(src, WEB_PUSH_SETTINGS_RE);
  // DIRECTION.md, Notifications: the page says in one short sentence what the person gets.
  assertDeviceScopedIntro(src);
  assert.doesNotMatch(src, OLD_PAGE_COPY_RE);
});

test("notifications keeps technical information off the plain page", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  assert.doesNotMatch(page, /<details/);
  assert.match(page, /<WebPushSettings plain/);
});
