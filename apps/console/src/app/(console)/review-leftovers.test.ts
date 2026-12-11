// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("sync history identifies the contents of both technical folds", async () => {
  const source = await read("./syncs/syncs-view.tsx");
  assert.match(source, />Sync information<\/summary>/);
  assert.match(source, />Data source health and setup<\/summary>/);
});

test("sync history recovery identifies its server help", async () => {
  const source = await read("./syncs/source-technical-overview.tsx");
  assert.match(source, />Server connection help<\/summary>/);
});
