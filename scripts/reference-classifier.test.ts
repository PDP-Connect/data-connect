// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { load } from "js-yaml"
import { describe, expect, it } from "vitest"

const root = resolve(import.meta.dirname, "..")
const workflow = load(readFileSync(join(root, ".github/workflows/reference-implementation.yml"), "utf8")) as {
  jobs: { classify: { steps: Array<{ id?: string; run?: string }> } }
}
const classify = workflow.jobs.classify.steps.find((step) => step.id === "changes")?.run ?? ""

function selectedFor(path: string): string {
  const dir = mkdtempSync(join(tmpdir(), "reference-classify-"))
  try {
    writeFileSync(join(dir, "changed"), `${path}\n`)
    writeFileSync(join(dir, "git"), `#!/bin/sh\ncat "${join(dir, "changed")}"\n`)
    chmodSync(join(dir, "git"), 0o755)
    const output = join(dir, "output")
    writeFileSync(output, "")
    execFileSync("bash", ["-c", classify], {
      env: { BASE_SHA: "base", HEAD_SHA: "head", EVENT_NAME: "pull_request", GITHUB_OUTPUT: output, RUNNER_TEMP: dir, PATH: `${dir}:${process.env.PATH ?? ""}` },
      stdio: "ignore",
    })
    return readFileSync(output, "utf8").trim()
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}

describe("reference workflow classifier", () => {
  it.each([
    "apps/console/src/styles/ink-carbon.css",
    "apps/console/src/styles/grammar-tokens.css",
    "reference-implementation/vendor/brand/styles/tokens/approval-type.css",
    "reference-implementation/server/hosted-ui-tokens.generated.css",
    "public/desktop-ui-tokens.generated.css",
    "scripts/ci-test-resource-sampler.mjs",
    "scripts/ci-test-resource-sampler.test.mjs",
  ])("selects reference shards for %s", (path) => {
    expect(selectedFor(path)).toBe("reference_impacting=true")
  })

  it("does not select reference shards for an unrelated console component", () => {
    expect(selectedFor("apps/console/src/components/example.tsx")).toBe("reference_impacting=false")
  })
})
