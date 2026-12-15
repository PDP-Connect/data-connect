// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const connector = fileURLToPath(new URL("./scene-connector.mjs", import.meta.url))

test("the scene connector sends every message of a long run before it exits, even to a slow reader", async () => {
  const scratch = process.env.TEST_TMPDIR ?? join(homedir(), ".tmp")
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, "scene-connector-flush-"))
  try {
    // About 400 KB, well past one pipe buffer (64 KB): the shape of a source such as GroupMe with a year of messages.
    const records = Array.from({ length: 1500 }, (_, index) => ({ type: "RECORD", stream: "messages", key: `m${index}`, data: { text: "x".repeat(200) } }))
    writeFileSync(join(dir, "1.json"), JSON.stringify({ messages: [...records, { type: "DONE", status: "succeeded" }] }))
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { replayQueue } from ${JSON.stringify(connector)}; await replayQueue(${JSON.stringify(dir)})`], { stdio: ["pipe", "pipe", "inherit"] })
    child.stdin.write(`${JSON.stringify({ type: "START", scope: { streams: [{ name: "messages" }] } })}\n`)
    const exited = new Promise<number | null>(done => child.on("close", done))
    await delay(500) // the server reads later than the connector writes
    let output = ""
    for await (const chunk of child.stdout) output += chunk
    assert.equal(await exited, 0)
    const lines = output.trim().split("\n").map(line => JSON.parse(line) as { type: string })
    assert.equal(lines.filter(line => line.type === "RECORD").length, 1500)
    assert.equal(lines.at(-1)?.type, "DONE")
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})
