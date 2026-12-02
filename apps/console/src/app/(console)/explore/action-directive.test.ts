// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

test("Explore server actions retain the Next directive as their first statement", async () => {
  const path = new URL("./actions.ts", import.meta.url);
  const source = ts.createSourceFile(path.pathname, await readFile(path, "utf8"), ts.ScriptTarget.Latest, true);
  const first = source.statements[0];
  assert.ok(first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression));
  assert.equal(first.expression.text, "use server");
});
