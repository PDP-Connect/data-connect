// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { POSTGRES_SEMANTIC_EXACT_DELETE_SQL, semanticScopeByteBounds } from "../server/postgres-search.ts";

test("the repair range includes only the exact stream even with punctuation and Unicode", () => {
  for (const stream of ["A", "a", "a_%", "a\\\"quoted", "É_日本語", "🤝"]) {
    const [lower, upper] = semanticScopeByteBounds(stream);
    const inScope = (key: string) => Buffer.compare(Buffer.from(key), Buffer.from(lower)) >= 0 &&
      Buffer.compare(Buffer.from(key), Buffer.from(upper)) < 0;
    assert.equal(inScope(JSON.stringify([stream, "legacy"])), true);
    assert.equal(inScope(JSON.stringify([stream, "$future"])), true);
    assert.equal(inScope(JSON.stringify([stream + "next", "legacy"])), false);
    assert.equal(inScope(JSON.stringify(["another", stream])), false);
  }
});

test("point deletion steps distinct scopes, then binds both exact PK columns and keep exceptions", () => {
  assert.match(POSTGRES_SEMANTIC_EXACT_DELETE_SQL, /WITH RECURSIVE stream_scopes/);
  assert.match(POSTGRES_SEMANTIC_EXACT_DELETE_SQL, /scope_key COLLATE "C" > prior.scope_key COLLATE "C"/);
  assert.match(POSTGRES_SEMANTIC_EXACT_DELETE_SQL, /scope_key COLLATE "C" = ANY\(ARRAY\(SELECT scope_key FROM stream_scopes\)\)/);
  assert.match(POSTGRES_SEMANTIC_EXACT_DELETE_SQL, /record_key COLLATE "C" = ANY\(\$4::text\[\]\)/);
  assert.match(POSTGRES_SEMANTIC_EXACT_DELETE_SQL, /scope_key COLLATE "C" <> ALL\(\$5::text\[\]\)/);
});
