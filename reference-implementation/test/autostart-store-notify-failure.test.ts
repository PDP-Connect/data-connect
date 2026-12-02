// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAutostartStore } from "../server/autostart-store.ts";

test("autostart waits for the desktop result even if post-write notification throws", async () => {
  const dir = await mkdtemp(join(tmpdir(), "autostart-observed-"));
  try {
    const results = join(dir, "autostart-results");
    const commands = join(dir, "autostart-commands");
    await mkdir(results);
    const store = createAutostartStore(dir, () => {
      const [file] = readdirSync(commands);
      const { commandId, kind, desiredEnabled } = JSON.parse(readFileSync(join(commands, file!), "utf8"));
      writeFileSync(join(results, file!), JSON.stringify({
        commandId, kind, desiredEnabled, status: "succeeded", enabled: desiredEnabled, error: null,
      }));
      throw new Error("post-publication notification failed");
    }, { pollIntervalMs: 1, timeoutMs: 2000 });
    assert.deepEqual(await store.requestChange(true), {enabled: true, pending: false, error: null});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
