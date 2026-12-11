// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * World bookkeeping and the switcher's proxy: a world being created survives `ls`; a proxy
 * stops forwarding the moment its world is gone, so a reused port is never served.
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const scratch = () => mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-registry-"))

test("ls leaves a world that is still being created alone, and clears a dead one", async () => {
  const dir = scratch()
  process.env.SCENE_WORLDS_HOME = dir
  try {
    const { listWorlds, newWorldId, worldHome } = await import(`./hands/registry.ts?home=${Date.now()}`)
    const starting = newWorldId() as string
    // No state.json yet: the host has not started. Our claim on the id is live.
    assert.deepEqual(listWorlds(), [])
    assert.equal(existsSync(worldHome(starting)), true, "a starting world's folder survives ls")
    // A world whose host died is cleared.
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" })
    const { mkdirSync } = await import("node:fs")
    mkdirSync(join(dir, "w9"))
    writeFileSync(join(dir, "w9", "state.json"), JSON.stringify({ id: "w9", pid: Number(dead.stdout), scene: "x", startedAt: "t", status: "ready" }))
    listWorlds()
    assert.equal(existsSync(join(dir, "w9")), false)
  } finally {
    delete process.env.SCENE_WORLDS_HOME
    rmSync(dir, { force: true, recursive: true })
  }
})

test("a proxy answers 410 and closes once its world is gone, even if the port is reused", async () => {
  const { startProxy } = await import("./hands/switcher.ts")
  const { takePorts, releasePorts } = await import("./stack.ts")
  const [targetPort, proxyPort] = await takePorts(2)
  const target = createServer((_, res) => res.end("world one")).listen(targetPort!, "127.0.0.1")
  let alive = true
  let closed = false
  const proxy = await startProxy(proxyPort!, "127.0.0.1", new URL(`http://127.0.0.1:${targetPort}`), () => alive, () => {
    closed = true
  })
  try {
    assert.equal(await (await fetch(`http://127.0.0.1:${proxyPort}/`)).text(), "world one")
    // The world stops; something else takes its port.
    alive = false
    await new Promise(done => target.close(done))
    const intruder = createServer((_, res) => res.end("someone else")).listen(targetPort!, "127.0.0.1")
    const answer = await fetch(`http://127.0.0.1:${proxyPort}/`)
    assert.equal(answer.status, 410)
    assert.equal(closed, true)
    await new Promise(done => intruder.close(done))
  } finally {
    proxy.close()
    releasePorts([targetPort!, proxyPort!])
  }
})
