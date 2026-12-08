// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The attempt bound: a revision too large for one attempt mutates a bounded,
// recorded sample instead of running until the job is killed.
//
// The properties that keep a partial attempt honest are checked here:
//   - a revision within the bound is unchanged (`complete`);
//   - a sample never includes a file that no selected test exercises, since
//     every mutant in it would be a false survivor;
//   - every deferred file is named in the intent, and the intent digest covers
//     the completeness record, so a partial packet cannot pass as complete;
//   - the sample is reproducible for one head and moves with the next.

import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  type CohortDefinition,
  exercisedCandidates,
  freezeIntent,
  type IntentPacket,
  parseNameStatusZ,
  relativeImports,
  sampleAttempt,
  verifyIntentDigest,
} from "./select-pr-files.ts"

const referenceCohort: CohortDefinition = {
  name: "reference-implementation",
  root: "reference-implementation",
  productionPrefixes: ["reference-implementation/server/"],
}

const executionInputs = {
  cohortRoot: "reference-implementation",
  configDigest: `sha256:${"0".repeat(64)}`,
  toolVersion: "10.0.0",
  runtimeVersion: "v24.21.0",
  lockfileDigests: [],
}

function scopeOf(lines: Record<string, number>): IntentPacket["scope"] {
  return Object.entries(lines).map(([path, count]) => ({
    path,
    kind: "changed_ranges" as const,
    ranges: [{ startLine: 1, endLine: count }],
  }))
}

describe("relativeImports", () => {
  it("resolves static, re-export, dynamic and extensionless imports against the module", () => {
    const source = [
      'import { a } from "../server/a.ts"',
      'export { b } from "./helpers/b.ts"',
      'const c = await import("../server/c.ts")',
      'import d from "../server/d"',
      'import assert from "node:assert"',
      'import { e } from "@pdpp/elsewhere"',
    ].join("\n")
    expect(relativeImports("test/x.test.ts", source)).toEqual([
      "server/a.ts",
      "server/c.ts",
      "server/d",
      "server/d.ts",
      "test/helpers/b.ts",
    ])
  })
})

describe("relativeImports and erased type-only syntax", () => {
  it("ignores imports and re-exports that type stripping removes", () => {
    const source = [
      'import type { A } from "../server/type-only.ts"',
      'import { type B, type C } from "../server/inline-type-only.ts"',
      'import { type D, value } from "../server/mixed.ts"',
      'export type { E } from "../server/export-type-only.ts"',
      'export { type F } from "../server/export-inline-type-only.ts"',
      'import "../server/side-effect.ts"',
    ].join("\n")
    expect(relativeImports("test/x.test.ts", source)).toEqual([
      "server/mixed.ts",
      "server/side-effect.ts",
    ])
  })

  it("does not reach a file a helper only re-exports types from", () => {
    const modules: Record<string, string> = {
      "test/a.test.ts": 'import { helper } from "./helpers/h.ts"\nhelper()',
      "test/helpers/h.ts":
        'export type { Shape } from "../../server/shape.ts"\nexport function helper() {}',
    }
    expect(
      exercisedCandidates(
        "test/a.test.ts",
        new Set(["server/shape.ts"]),
        (path) => path.startsWith("test/"),
        (path) => modules[path]
      )
    ).toEqual([])
  })
})

describe("exercisedCandidates", () => {
  const modules: Record<string, string> = {
    "test/a.test.ts": 'import "../server/a.ts"\nimport "./helpers/h.ts"',
    "test/helpers/h.ts": 'import "../../server/b.ts"',
    "server/a.ts": 'import "./c.ts"',
    "server/c.ts": "",
  }
  const isSupport = (path: string): boolean => path.startsWith("test/")
  const read = (path: string): string | undefined => modules[path]

  it("follows test-support modules and stops at the first production file", () => {
    const candidates = new Set(["server/a.ts", "server/b.ts", "server/c.ts"])
    // `server/c.ts` is reached only through production code, which is not
    // followed: otherwise one import of a server entrypoint relates every test
    // to every file.
    expect(exercisedCandidates("test/a.test.ts", candidates, isSupport, read)).toEqual([
      "server/a.ts",
      "server/b.ts",
    ])
  })
})

describe("sampleAttempt", () => {
  const exercised: Record<string, string[]> = {
    "test/a.test.ts": ["server/a.ts"],
    "test/b.test.ts": ["server/b.ts"],
    "test/shared.test.ts": ["server/a.ts", "server/c.ts"],
  }
  const base = {
    scope: scopeOf({ "server/a.ts": 10, "server/b.ts": 10, "server/c.ts": 10, "server/untested.ts": 5 }),
    tests: Object.keys(exercised),
    exercisedBy: (test: string) => exercised[test] ?? [],
    wholeFileLines: () => 0,
    sampleKey: "head-1",
  }

  it("leaves a revision within the bound complete", () => {
    expect(sampleAttempt({ ...base, bound: { maxChangedLines: 35, maxTests: 3 } })).toEqual({
      kind: "complete",
    })
  })

  it("samples within both bounds, never takes an unexercised file, and runs only the exercising tests", () => {
    const sample = sampleAttempt({ ...base, bound: { maxChangedLines: 20, maxTests: 2 } })
    if (sample.kind !== "partial") {
      throw new Error("expected a partial sample")
    }
    expect(sample.paths.has("server/untested.ts")).toBe(false)
    expect(sample.completeness.changedLines.sampled).toBeLessThanOrEqual(20)
    expect(sample.tests.length).toBeLessThanOrEqual(2)
    expect(sample.paths.size).toBeGreaterThan(0)
    for (const path of sample.paths) {
      expect(sample.tests.some((test) => exercised[test]?.includes(path))).toBe(true)
    }
    for (const test of sample.tests) {
      expect(exercised[test]?.some((path) => sample.paths.has(path))).toBe(true)
    }
    expect(sample.completeness).toMatchObject({
      kind: "partial",
      bound: { maxChangedLines: 20, maxTests: 2 },
      sampleKey: "head-1",
      files: { sampled: sample.paths.size, total: 4 },
      changedLines: { total: 35 },
      tests: { sampled: sample.tests.length, total: 3 },
    })
  })

  it("says no_traceable_test when no selected test exercises any changed file", () => {
    const result = sampleAttempt({
      ...base,
      tests: ["test/unrelated.test.ts"],
      exercisedBy: () => [],
      bound: { maxChangedLines: 20, maxTests: 2 },
    })
    expect(result).toEqual({
      kind: "not_attempted",
      completeness: {
        kind: "not_attempted",
        reason: "no_traceable_test",
        bound: { maxChangedLines: 20, maxTests: 2 },
        files: { total: 4 },
        changedLines: { total: 35 },
        tests: { selected: 1, traced: 0 },
      },
    })
  })

  it("says no_candidate_fits_bound when tests are traced but no file fits both limits", () => {
    const result = sampleAttempt({ ...base, bound: { maxChangedLines: 5, maxTests: 3 } })
    expect(result).toMatchObject({
      kind: "not_attempted",
      completeness: {
        reason: "no_candidate_fits_bound",
        files: { total: 4 },
        tests: { selected: 3, traced: 3 },
      },
    })
  })

  it("is reproducible for one head and differs across heads", () => {
    const bound = { maxChangedLines: 10, maxTests: 3 }
    const first = sampleAttempt({ ...base, bound })
    const again = sampleAttempt({ ...base, bound })
    expect(again).toEqual(first)
    const picks = new Set<string>()
    for (let index = 0; index < 20; index += 1) {
      const sample = sampleAttempt({ ...base, bound, sampleKey: `head-${index}` })
      if (sample.kind === "partial") {
        for (const path of sample.paths) {
          picks.add(path)
        }
      }
    }
    expect(picks).toEqual(new Set(["server/a.ts", "server/b.ts", "server/c.ts"]))
  })
})

describe("freezeIntent with a sample", () => {
  it("defers every unsampled file by name and binds the completeness record into the digest", () => {
    const diff = parseNameStatusZ(
      "M\0reference-implementation/server/a.ts\0M\0reference-implementation/server/b.ts\0"
    )
    const hunks = new Map([
      ["reference-implementation/server/a.ts", [{ startLine: 1, endLine: 2 }]],
      ["reference-implementation/server/b.ts", [{ startLine: 3, endLine: 4 }]],
    ])
    const completeness = {
      kind: "partial" as const,
      bound: { maxChangedLines: 2, maxTests: 1 },
      sampleKey: "head",
      files: { sampled: 1, total: 2 },
      changedLines: { sampled: 2, total: 4 },
      tests: { sampled: 1, total: 2 },
    }
    const input = {
      cohort: referenceCohort,
      baseCommit: "base",
      headCommit: "head",
      diff,
      executionInputs,
      hunks,
    }
    const complete = freezeIntent(input)
    expect(complete.completeness).toEqual({ kind: "complete" })

    const partial = freezeIntent({ ...input, sample: { paths: new Set(["server/a.ts"]), completeness } })
    expect(partial.mutate).toEqual(["server/a.ts:1-2"])
    expect(partial.excluded).toContainEqual({
      path: "reference-implementation/server/b.ts",
      reason: "deferred_by_attempt_bound",
    })
    expect(partial.completeness).toEqual(completeness)
    expect(verifyIntentDigest(partial)).toBe(true)
    // A partial packet relabelled complete no longer verifies.
    expect(verifyIntentDigest({ ...partial, completeness: { kind: "complete" } })).toBe(false)
  })
})

// Executed through the real command line, as the workflow's intent step runs it.
describe("run-intent with an attempt bound", () => {
  const REPOSITORY_ROOT = process.cwd()
  const RUN_INTENT = resolve(REPOSITORY_ROOT, "scripts/mutation-falsification/run-intent.ts")
  let workspace: string

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "attempt-bound-"))
  })
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true })
  })

  function git(directory: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd: directory, encoding: "utf8" })
  }

  function write(directory: string, path: string, contents: string): void {
    mkdirSync(dirname(join(directory, path)), { recursive: true })
    writeFileSync(join(directory, path), contents)
  }

  /** Three changed server files; two tests exercise one each, one exercises none. */
  function repository(): string {
    const directory = mkdtempSync(join(workspace, "repo-"))
    git(directory, "init", "--quiet", ".")
    git(directory, "config", "user.email", "control@example.invalid")
    git(directory, "config", "user.name", "Executed Control")
    git(directory, "config", "commit.gpgsign", "false")
    for (const name of ["a", "b", "c"]) {
      write(directory, `reference-implementation/server/${name}.ts`, "export const value = 1\n")
    }
    write(directory, "reference-implementation/stryker.config.mjs", "export default {}\n")
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "base")
    for (const name of ["a", "b", "c"]) {
      write(directory, `reference-implementation/server/${name}.ts`, "export const value = 2\n")
    }
    write(
      directory,
      "reference-implementation/test/a.test.ts",
      'import { value } from "../server/a.ts"\nconsole.log(value)\n'
    )
    write(
      directory,
      "reference-implementation/test/helpers/b-helper.ts",
      'export { value } from "../../server/b.ts"\n'
    )
    write(
      directory,
      "reference-implementation/test/b.test.ts",
      'import { value } from "./helpers/b-helper.ts"\nconsole.log(value)\n'
    )
    write(directory, "reference-implementation/test/other.test.ts", "console.log(0)\n")
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "head")
    execFileSync("ln", ["-s", join(REPOSITORY_ROOT, "node_modules"), join(directory, "node_modules")])
    writeFileSync(join(directory, "package-lock.json"), readFileSync(join(REPOSITORY_ROOT, "package-lock.json")))
    return directory
  }

  function runIntent(directory: string, boundArguments: string[], omitOutcome = false) {
    const reports = join(directory, "reports/mutation/reference-implementation")
    mkdirSync(reports, { recursive: true })
    const base = git(directory, "rev-parse", "HEAD^").trim()
    const head = git(directory, "rev-parse", "HEAD").trim()
    writeFileSync(
      join(reports, "diff.nul"),
      git(directory, "diff", "--name-status", "-z", "--diff-filter=ACMRTD", base, head)
    )
    const stdout = execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        RUN_INTENT,
        "--cohort",
        "reference-implementation",
        "--cohort-root",
        "reference-implementation",
        "--config",
        "reference-implementation/stryker.config.mjs",
        "--prefixes",
        "reference-implementation/server/",
        "--base",
        base,
        "--head",
        head,
        "--diff",
        join(reports, "diff.nul"),
        "--out",
        join(reports, "intent.json"),
        "--selected-tests",
        join(reports, "selected-tests.txt"),
        ...(boundArguments.includes("--selection-outcome") || omitOutcome
          ? []
          : ["--selection-outcome", join(reports, "selection-outcome.txt")]),
        ...boundArguments,
      ],
      { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    )
    return {
      stdout,
      intent: JSON.parse(readFileSync(join(reports, "intent.json"), "utf8")) as IntentPacket,
      tests: readFileSync(join(reports, "selected-tests.txt"), "utf8").split("\n").filter(Boolean),
    }
  }

  it("runs the whole scope when the revision fits", () => {
    const { intent, tests } = runIntent(repository(), ["--max-changed-lines", "100", "--max-tests", "10"])
    expect(intent.completeness).toEqual({ kind: "complete" })
    expect(intent.mutate).toHaveLength(3)
    expect(tests).toEqual(["test/a.test.ts", "test/b.test.ts", "test/other.test.ts"])
  })

  it("freezes a partial sample whose tests exercise exactly the sampled files", () => {
    const { stdout, intent, tests } = runIntent(repository(), [
      "--max-changed-lines",
      "1",
      "--max-tests",
      "1",
    ])
    expect(stdout).toContain("partial attempt")
    expect(intent.completeness).toMatchObject({
      kind: "partial",
      files: { sampled: 1, total: 3 },
      changedLines: { sampled: 1, total: 3 },
    })
    expect(intent.mutate).toHaveLength(1)
    const sampled = intent.mutate[0]?.split(":")[0]
    expect(["server/a.ts", "server/b.ts"]).toContain(sampled)
    expect(tests).toEqual([sampled === "server/a.ts" ? "test/a.test.ts" : "test/b.test.ts"])
    const deferred = intent.excluded.filter((entry) => entry.reason === "deferred_by_attempt_bound")
    expect(deferred).toHaveLength(2)
  })

  it("counts the whole-suite fallback when more lines than the bound change and no test does", () => {
    // Base wrote an intent and an empty selection here, and the configuration
    // then ran its whole suite. The bound must count that suite, not abort.
    const directory = mkdtempSync(join(workspace, "repo-"))
    git(directory, "init", "--quiet", ".")
    git(directory, "config", "user.email", "control@example.invalid")
    git(directory, "config", "user.name", "Executed Control")
    git(directory, "config", "commit.gpgsign", "false")
    const body = (value: number) =>
      Array.from({ length: 450 }, (_, index) => `export const v${index} = ${value}`).join("\n") +
      "\n"
    write(directory, "reference-implementation/server/large.ts", body(1))
    write(directory, "reference-implementation/server/other.ts", "export const other = 1\n")
    write(
      directory,
      "reference-implementation/stryker.config.mjs",
      'export const wholeCohortTests = ["test/**/*.test.ts"]\nexport default {}\n'
    )
    write(
      directory,
      "reference-implementation/test/other.test.ts",
      'import { other } from "../server/other.ts"\nconsole.log(other)\n'
    )
    write(directory, "reference-implementation/test/unrelated.test.ts", "console.log(0)\n")
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "base")
    write(directory, "reference-implementation/server/large.ts", body(2))
    write(directory, "reference-implementation/server/other.ts", "export const other = 2\n")
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "head")
    execFileSync("ln", ["-s", join(REPOSITORY_ROOT, "node_modules"), join(directory, "node_modules")])
    writeFileSync(join(directory, "package-lock.json"), readFileSync(join(REPOSITORY_ROOT, "package-lock.json")))

    const { stdout, intent, tests } = runIntent(directory, [
      "--max-changed-lines",
      "400",
      "--max-tests",
      "8",
    ])
    expect(stdout).toContain("counts the cohort's whole suite (2 runnable test files)")
    expect(intent.applicability).toBe("applicable")
    expect(intent.completeness).toMatchObject({
      kind: "partial",
      files: { sampled: 1, total: 2 },
      tests: { sampled: 1, total: 2 },
    })
    expect(intent.mutate).toEqual(["server/other.ts:1-1"])
    expect(tests).toEqual(["test/other.test.ts"])
  })

  /**
   * A revision that changes `server/other.ts` (and, with `large`, a 450-line
   * `server/large.ts`) and no test. The suite holds `test/other.test.ts`, which
   * exercises `other.ts`, and -- when `escaping` -- `test/escapes.test.ts`, whose
   * helper reads above the cohort root, so only the helper's text shows it.
   */
  function suiteRepository(options: {
    escaping: boolean
    large: boolean
    onlyEscaping?: boolean
    readsText?: boolean
  }): string {
    const directory = mkdtempSync(join(workspace, "repo-"))
    git(directory, "init", "--quiet", ".")
    git(directory, "config", "user.email", "control@example.invalid")
    git(directory, "config", "user.name", "Executed Control")
    git(directory, "config", "commit.gpgsign", "false")
    const body = (value: number) =>
      Array.from({ length: 450 }, (_, index) => `export const v${index} = ${value}`).join("\n") + "\n"
    const stage = (value: number): void => {
      write(directory, "reference-implementation/server/other.ts", `export const other = ${value}\n`)
      if (options.large) {
        write(directory, "reference-implementation/server/large.ts", body(value))
      }
    }
    stage(1)
    write(
      directory,
      "reference-implementation/stryker.config.mjs",
      'export const wholeCohortTests = ["test/**/*.test.ts"]\nexport default {}\n'
    )
    if (!options.onlyEscaping) {
      write(
        directory,
        "reference-implementation/test/other.test.ts",
        'import { other } from "../server/other.ts"\nconsole.log(other)\n'
      )
    }
    if (options.readsText) {
      write(
        directory,
        "reference-implementation/test/reads-text.test.ts",
        'import { readFileSync } from "node:fs"\nconsole.log(readFileSync("../server/other.ts", "utf8"))\n'
      )
    }
    if (options.escaping) {
      write(
        directory,
        "reference-implementation/test/escapes.test.ts",
        'import { root } from "./helpers/leaky.ts"\nconsole.log(root)\n'
      )
      write(
        directory,
        "reference-implementation/test/helpers/leaky.ts",
        'export const root = new URL("../../../outside/file.ts", import.meta.url)\n'
      )
    }
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "base")
    stage(2)
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "head")
    execFileSync("ln", ["-s", join(REPOSITORY_ROOT, "node_modules"), join(directory, "node_modules")])
    writeFileSync(join(directory, "package-lock.json"), readFileSync(join(REPOSITORY_ROOT, "package-lock.json")))
    return directory
  }

  const outcomeOf = (directory: string): string =>
    readFileSync(join(directory, "reports/mutation/reference-implementation/selection-outcome.txt"), "utf8").trim()
  const withSelectionOutcome = (directory: string, boundArguments: string[]): string[] => [
    ...boundArguments,
    "--selection-outcome",
    join(directory, "reports/mutation/reference-implementation/selection-outcome.txt"),
  ]

  it("writes the runnable suite, not an empty file, when no test changed and the attempt is complete", () => {
    // An empty selection makes the configuration run its raw glob, which includes
    // the test whose helper reads above the cohort root.
    const directory = suiteRepository({ escaping: true, large: false })
    const { stdout, intent, tests } = runIntent(
      directory,
      withSelectionOutcome(directory, ["--max-changed-lines", "400", "--max-tests", "8"])
    )
    expect(intent.completeness).toEqual({ kind: "complete" })
    expect(tests).toEqual(["test/other.test.ts"])
    expect(stdout).toContain("reads above the cohort root")
    expect(stdout).toContain("test/escapes.test.ts")
    expect(outcomeOf(directory)).toBe("selected")
  })

  it("writes the runnable suite when no test changed and there is no attempt bound", () => {
    const directory = suiteRepository({ escaping: true, large: false })
    const { stdout, tests } = runIntent(directory, withSelectionOutcome(directory, []))
    expect(tests).toEqual(["test/other.test.ts"])
    expect(stdout).toContain("test/escapes.test.ts")
    expect(outcomeOf(directory)).toBe("selected")
  })

  it("names the tests withheld from a bounded partial attempt that changed no test", () => {
    const directory = suiteRepository({ escaping: true, large: true })
    const { stdout, intent, tests } = runIntent(
      directory,
      withSelectionOutcome(directory, ["--max-changed-lines", "400", "--max-tests", "8"])
    )
    expect(intent.completeness).toMatchObject({ kind: "partial" })
    expect(tests).toEqual(["test/other.test.ts"])
    expect(stdout).toContain("withheld from the mutation baseline, reads above the cohort root")
    expect(stdout).toContain("test/escapes.test.ts")
    expect(outcomeOf(directory)).toBe("selected")
  })

  it("names the tests left out of a bounded sample because they assert on a changed file's text", () => {
    const directory = suiteRepository({ escaping: false, large: true, readsText: true })
    const { stdout, intent, tests } = runIntent(directory, ["--max-changed-lines", "400", "--max-tests", "8"])
    expect(intent.completeness).toMatchObject({ kind: "partial" })
    expect(tests).not.toContain("test/reads-text.test.ts")
    expect(stdout).toContain("left out of the bounded sample, asserts on the source text of a file this revision changes")
    expect(stdout).toContain("test/reads-text.test.ts")
  })

  it("refuses --selected-tests without --selection-outcome", () => {
    const directory = suiteRepository({ escaping: true, large: false })
    expect(() => runIntent(directory, [], true)).toThrow(/--selected-tests needs --selection-outcome/)
  })

  it("says the selection was exhausted, not empty, when every test in the suite is withheld", () => {
    const directory = suiteRepository({ escaping: true, large: false, onlyEscaping: true })
    const { stdout, tests } = runIntent(
      directory,
      withSelectionOutcome(directory, ["--max-changed-lines", "400", "--max-tests", "8"])
    )
    expect(tests).toEqual([])
    expect(stdout).toContain("test/escapes.test.ts")
    expect(outcomeOf(directory)).toBe("none_runnable")
  })

  it("still reports an empty suite as nothing selected", () => {
    const directory = suiteRepository({ escaping: false, large: false, onlyEscaping: true })
    const { tests } = runIntent(directory, withSelectionOutcome(directory, []))
    expect(tests).toEqual([])
    expect(outcomeOf(directory)).toBe("whole_cohort")
  })

  /** One changed server file of `lines` lines; `exercises` says whether a changed test imports it. */
  function smallRepository(lines: number, exercises: boolean): string {
    const directory = mkdtempSync(join(workspace, "repo-"))
    git(directory, "init", "--quiet", ".")
    git(directory, "config", "user.email", "control@example.invalid")
    git(directory, "config", "user.name", "Executed Control")
    git(directory, "config", "commit.gpgsign", "false")
    const body = (value: number) =>
      Array.from({ length: lines }, (_, index) => `export const v${index} = ${value}`).join("\n") +
      "\n"
    write(directory, "reference-implementation/server/a.ts", body(1))
    write(directory, "reference-implementation/stryker.config.mjs", "export default {}\n")
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "base")
    write(directory, "reference-implementation/server/a.ts", body(2))
    write(
      directory,
      "reference-implementation/test/a.test.ts",
      exercises ? 'import { v0 } from "../server/a.ts"\nconsole.log(v0)\n' : "console.log(0)\n"
    )
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "head")
    execFileSync("ln", ["-s", join(REPOSITORY_ROOT, "node_modules"), join(directory, "node_modules")])
    writeFileSync(join(directory, "package-lock.json"), readFileSync(join(REPOSITORY_ROOT, "package-lock.json")))
    return directory
  }

  const TOOLING = resolve(REPOSITORY_ROOT, "scripts/mutation-falsification")

  function runScript(directory: string, script: string, args: string[]): { stdout: string; status: number } {
    try {
      const stdout = execFileSync(
        process.execPath,
        ["--experimental-strip-types", join(TOOLING, script), ...args],
        { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      )
      return { stdout, status: 0 }
    } catch (error) {
      const failure = error as { status?: number; stdout?: string }
      return { stdout: failure.stdout ?? "", status: failure.status ?? 1 }
    }
  }

  const cases = [
    { reason: "no_traceable_test", lines: 3, exercises: false, says: "no test file selected" },
    { reason: "no_candidate_fits_bound", lines: 3, exercises: true, says: "tests that exercise the changed production files exist" },
  ] as const

  for (const { reason, lines, exercises, says } of cases) {
    it(`freezes a not_attempted intent for ${reason}, skips the engine, and reports Not applicable`, () => {
      const directory = smallRepository(lines, exercises)
      const outcome = join(directory, "reports/mutation/reference-implementation/selection-outcome.txt")
      const { stdout, intent, tests } = runIntent(directory, [
        "--max-changed-lines",
        "1",
        "--max-tests",
        "1",
        "--selection-outcome",
        outcome,
      ])
      expect(stdout).toContain("Not applicable:")
      expect(intent.applicability).toBe("applicable")
      expect(intent.mutate).toEqual([])
      expect(intent.completeness).toMatchObject({
        kind: "not_attempted",
        reason,
        files: { total: 1 },
        changedLines: { total: lines },
      })
      expect(verifyIntentDigest(intent)).toBe(true)
      // No suite fallback: the selection is empty and the outcome names the reason.
      expect(tests).toEqual([])
      expect(readFileSync(outcome, "utf8").trim()).toBe(reason)

      const plan = runScript(directory, "plan-engine-run.ts", ["--outcome", outcome])
      expect(plan.stdout).toBe("run=false\nengine_exit=not_run\n")

      const reports = join(directory, "reports/mutation/reference-implementation")
      const receiptPath = join(reports, "receipt.json")
      const projection = runScript(directory, "run-projection.ts", [
        "--cohort",
        "reference-implementation",
        "--intent",
        join(reports, "intent.json"),
        "--report",
        join(reports, "absent-mutation.json"),
        "--stryker-exit",
        "not_run",
        "--out",
        receiptPath,
      ])
      expect(projection.status).toBe(0)
      expect(projection.stdout).toContain(`Not applicable: ${says}`)
      expect(projection.stdout).toContain(`0 of 1 changed production files (0 of ${lines} changed lines) attempted`)
      expect(projection.stdout).not.toMatch(/survived=/)

      const summary = runScript(directory, "summarize-receipt.ts", [receiptPath])
      expect(summary.stdout).toContain(`Not applicable: ${says}`)
      expect(summary.stdout).toContain("1 selected test files, ")
      expect(summary.stdout).not.toMatch(/survived|killed/)

      // The same intent beside an engine that claims to have run is malformed.
      const mismatch = runScript(directory, "run-projection.ts", [
        "--cohort",
        "reference-implementation",
        "--intent",
        join(reports, "intent.json"),
        "--report",
        join(reports, "absent-mutation.json"),
        "--stryker-exit",
        "0",
        "--out",
        receiptPath,
      ])
      expect(mismatch.status).toBe(1)
    })
  }

  it("refuses half a bound", () => {
    expect(() => runIntent(repository(), ["--max-changed-lines", "10"])).toThrow()
  })
})
