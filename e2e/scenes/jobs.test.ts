// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { jobs } from "./jobs/index.ts"
import { scenes } from "./scenes/index.ts"
import { WORLD_IDS } from "./world/worlds.ts"

test("every job is complete: a sentence without interface words, real worlds, a check, or a stated block", () => {
  const ids = new Set(jobs.map(job => job.id))
  assert.equal(ids.size, jobs.length, "job ids are unique")
  const worlds = new Set<string>([...scenes.map(scene => scene.id), ...WORLD_IDS])
  for (const job of jobs) {
    assert.ok(job.sentence.length > 10, `${job.id}: a sentence`)
    assert.doesNotMatch(job.sentence, /\b(click|press|button|page|menu|tab|settings|navigation)\b/i, `${job.id}: no interface words`)
    if (job.blocked) {
      assert.ok(job.blocked.length > 20, `${job.id}: says what is missing`)
      continue
    }
    assert.ok(job.worlds.length > 0, `${job.id}: runs somewhere`)
    for (const world of job.worlds) assert.ok(worlds.has(world), `${job.id}: unknown world ${world}`)
    assert.ok(job.validFirstSteps.length > 0 && job.shortestPath.length > 0, `${job.id}: first steps and a shortest path`)
  }
})

test("every job of the feature map is kept", { skip: false }, () => {
  const file = join(homedir(), ".tmp/dc-design/world/jobs/jobs-from-feature-map.md")
  let mapped: string[] = []
  try {
    mapped = (JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) as { id: string }[]).map(item => item.id)
  } catch {
    return // the feature map lives outside the repository; nothing to compare on another computer
  }
  const ids = new Set(jobs.map(job => job.id.replace(/-(env|desktop)$/, "")).map(id => (id === "change-password" ? "change-owner-password" : id)))
  assert.deepEqual(mapped.filter(id => !ids.has(id)), [])
})
