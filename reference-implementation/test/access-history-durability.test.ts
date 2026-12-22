// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { accessHistoryDurability } from "../server/access-history-durability.ts";

test("both storage backends explain undetected restore and the owner's next steps", () => {
  for (const backend of ["sqlite", "postgres"] as const) {
    const result = accessHistoryDurability(backend);
    assert.equal(result.backend, backend);
    assert.deepEqual(result.detected_restore_paths, []);
    const words = result.statement.join(" ");
    for (const expected of ["does not notice", "access again", "deletion", "one-time permission", "sign-in code", "renewal key", "check your list of apps"]) {
      assert.ok(words.includes(expected), expected);
    }
    assert.match(words, /lost unless/);
    assert.doesNotMatch(words, /survives? the loss of (that|the) disk/i);
  }
  assert.match(accessHistoryDurability("sqlite").statement.join(" "), /database on this server’s disk/);
  assert.match(accessHistoryDurability("postgres").statement.join(" "), /cannot verify that/);
});
