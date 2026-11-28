// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { claim, claimDirectory, releaseClaim } from "./claims.ts"

const scratch = () => mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-claims-"))

test("a claim is held until released, and a live owner keeps it", () => {
  const dir = scratch()
  try {
    const file = join(dir, "18700")
    assert.equal(claim(file, "port"), true)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, process.pid)
    assert.equal(claim(file, "port"), false)
    releaseClaim(file)
    assert.equal(existsSync(file), false)
    assert.equal(claim(file, "port"), true)
    releaseClaim(file)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("a dead owner's claim is taken over", () => {
  const dir = scratch()
  try {
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" })
    const file = join(dir, "18701")
    writeFileSync(file, JSON.stringify({ pid: Number(dead.stdout), what: "port" }))
    assert.equal(claim(file, "port"), true)
    releaseClaim(file)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("of many processes racing for one claim, exactly one wins, and its claim goes when it exits", () => {
  const dir = scratch()
  try {
    const file = join(dir, "18702")
    const racer = `import { claim } from ${JSON.stringify(join(import.meta.dirname, "claims.ts"))}\nconst won = claim(${JSON.stringify(file)}, "race")\nprocess.stdout.write(won ? "won" : "lost")\nawait new Promise(done => setTimeout(done, 300))\n`
    const script = join(dir, "racer.mts")
    writeFileSync(script, racer)
    const runs = execFileSync(
      "bash",
      ["-c", `for i in 1 2 3 4 5 6; do ${JSON.stringify(process.execPath)} --import tsx ${JSON.stringify(script)} & done; wait`],
      { encoding: "utf8" }
    )
    assert.equal(runs.match(/won/g)?.length, 1, runs)
    assert.equal(existsSync(file), false, "the winner released its claim on exit")
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("an output directory has one writer", () => {
  const dir = scratch()
  try {
    const release = claimDirectory(dir)
    assert.throws(() => claimDirectory(dir), /Another scenes run/)
    release()
    claimDirectory(dir)()
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})
