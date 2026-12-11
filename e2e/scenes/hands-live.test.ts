// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The hands on a real world: an act on a number the walker was not shown is refused as stale,
 * the refused step is in the trace with its error, and the trace outlives the world.
 * Skipped when the console is not built.
 */

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { consoleBuildId, repoRoot } from "./stack.ts"
import { DEFAULT_DIALS } from "./world/dials.ts"

process.env.TEST_TMPDIR ??= join(homedir(), ".tmp/dc-scenes-scratch")
mkdirSync(process.env.TEST_TMPDIR, { recursive: true })

test("a stale act is refused, traced with its error, and the trace outlives the world", { skip: !consoleBuildId(repoRoot) && "no console build", timeout: 240_000 }, async () => {
  const { call, startWorld, stopWorld } = await import("./hands/commands.ts")
  const world = await startWorld({ codeRoot: repoRoot, dials: DEFAULT_DIALS, minutes: 5, scene: "settings-default" })
  try {
    const shown = await call(world.id, "/see")
    assert.ok(shown.body.observation >= 1)
    const missing = await call(world.id, "/act", { args: ["press", "999"] })
    assert.equal(missing.status, 409)
    assert.equal(missing.body.error.code, "stale")
    const old = await call(world.id, "/act", { args: ["press", "1"], observation: shown.body.observation - 1 })
    assert.equal(old.body.error.code, "stale", "an act on an older screen is refused")
  } finally {
    await stopWorld(world.id)
  }
  const trace = readFileSync(join(world.runDir as string, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  assert.ok(trace.some(step => step.command === "act press 999" && /not the control/.test(step.error)), "the refused step is traced")
  assert.ok(existsSync(world.runDir as string), "the run's trace stays after the world stops")
})
