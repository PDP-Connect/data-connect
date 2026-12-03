// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { beginUpload, uploadsInProgress } from "./uploads-in-progress.ts";

test("an upload counts from its start until its end", () => {
  assert.deepEqual(uploadsInProgress(), []);
  const endA = beginUpload("a.zip");
  const endB = beginUpload("b.zip");
  assert.deepEqual(uploadsInProgress(), ["a.zip", "b.zip"]);
  endA();
  endA();
  assert.deepEqual(uploadsInProgress(), ["b.zip"]);
  endB();
  assert.deepEqual(uploadsInProgress(), []);
});
