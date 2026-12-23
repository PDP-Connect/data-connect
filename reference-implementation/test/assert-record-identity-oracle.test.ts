// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure-logic oracle for assertRecordIdentity (server/record-expand-helpers.js),
// the shared write-path identity guard that keeps the SQLite and Postgres record
// stores from diverging: each manifest-declared primary-key field present in the
// record `data` must be a non-empty string equal to its part of the key, one part
// per field, for upsert and delete alike, else it throws Error with code
// 'invalid_record_identity'. No DB.

import assert from "node:assert/strict";
import test from "node:test";
import { assertRecordIdentity } from "../server/record-expand-helpers.ts";

interface IdentityError extends Error {
  code?: string;
}

function isIdentityError(value: unknown): value is IdentityError {
  return value instanceof Error;
}

function identityError() {
  return (err: unknown) => {
    assert.ok(isIdentityError(err), "thrown value is an Error");
    assert.equal(err.code, "invalid_record_identity");
    return true;
  };
}

test("legacy id-guard (no primary-key fields): data.id must equal a single-part key", () => {
  assert.doesNotThrow(() => assertRecordIdentity([], "k1", { id: "k1" }));
  assert.throws(() => assertRecordIdentity([], "k1", { id: "other" }), identityError());
  // No data.id => nothing to check.
  assert.doesNotThrow(() => assertRecordIdentity([], "k1", { foo: "x" }));
});

test("compound key: each declared field present in data must match its key position", () => {
  assert.doesNotThrow(() => assertRecordIdentity(["a", "b"], ["1", "2"], { a: "1", b: "2" }));
  assert.throws(
    () => assertRecordIdentity(["a", "b"], ["1", "2"], { a: "1", b: "9" }),
    (err) => {
      assert.ok(isIdentityError(err), "thrown value is an Error");
      assert.equal(err.code, "invalid_record_identity");
      assert.ok(err.message.includes("primary-key field 'b'"));
      return true;
    }
  );
});

test("compound key: every declared field must be present in data", () => {
  assert.throws(() => assertRecordIdentity(["a", "b"], ["1", "2"], { a: "1" }), identityError());
});

test("the key has exactly one part per declared field", () => {
  assert.throws(() => assertRecordIdentity(["a", "b"], ["1"], { a: "1", b: "2" }), identityError());
  assert.throws(() => assertRecordIdentity(["a"], ["1", "2"], { a: "1" }), identityError());
});

test("key parts and key fields are non-empty strings", () => {
  assert.doesNotThrow(() => assertRecordIdentity(["a"], "x", { a: "x" }));
  assert.throws(() => assertRecordIdentity(["a"], 5 as never, { a: "5" }), identityError());
  assert.throws(() => assertRecordIdentity(["a"], "5", { a: 5 }), identityError());
  assert.throws(() => assertRecordIdentity(["a"], "", { a: "" }), identityError());
  assert.throws(() => assertRecordIdentity(["a"], "x", { a: "y" }), identityError());
});

test("data must be an object when the stream declares its key", () => {
  for (const data of [null, undefined, "not-an-object", ["x"]]) {
    assert.throws(() => assertRecordIdentity(["a"], "x", data), identityError());
  }
});
