// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { folderInUse } from "./file-upload-copy.ts";

test("the file in use says what came with it", () => {
  const file = { path: "messages.db" };
  assert.equal(folderInUse({ files: [file] }), "without a folder");
  assert.equal(folderInUse({ files: [file, { archive: true, path: "Media.zip" }] }), "with a ZIP");
  assert.equal(folderInUse({ files: [file, { path: "Media/a.jpg" }] }), "with a folder of 1 file");
  assert.equal(folderInUse({ files: [], folder: { file_count: 12_346 } }), "with a folder of 12,345 files");
});
