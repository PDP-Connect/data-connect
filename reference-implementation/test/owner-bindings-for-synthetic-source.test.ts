// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { pairwiseBindingLogHooks } from "../server/pairwise-as-logging.ts";

test("a missing declared owner source reports only a safe connector id", () => {
  const rows: unknown[] = [];
  const hooks = pairwiseBindingLogHooks({ error: (body, line) => rows.push({ body, line }) });
  assert.ok(hooks.onOwnerSourceMissing);
  hooks.onOwnerSourceMissing("gmail");
  hooks.onOwnerSourceMissing("untrusted connector label ignored");
  assert.deepEqual(rows, [
    { body: { connectorId: "gmail" }, line: "pairwise bindings: active owner connector declares no source" },
    { body: {}, line: "pairwise bindings: active owner connector declares no source" },
  ]);
});
