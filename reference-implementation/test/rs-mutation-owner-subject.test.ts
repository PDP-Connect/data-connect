// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = ts.createSourceFile(
  "rs-mutation.ts",
  readFileSync(new URL("../server/routes/rs-mutation.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true
);

function namedFunction(name: string): ts.FunctionDeclaration {
  const node = source.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name
  );
  assert.ok(node, name);
  return node;
}

function callWithin(root: ts.Node, callee: string): ts.CallExpression {
  function find(node: ts.Node): ts.CallExpression | undefined {
    if (ts.isCallExpression(node) && node.expression.getText(source) === callee) {
      return node;
    }
    return node.forEachChild(find);
  }
  const call = find(root);
  assert.ok(call, callee);
  return call;
}

function assertIngestBindsVerifiedSubject(): ts.Block {
  const post = callWithin(namedFunction("mountRsRecordsIngest"), "app.post");
  const handler = post.arguments.at(-1);
  assert.ok(handler && ts.isArrowFunction(handler) && ts.isBlock(handler.body));
  const guarded = handler.body.statements.find(ts.isTryStatement);
  assert.ok(guarded);
  const [binding, guard] = guarded.tryBlock.statements;
  assert.ok(binding && ts.isVariableStatement(binding));
  const subject = binding.declarationList.declarations[0];
  assert.equal(subject?.name.getText(source), "ownerSubjectId");
  assert.equal(subject?.initializer?.getText(source), "req.tokenInfo?.subject_id");
  assert.ok(guard && ts.isIfStatement(guard) && ts.isBlock(guard.thenStatement));
  assert.equal(guard.expression.getText(source), "!ownerSubjectId");
  const denied = guard.thenStatement.statements[0];
  assert.ok(denied && ts.isThrowStatement(denied));
  assert.match(denied.expression.getText(source), /\bcode:\s*"authentication_error"/u);
  return guarded.tryBlock;
}

function assertAuditAndOwnerSubject(root: ts.Node, callee: string): void {
  const input = callWithin(root, callee).arguments[0];
  assert.ok(input && ts.isObjectLiteralExpression(input));
  const actor = input.properties.find(
    (property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) && property.name.getText(source) === "auditActorId"
  );
  assert.equal(actor?.initializer.getText(source), "ownerSubjectId");
  assert.ok(
    input.properties.some(
      (property) => ts.isShorthandPropertyAssignment(property) && property.name.text === "ownerSubjectId"
    )
  );
}

test("creating a hosted rejection receipt uses the verified subject for ownership and audit", () => {
  const ingest = assertIngestBindsVerifiedSubject();
  assert.equal(callWithin(ingest, "insertHostedRejectionReceipt").arguments[1]?.getText(source), "req");
  const receipt = namedFunction("insertHostedRejectionReceipt");
  assert.equal(receipt.parameters[1]?.name.getText(source), "req");
  // The receipt reads the verified subject itself, with no install-owner fallback, and refuses without one.
  const text = receipt.body?.getText(source) ?? "";
  assert.match(text, /const ownerSubjectId = req\.tokenInfo\?\.subject_id;\s*if \(!ownerSubjectId\) \{\s*throw Object\.assign\([^;]*code: "authentication_error"/u);
  assert.doesNotMatch(text, /getOwnerTokenSubjectId/u);
  assertAuditAndOwnerSubject(receipt, "ctx.insertOrReplayRecordRejection");
});

test("staling hosted rejection receipts uses the verified subject for ownership and audit", () => {
  const ingest = assertIngestBindsVerifiedSubject();
  assertAuditAndOwnerSubject(ingest, "ctx.markAcceptedRecordRejectionsStale");
});
