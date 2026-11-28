// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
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
    // Held until all six have decided (see the takeover race below for why).
    const decided = join(dir, "decided")
    const racer = `import { claim } from ${JSON.stringify(join(import.meta.dirname, "claims.ts"))}\nimport { appendFileSync, readFileSync } from "node:fs"\nconst won = claim(${JSON.stringify(file)}, "race")\nprocess.stdout.write(won ? "won" : "lost")\nappendFileSync(${JSON.stringify(decided)}, "x")\nconst until = Date.now() + 60000\nwhile (Date.now() < until && readFileSync(${JSON.stringify(decided)}, "utf8").length < 6) await new Promise(done => setTimeout(done, 50))\n`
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

test("of many processes taking over a dead owner's claim, exactly one wins", () => {
  const dir = scratch()
  try {
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" })
    const file = join(dir, "18703")
    writeFileSync(file, JSON.stringify({ pid: Number(dead.stdout), what: "port" }))
    // Each racer holds its result until all eight have decided: a winner that exits early releases the
    // claim, and a racer still starting up (slow on a loaded machine) would then win it fairly.
    const decided = join(dir, "decided")
    const racer = `import { claim } from ${JSON.stringify(join(import.meta.dirname, "claims.ts"))}\nimport { appendFileSync, readFileSync } from "node:fs"\nconst won = claim(${JSON.stringify(file)}, "race")\nprocess.stdout.write(won ? "won" : "lost")\nappendFileSync(${JSON.stringify(decided)}, "x")\nconst until = Date.now() + 60000\nwhile (Date.now() < until && readFileSync(${JSON.stringify(decided)}, "utf8").length < 8) await new Promise(done => setTimeout(done, 50))\n`
    const script = join(dir, "racer.mts")
    writeFileSync(script, racer)
    const runs = execFileSync("bash", ["-c", `for i in 1 2 3 4 5 6 7 8; do ${JSON.stringify(process.execPath)} --import tsx ${JSON.stringify(script)} & done; wait`], { encoding: "utf8" })
    assert.equal(runs.match(/won/g)?.length, 1, runs)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("a claim whose pid now belongs to another process is taken over; a half-made one only once it is old", () => {
  const dir = scratch()
  try {
    const reused = join(dir, "18704")
    // Our own pid, but a start time that is not ours: the owner that wrote it is gone.
    writeFileSync(reused, JSON.stringify({ pid: process.pid, start: "1", what: "port" }))
    assert.equal(claim(reused, "port"), true)
    releaseClaim(reused)
    const half = join(dir, "18705")
    writeFileSync(half, "")
    assert.equal(claim(half, "port"), false, "a claim being written is held")
    utimesSync(half, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    assert.equal(claim(half, "port"), true, "an abandoned half-made claim is taken over")
    releaseClaim(half)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})
