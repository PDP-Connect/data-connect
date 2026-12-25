// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

test("a missing scratch parent reports the original startup error only", () => {
  const root = mkdtempSync(join(tmpdir(), "e2e-startup-"))
  try {
    const result = spawnSync(process.execPath, [
      "--unhandled-rejections=strict",
      "--input-type=module",
      "-e",
      `
        const { runOwnedHarness } = await import(${JSON.stringify(new URL("./harness.mjs", import.meta.url).href)})
        try {
          await runOwnedHarness(() => { throw new Error("start must not run") })
          process.exitCode = 2
        } catch (error) {
          if (error.code !== "ENOENT") throw error
          console.log("ORIGINAL_STARTUP_ERROR")
        }
      `,
    ], { encoding: "utf8", env: { ...process.env, TEST_TMPDIR: join(root, "not-created") }, timeout: 5000 })
    assert.ifError(result.error)
    assert.match(result.stdout, /ORIGINAL_STARTUP_ERROR/)
    assert.equal(result.status, 0, result.stderr)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
