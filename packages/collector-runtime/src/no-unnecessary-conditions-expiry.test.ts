// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the stale Biome override exits nonzero without leaving its temporary repro", {
  skip: process.platform === "win32",
}, () => {
  const sandbox = mkdtempSync(join(tmpdir(), "collector-biome-check-"));
  try {
    const scriptDir = join(sandbox, "scripts");
    const binDir = join(sandbox, "node_modules", ".bin");
    const scratch = join(sandbox, "tmp");
    mkdirSync(scriptDir);
    mkdirSync(binDir, { recursive: true });
    mkdirSync(scratch);
    const name = "check-no-unnecessary-conditions-expiry.ts";
    copyFileSync(new URL(`../scripts/${name}`, import.meta.url), join(scriptDir, name));
    writeFileSync(join(binDir, "biome"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const result = spawnSync(process.execPath, [join(scriptDir, name)], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: scratch },
      timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /policy in biome\.jsonc is STALE/u);
    assert.deepEqual(readdirSync(scratch), []);
  } finally {
    rmSync(sandbox, { force: true, recursive: true });
  }
});
