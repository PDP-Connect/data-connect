// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { countWords } from "@pdpp/display/plain-words";
import { recordCountLabel } from "./record-count-label.ts";

test("en-US record counts keep their existing literal value, grouping, and unit", () => {
  for (const count of [-1, 0, 1, 2, 999, 1000, 1204, 1_000_000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(countWords(count, { one: "record", other: "records" }, "en-US"), recordCountLabel(count), String(count));
  }
});
