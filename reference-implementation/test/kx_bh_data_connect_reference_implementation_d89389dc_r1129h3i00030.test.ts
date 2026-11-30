// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAutostartStore } from "../server/autostart-store.ts";

test("autostart does not acknowledge a desktop result received after the wait deadline", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "autostart-deadline-"));
  let lateResult: ReturnType<typeof setTimeout> | undefined;
  t.after(async () => {
    clearTimeout(lateResult);
    await rm(dir, { recursive: true, force: true });
  });

  const resultDir = join(dir, "autostart-results");
  mkdirSync(resultDir);
  const store = createAutostartStore(dir, () => {
    const [name] = readdirSync(join(dir, "autostart-commands"));
    assert.ok(name);
    lateResult = setTimeout(() => {
      writeFileSync(
        join(resultDir, name),
        JSON.stringify({
          commandId: name.slice(0, -5),
          kind: "set_autostart_enabled",
          desiredEnabled: true,
          status: "succeeded",
          enabled: true,
          error: null,
        })
      );
    }, 120);
  }, { pollIntervalMs: 240, timeoutMs: 40 });

  await assert.rejects(store.requestChange(true), /Autostart change was not applied by the desktop app within 0\.04s/);
});
