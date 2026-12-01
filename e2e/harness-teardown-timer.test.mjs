// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"

test("a completed process group leaves no teardown timer keeping the harness alive", () => {
  const harness = new URL("./harness.mjs", import.meta.url).href
  const program = `
    import { stopProcess } from ${JSON.stringify(harness)}
    // No real process is signaled: the synthetic group has already exited.
    process.kill = (_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" })
      return true
    }
    await stopProcess({ pid: 123, completion: Promise.resolve() })
    console.log("stopped")
  `
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    encoding: "utf8",
    timeout: 3_000,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "stopped")
})
