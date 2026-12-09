// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { APPROVAL_SECTION_ORDER, approvalSections } from "./approval-words.ts";

test("approval section order is identity, duration, after, read, independent of insertion order", () => {
  assert.deepEqual(APPROVAL_SECTION_ORDER, ["identity", "duration", "after", "read"]);
  assert.deepEqual(approvalSections({ read: 4, after: 3, duration: 2, identity: 1 }), [1, 2, 3, 4]);
});
