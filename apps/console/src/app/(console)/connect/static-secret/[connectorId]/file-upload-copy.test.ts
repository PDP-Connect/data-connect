// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { numberOfFolderFiles } from "./file-upload-copy.ts";

test("the file in use says what came with it", () => {
  const file = { path: "messages.db" };
  assert.equal(numberOfFolderFiles({ files: [file] }), 0);
  assert.equal(numberOfFolderFiles({ files: [file, { archive: true, path: "Media.zip" }] }), null);
  assert.equal(numberOfFolderFiles({ files: [file, { path: "Media/a.jpg" }] }), 1);
  assert.equal(numberOfFolderFiles({ files: [], folder: { file_count: 12_346 } }), 12_345);
  assert.equal(numberOfFolderFiles({ files: [file], folder: { file_count: 1 }, reused_primary: true }), 1);
});
