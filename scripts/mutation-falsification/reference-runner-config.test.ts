// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The reference-implementation cohort runs its tests inside Stryker's sandbox,
// a copy of the cohort tree. Two settings decide whether that copy can run the
// tests the way the cohort's own suite does, and on PR #141 both were wrong:
//
//   - `ignorePatterns` left out `openapi/`, which a selected test reads, so the
//     test failed with ENOENT in the sandbox while passing in the repository.
//   - Stryker's default `disableTypeChecks` rewrote every test-tree JavaScript
//     and TypeScript file to prepend `// @ts-nocheck`. A rewritten file loses its
//     mode, and the Slack stub the compiled-Slack tests execute directly lost
//     its executable bit.
//
// A third setting decides whether Stryker hears the result: the command
// runner's `exec` kills a command whose output passes 1 MiB.
//
// Any one of these rejects the baseline, which makes every mutant inconclusive.

import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const COHORT_ROOT = "reference-implementation"

function testSources(directory: string): string[] {
  const sources: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      sources.push(...testSources(path))
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
      sources.push(path)
    }
  }
  return sources
}

describe("reference-implementation mutation test selection", () => {
  // The configuration reads the selection files relative to the directory Stryker
  // runs in, when it is imported. Each case imports it from a scratch directory.
  const CONFIG = join(process.cwd(), "reference-implementation/stryker.config.mjs")

  function importConfigWith(files: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
    const directory = mkdtempSync(join(tmpdir(), "reference-selection-"))
    try {
      mkdirSync(join(directory, "reports/mutation/reference-implementation"), { recursive: true })
      for (const [name, contents] of Object.entries(files)) {
        writeFileSync(join(directory, "reports/mutation/reference-implementation", name), contents)
      }
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", `const { default: c } = await import(${JSON.stringify(CONFIG)}); process.stdout.write(c.commandRunner.command)`],
        { cwd: directory, encoding: "utf8" }
      )
      return { status: result.status, stdout: result.stdout, stderr: result.stderr }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  it("runs the listed tests, and only those", () => {
    const result = importConfigWith({ "selected-tests.txt": "test/a.test.ts\ntest/b.test.ts\n", "selection-outcome.txt": "selected\n" })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("--test test/a.test.ts test/b.test.ts ")
    expect(result.stdout).not.toContain("test/**/*.test.ts")
  })

  it("falls back to the whole suite only for an empty list whose outcome says nothing was requested", () => {
    const result = importConfigWith({ "selected-tests.txt": "", "selection-outcome.txt": "whole_cohort\n" })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("test/**/*.test.ts")
  })

  it("refuses an empty list with no outcome beside it, rather than running the raw glob", () => {
    const result = importConfigWith({ "selected-tests.txt": "" })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("selection-outcome.txt is missing")
  })

  it("refuses an empty list whose outcome is not 'whole_cohort'", () => {
    for (const outcome of ["none_runnable", "no_traceable_test"]) {
      const result = importConfigWith({ "selected-tests.txt": "", "selection-outcome.txt": `${outcome}\n` })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/refusing to fall back to the cohort's whole suite/)
    }
  })

  it("still runs the whole suite when no selection files exist, as a local run does", () => {
    const result = importConfigWith({})
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("test/**/*.test.ts")
  })
})

describe("reference-implementation mutation sandbox", () => {
  it("copies files unrewritten, so executable test fixtures keep their mode", async () => {
    const configPath = "../../reference-implementation/stryker.config.mjs"
    const { default: config } = await import(configPath)
    // No checker runs in this cohort, so the header would protect nothing.
    expect(config.checkers).toEqual([])
    expect(config.disableTypeChecks).toBe(false)
  })

  it("runs one trial at a time, so a trial is timed under the conditions its limit was measured in", async () => {
    const configPath = "../../reference-implementation/stryker.config.mjs"
    const { default: config } = await import(configPath)
    // Stryker's trial limit is derived from a dry run that runs alone. Each
    // trial already runs a process per test file, so with several workers the
    // trials compete for the same CPUs and outlive a limit measured without
    // them: on PR #494 every one of 144 mutants timed out.
    expect(config.concurrency).toBe(1)
  })

  it("does not ignore a directory that a cohort test reads", async () => {
    const configPath = "../../reference-implementation/stryker.config.mjs"
    const { default: config } = await import(configPath)
    const plainDirectories = (config.ignorePatterns as string[]).filter(
      (pattern) => !/[*?[\]{}!]/.test(pattern)
    )
    const offenders: string[] = []
    for (const path of testSources(join(COHORT_ROOT, "test"))) {
      const source = readFileSync(path, "utf8")
      for (const directory of plainDirectories) {
        if (source.includes(`../${directory}/`)) {
          offenders.push(`${path} reads ${directory}/`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it("hands Stryker a bounded tail of the output and the command's own exit status", async () => {
    const configPath = "../../reference-implementation/stryker.config.mjs"
    const { default: config } = await import(configPath)
    // A stand-in `node` that prints 2 MiB, well past exec's 1 MiB limit, ends
    // with the line a reader needs, and fails the way a failing suite does.
    const bin = mkdtempSync(join(tmpdir(), "pdpp-bounded-output-"))
    try {
      const fakeNode = join(bin, "node")
      writeFileSync(
        fakeNode,
        `#!/bin/sh\nhead -c 2097152 /dev/zero | tr '\\0' x\necho\necho "failing tests: the last line" >&2\nexit 3\n`
      )
      chmodSync(fakeNode, 0o755)
      const run = spawnSync("/bin/sh", ["-c", config.commandRunner.command], {
        cwd: bin,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        maxBuffer: 8 * 1024 * 1024,
      })
      expect(run.status).toBe(3)
      expect(run.stdout.length).toBeLessThan(1024 * 1024)
      expect(run.stdout.toString().trimEnd().endsWith("failing tests: the last line")).toBe(true)
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })
})
