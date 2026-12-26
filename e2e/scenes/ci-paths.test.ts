// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { load } from "js-yaml"

const workflow = load(readFileSync(new URL("../../.github/workflows/scene-checks.yml", import.meta.url), "utf8")) as {
  jobs: { classify: { steps: Array<{ id?: string; run?: string }> } }
}
const classify = workflow.jobs.classify.steps.find(step => step.id === "changes")?.run
assert.ok(classify)

for (const [path, expected] of [
  ["packages/collector-runtime/package.json", true],
  ["src/lib/open-resource.ts", true],
  ["docs/architecture.md", false],
] as const) {
  test(`scene classifier returns ${expected} for ${path}`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "scene-classify-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const output = join(dir, "output")
    execFileSync("bash", ["-c", `git() { printf '%s\\n' "$CHANGED_PATH"; }\n${classify}`], {
      env: { BASE_SHA: "base", HEAD_SHA: "head", EVENT_NAME: "pull_request", GITHUB_OUTPUT: output, RUNNER_TEMP: dir, CHANGED_PATH: path },
    })
    assert.equal((await readFile(output, "utf8")).trim(), `scene_impacting=${expected}`)
  })
}
