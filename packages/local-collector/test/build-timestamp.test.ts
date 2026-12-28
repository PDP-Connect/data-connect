// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { resolveBuildTimestamp } from "../scripts/build-timestamp.ts";

for (const value of ["2026-99-01T00:00:00.000Z", "2026-02-30T00:00:00.000Z", "2026-01-01T25:00:00.000Z"]) {
  test(`rejects ${value} with the variable name and original value`, () => {
    assert.throws(() => resolveBuildTimestamp(value), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes("PDPP_BUILD_TIMESTAMP"), error.message);
      assert.ok(error.message.includes(value), error.message);
      return true;
    });
  });
}

test("preserves canonical timestamps and existing surrounding-space handling", () => {
  const valid = "2028-02-29T12:34:56.789Z";
  assert.equal(resolveBuildTimestamp(valid), valid);
  assert.equal(resolveBuildTimestamp(" " + valid + " "), valid);
});

test("absent or differently shaped values keep the existing current-time fallback", () => {
  for (const value of [undefined, "", "2026-01-01", "2026-01-01T00:00:00Z"]) {
    const before = Date.now();
    const actual = Date.parse(resolveBuildTimestamp(value));
    assert.ok(actual >= before && actual <= Date.now());
  }
});
