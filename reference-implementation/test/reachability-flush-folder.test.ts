// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { flushFolder } from "../server/reachability/flush-folder.ts";

test("a folder is flushed everywhere but on Windows, and a failed flush is an error", async () => {
  const folder = await mkdtemp(join(tmpdir(), "pdpp-flush-folder-"));
  try {
    await flushFolder(folder, "linux");
    // A folder that is not there cannot be opened: only the system that must not try reports nothing.
    await assert.rejects(flushFolder(join(folder, "missing"), "linux"), { code: "ENOENT" });
    await flushFolder(join(folder, "missing"), "win32");
  } finally {
    await rm(folder, { force: true, recursive: true });
  }
});
