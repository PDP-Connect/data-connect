// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { importantViewScenes } from "./scenes/important-views.ts"
import { findChromium, shoot } from "./shoot.ts"
import { consoleBuildId, repoRoot } from "./stack.ts"

test("the large-account picker shows the whole approval title and distinguishable duration buttons on a phone", {
  skip: !consoleBuildId(repoRoot) && "no console build",
  timeout: 180_000,
}, async () => {
  const scene = importantViewScenes.find(({ id }) => id === "approval-picker-large")
  assert.ok(scene)
  const out = await mkdtemp(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "approval-picker-"))
  try {
    const { records, failures } = await shoot({
      chromium: findChromium(),
      codeRev: "test",
      jobs: 1,
      loading: false,
      log: () => {},
      out,
      scenes: [scene],
      sizes: ["phone"],
      states: {},
      themes: ["dark"],
    })
    assert.deepEqual(failures, [])
    assert.equal(records.length, scene.pages.length)
    const defects = records.flatMap(shot => shot.checks.filter(finding =>
      (finding.rule === "cut-off" && finding.detail.includes("34 data sources")) ||
      (finding.rule === "control-boundary" && /24 hours|90 days|1 year|Until I remove it|Pick a date/.test(finding.detail)),
    ))
    assert.deepEqual(defects.map(finding => finding.detail), [])
  } finally {
    await rm(out, { recursive: true, force: true })
  }
})
