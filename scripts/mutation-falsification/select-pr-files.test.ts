// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest"
import {
  canonicalJSON,
  classifyForCohort,
  type CohortDefinition,
  escapesCohortRoot,
  importsEscapingCohortRoot,
  type ExecutionInputs,
  freezeIntent,
  type LineRange,
  mergeRanges,
  NO_CONFIGURATION_READ,
  ownedByNestedTestRunner,
  parseNameStatusZ,
  parseUnifiedZeroHunks,
  readsMutatedSource,
  selectCohortTests,
  toCohortRelative,
  toMutateEntries,
  verifyIntentDigest,
  widenToStatements,
} from "./select-pr-files.ts"

const clientCohort: CohortDefinition = {
  name: "client",
  root: ".",
  productionPrefixes: ["src/"],
}

const referenceCohort: CohortDefinition = {
  name: "reference-implementation",
  root: "reference-implementation",
  productionPrefixes: [
    "reference-implementation/server/",
    "reference-implementation/lib/",
    "reference-implementation/operations/",
  ],
}

const scriptsCohort: CohortDefinition = {
  name: "scripts",
  root: ".",
  productionPrefixes: ["scripts/"],
}

const inputs: ExecutionInputs = {
  cohortRoot: ".",
  configDigest: "sha256:config",
  toolVersion: "10.0.0",
  runtimeVersion: "v22.23.1",
  lockfileDigests: [{ path: "package-lock.json", digest: "sha256:lock" }],
}

describe("parseNameStatusZ", () => {
  it("reads one path for add, modify and delete records", () => {
    const entries = parseNameStatusZ("A\0src/a.ts\0M\0src/b.ts\0D\0src/c.ts\0")
    expect(entries).toEqual([
      { status: "A", path: "src/a.ts" },
      { status: "M", path: "src/b.ts" },
      { status: "D", path: "src/c.ts" },
    ])
  })

  it("takes the destination path of a rename, which is the file that exists at head", () => {
    const entries = parseNameStatusZ("R100\0src/old.ts\0src/new.ts\0M\0src/b.ts\0")
    expect(entries).toEqual([
      { status: "R100", path: "src/new.ts" },
      { status: "M", path: "src/b.ts" },
    ])
  })

  it("keeps a path containing a space intact", () => {
    // The whole reason for NUL delimiting: a shell split would produce two
    // broken paths here and silently mutate the wrong file, or nothing.
    const entries = parseNameStatusZ("M\0src/with space/mod.ts\0")
    expect(entries).toEqual([{ status: "M", path: "src/with space/mod.ts" }])
  })

  it("rejects a truncated record rather than inventing a path", () => {
    expect(() => parseNameStatusZ("R100\0src/old.ts\0")).toThrow(/destination path/)
  })
})

describe("classifyForCohort", () => {
  it("selects a modified production source file", () => {
    expect(classifyForCohort({ status: "M", path: "src/apps/registry.ts" }, clientCohort)).toEqual({
      selected: true,
    })
  })

  it("excludes a deleted file because there is nothing at head to mutate", () => {
    expect(classifyForCohort({ status: "D", path: "src/gone.ts" }, clientCohort)).toEqual({
      selected: false,
      reason: "deleted",
    })
  })

  it("excludes test files", () => {
    expect(
      classifyForCohort({ status: "M", path: "src/apps/registry.test.ts" }, clientCohort)
    ).toEqual({ selected: false, reason: "test_file" })
  })

  it("excludes files outside the cohort", () => {
    expect(
      classifyForCohort({ status: "M", path: "reference-implementation/server/a.ts" }, clientCohort)
    ).toEqual({ selected: false, reason: "outside_cohort" })
  })

  it("calls a cohort's own test file a test file, not something outside the cohort", () => {
    // The reference implementation keeps its tests in `test/`, which is outside
    // every production prefix, so deciding cohort membership first labelled
    // every one of them `outside_cohort`. Both reasons exclude, so the mutate
    // list never changed -- but the receipt's stated reason was wrong.
    expect(
      classifyForCohort(
        { status: "M", path: "reference-implementation/test/acknowledged-loss.test.ts" },
        referenceCohort
      )
    ).toEqual({ selected: false, reason: "test_file" })
  })

  it("excludes a deleted production file, which the diff now reports", () => {
    // The workflow used to filter deletions out of the diff before the
    // classifier saw them, so this branch could not fire in a real run.
    expect(
      classifyForCohort({ status: "D", path: "src/apps/gone.ts" }, clientCohort)
    ).toEqual({ selected: false, reason: "deleted" })
  })

  it("excludes generated sources, whose authored source is their generator", () => {
    // The drift test pins a generated file to a fresh regeneration byte for
    // byte, so an instrumented copy fails it in the baseline (PR #141).
    expect(
      classifyForCohort(
        {
          status: "M",
          path: "reference-implementation/server/generated/example-table.generated.ts",
        },
        referenceCohort
      )
    ).toEqual({ selected: false, reason: "generated_source" })
    // A name that merely contains the word is still authored code.
    expect(
      classifyForCohort(
        { status: "M", path: "reference-implementation/server/generated-ids.ts" },
        referenceCohort
      )
    ).toEqual({ selected: true })
  })

  it("excludes non-source files and declaration files", () => {
    expect(classifyForCohort({ status: "M", path: "src/styles.css" }, clientCohort)).toEqual({
      selected: false,
      reason: "not_production_source",
    })
    expect(classifyForCohort({ status: "M", path: "src/types.d.ts" }, clientCohort)).toEqual({
      selected: false,
      reason: "not_production_source",
    })
  })

  // The scripts cohort's production prefix is a directory, so it selects
  // everything beneath it -- including this pipeline's own machinery. Mutating
  // the code that decides what counts as killed, survived, or inconclusive to
  // ask whether that same code notices is circular, so it is carved back out.
  const scriptsCohort = {
    name: "scripts" as const,
    root: ".",
    productionPrefixes: ["scripts/"],
    excludedPrefixes: ["scripts/mutation-falsification/"],
  }

  it("selects release machinery under the scripts prefix", () => {
    expect(
      classifyForCohort({ status: "M", path: "scripts/verify-npm-provenance.ts" }, scriptsCohort)
    ).toEqual({ selected: true })
    expect(
      classifyForCohort({ status: "M", path: "scripts/verify-release-complete.ts" }, scriptsCohort)
    ).toEqual({ selected: true })
  })

  it("carves the mutation harness back out of its own cohort", () => {
    // `excluded_tooling` rather than `outside_cohort`: the file is inside the
    // cohort and deliberately held out of it, which is a different fact from a
    // file that was never in the cohort at all. The receipt is supposed to say
    // which.
    expect(
      classifyForCohort(
        { status: "M", path: "scripts/mutation-falsification/select-pr-files.ts" },
        scriptsCohort
      )
    ).toEqual({ selected: false, reason: "excluded_tooling" })
  })

  it("leaves the existing cohorts unaffected by an absent exclusion list", () => {
    // The client cohort declares no `excludedPrefixes`; a file under its
    // production prefix must still be selected.
    expect(classifyForCohort({ status: "M", path: "src/apps/registry.ts" }, clientCohort)).toEqual({
      selected: true,
    })
  })
})

describe("toCohortRelative", () => {
  it("leaves client paths alone and strips the reference-implementation prefix", () => {
    expect(toCohortRelative("src/a.ts", ".")).toBe("src/a.ts")
    expect(toCohortRelative("reference-implementation/server/a.ts", "reference-implementation")).toBe(
      "server/a.ts"
    )
  })
})

describe("freezeIntent", () => {
  it("selects production files, records exclusions, and derives its own digest", () => {
    const intent = freezeIntent({
      cohort: clientCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("M\0src/b.ts\0A\0src/a.ts\0D\0src/gone.ts\0M\0src/a.test.ts\0"),
      executionInputs: inputs,
      // `src/a.ts` is added, so it needs none; a modified file must carry
      // ranges or freezing rejects it.
      hunks: new Map([["src/b.ts", [{ startLine: 3, endLine: 4 }]]]),
    })
    expect(intent.mutate).toEqual(["src/a.ts", "src/b.ts:3-4"])
    expect(intent.excluded).toEqual([
      { path: "src/a.test.ts", reason: "test_file" },
      { path: "src/gone.ts", reason: "deleted" },
    ])
    expect(intent.applicability).toBe("applicable")
    expect(verifyIntentDigest(intent)).toBe(true)
  })

  it("refuses to freeze an applicable packet that read no configuration", () => {
    // The sentinel means "this attempt opened no Stryker configuration", which
    // only a cohort that never runs can truthfully say. A revision selecting
    // mutation targets is about to run an engine against a configuration, so a
    // packet claiming both would report evidence with nothing behind it. This
    // is the guard that keeps the conditional requirement from decaying into no
    // requirement at all.
    expect(() =>
      freezeIntent({
        cohort: clientCohort,
        baseCommit: "base",
        headCommit: "head",
        diff: parseNameStatusZ("M\0src/b.ts\0"),
        executionInputs: { ...inputs, configDigest: NO_CONFIGURATION_READ },
        hunks: new Map([["src/b.ts", [{ startLine: 3, endLine: 4 }]]]),
      })
    ).toThrow(/must name the configuration/)
  })

  it("allows the no-configuration sentinel on a not_applicable packet", () => {
    // The permitted direction. Nothing ran, so there is no configuration whose
    // bytes produced evidence, and the packet says that rather than naming a
    // file it never opened.
    const intent = freezeIntent({
      cohort: clientCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("M\0docs/architecture.md\0"),
      executionInputs: { ...inputs, configDigest: NO_CONFIGURATION_READ },
    })
    expect(intent.applicability).toBe("not_applicable")
    expect(intent.executionInputs.configDigest).toBe(NO_CONFIGURATION_READ)
    expect(verifyIntentDigest(intent)).toBe(true)
  })

  it("reports not_applicable when the diff selects no production file", () => {
    // A test-only revision. This is neither a pass nor a failure: the design
    // produces no mutation evidence for it, and says so.
    const intent = freezeIntent({
      cohort: clientCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("M\0src/a.test.ts\0M\0README.md\0"),
      executionInputs: inputs,
    })
    expect(intent.mutate).toEqual([])
    expect(intent.applicability).toBe("not_applicable")
    expect(verifyIntentDigest(intent)).toBe(true)
  })

  it("produces the same digest regardless of the order the diff arrived in", () => {
    const ordered = new Map([
      ["src/a.ts", [{ startLine: 1, endLine: 1 }]],
      ["src/b.ts", [{ startLine: 2, endLine: 2 }]],
    ])
    const forward = freezeIntent({
      cohort: clientCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("M\0src/a.ts\0M\0src/b.ts\0"),
      executionInputs: inputs,
      hunks: ordered,
    })
    const reversed = freezeIntent({
      cohort: clientCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("M\0src/b.ts\0M\0src/a.ts\0"),
      executionInputs: inputs,
      hunks: ordered,
    })
    expect(reversed.intentDigest).toBe(forward.intentDigest)
  })

  it("detects a packet edited after it was frozen", () => {
    const intent = freezeIntent({
      cohort: referenceCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("M\0reference-implementation/server/a.ts\0"),
      executionInputs: { ...inputs, cohortRoot: "reference-implementation" },
      hunks: new Map([["reference-implementation/server/a.ts", [{ startLine: 7, endLine: 7 }]]]),
    })
    expect(verifyIntentDigest(intent)).toBe(true)
    const tampered = { ...intent, mutate: ["server/somewhere-else.ts"] }
    expect(verifyIntentDigest(tampered)).toBe(false)
  })

  it("changes the digest when the head commit changes, so evidence cannot be reattributed", () => {
    const common = {
      cohort: clientCohort,
      baseCommit: "base",
      diff: parseNameStatusZ("M\0src/a.ts\0"),
      executionInputs: inputs,
      hunks: new Map([["src/a.ts", [{ startLine: 5, endLine: 5 }]]]),
    }
    const first = freezeIntent({ ...common, headCommit: "head-one" })
    const second = freezeIntent({ ...common, headCommit: "head-two" })
    expect(second.intentDigest).not.toBe(first.intentDigest)
  })
})

describe("canonicalJSON", () => {
  it("orders object keys so equal content has equal bytes", () => {
    expect(canonicalJSON({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
    expect(canonicalJSON({ a: 2, b: 1 })).toBe(canonicalJSON({ b: 1, a: 2 }))
  })
})

describe("selectCohortTests", () => {
  it("derives the cohort-relative test files the revision touched", () => {
    // This is the selection the command runner cannot make for itself, so it is
    // written to a file the cohort's config reads. Nothing wrote that file
    // before, which left the reference-implementation cohort running a fallback
    // that could not resolve and rejecting its own baseline on every run.
    const diff = parseNameStatusZ(
      "M\0reference-implementation/lib/nullish.ts\0" +
        "M\0reference-implementation/test/acknowledged-loss.test.ts\0" +
        "A\0reference-implementation/test/record-expand-helpers-branches.test.ts\0"
    )
    expect(selectCohortTests(diff, referenceCohort)).toEqual([
      "test/acknowledged-loss.test.ts",
      "test/record-expand-helpers-branches.test.ts",
    ])
  })

  it("selects no test from another cohort's tree", () => {
    const diff = parseNameStatusZ("M\0src/apps/external-url.test.ts\0")
    expect(selectCohortTests(diff, referenceCohort)).toEqual([])
  })

  it("narrows root cohort tests by production prefix", () => {
    const diff = parseNameStatusZ(
      "M\0apps/console/src/core.test.ts\0" +
        "M\0reference-implementation/test/acknowledged-loss.test.ts\0" +
        "M\0scripts/check-dockerfile-copy-paths.test.ts\0"
    )
    expect(selectCohortTests(diff, scriptsCohort)).toEqual(["scripts/check-dockerfile-copy-paths.test.ts"])
  })

  it("takes a renamed test's destination, since that is the file at head", () => {
    const diff = parseNameStatusZ(
      "R100\0reference-implementation/test/old.test.ts\0reference-implementation/test/new.test.ts\0"
    )
    expect(selectCohortTests(diff, referenceCohort)).toEqual(["test/new.test.ts"])
  })

  it("selects only executable test files, never fixtures or helpers under test/", () => {
    // PR #141 touched child-process fixtures under `test/fixtures/`. They are
    // not tests: each exits non-zero when started without the arguments its
    // parent test passes. Selected because they sat under `test/`, three of
    // them ran as tests and rejected the baseline.
    const diff = parseNameStatusZ(
      "M\0reference-implementation/test/fixtures/device-ingest-failstop-server.ts\0" +
        "M\0reference-implementation/test/helpers/legacy-upgrade.ts\0" +
        "M\0reference-implementation/test/device-ingest.test.ts\0" +
        "A\0reference-implementation/test/seam-spike/seam.conformance.test.ts\0"
    )
    expect(selectCohortTests(diff, referenceCohort)).toEqual([
      "test/device-ingest.test.ts",
      "test/seam-spike/seam.conformance.test.ts",
    ])
  })

  it("omits a deleted test, which cannot be run", () => {
    const diff = parseNameStatusZ("D\0reference-implementation/test/gone.test.ts\0")
    expect(selectCohortTests(diff, referenceCohort)).toEqual([])
  })

  it("returns nothing when the revision touched no test, so the caller runs the whole cohort", () => {
    // An empty selection must never narrow the command to nothing: a mutant
    // recorded as surviving an empty selection would be a false survivor.
    const diff = parseNameStatusZ("M\0reference-implementation/lib/nullish.ts\0")
    expect(selectCohortTests(diff, referenceCohort)).toEqual([])
  })
})

describe("parseUnifiedZeroHunks", () => {
  it("reads the head-side range of each hunk", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,0 +11,2 @@ function f() {",
      "+  const x = 1;",
      "+  const y = 2;",
      "@@ -40,3 +42,1 @@ function g() {",
      "+  return 3;",
    ].join("\n")
    expect(parseUnifiedZeroHunks(diff)).toEqual([
      { path: "src/a.ts", ranges: [{ startLine: 11, endLine: 12 }, { startLine: 42, endLine: 42 }] },
    ])
  })

  it("reads a hunk header with no count as a single line", () => {
    const diff = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -783,0 +784 @@", "+  const x = 1;"].join(
      "\n"
    )
    expect(parseUnifiedZeroHunks(diff)).toEqual([
      { path: "src/a.ts", ranges: [{ startLine: 784, endLine: 784 }] },
    ])
  })

  it("contributes no range for a pure deletion hunk", () => {
    // `+42,0` means the hunk removed lines and added none. Git reports the
    // position as the line before the removal, so reading it as a one-line
    // range would scope mutation to a surviving line the revision never
    // touched. Deleted content cannot carry a fault into head.
    const diff = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -42,3 +41,0 @@",
      "-  const gone = 1;",
    ].join("\n")
    expect(parseUnifiedZeroHunks(diff)).toEqual([{ path: "src/a.ts", ranges: [] }])
  })

  it("skips a deleted file, which has no head revision to mutate", () => {
    const diff = [
      "diff --git a/src/gone.ts b/src/gone.ts",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-  const gone = 1;",
    ].join("\n")
    expect(parseUnifiedZeroHunks(diff)).toEqual([])
  })

  it("attributes a rename's hunks to the destination path", () => {
    // The destination is the file that exists at head, so it is the only one
    // Stryker can mutate. Attributing these lines to the source path would
    // produce a `mutate` entry naming a file that is not there.
    const diff = [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 92%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -5,0 +6 @@",
      "+  const added = 1;",
    ].join("\n")
    expect(parseUnifiedZeroHunks(diff)).toEqual([
      { path: "src/new.ts", ranges: [{ startLine: 6, endLine: 6 }] },
    ])
  })

  it("keeps each file's hunks under its own path", () => {
    const diff = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,0 +2 @@",
      "+a",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -9,0 +10 @@",
      "+b",
    ].join("\n")
    expect(parseUnifiedZeroHunks(diff)).toEqual([
      { path: "src/a.ts", ranges: [{ startLine: 2, endLine: 2 }] },
      { path: "src/b.ts", ranges: [{ startLine: 10, endLine: 10 }] },
    ])
  })
})

describe("mergeRanges", () => {
  it("merges overlapping and adjacent ranges", () => {
    expect(
      mergeRanges([
        { startLine: 10, endLine: 12 },
        { startLine: 13, endLine: 15 },
        { startLine: 11, endLine: 14 },
      ])
    ).toEqual([{ startLine: 10, endLine: 15 }])
  })

  it("keeps separated ranges apart and sorts them", () => {
    expect(
      mergeRanges([
        { startLine: 40, endLine: 41 },
        { startLine: 10, endLine: 11 },
      ])
    ).toEqual([
      { startLine: 10, endLine: 11 },
      { startLine: 40, endLine: 41 },
    ])
  })
})

describe("widenToStatements", () => {
  // One statement spanning lines 5-20 -- a multi-line call, say -- inside a
  // function body spanning 1-100.
  const boundaries: LineRange[] = [
    { startLine: 1, endLine: 100 },
    { startLine: 5, endLine: 20 },
    { startLine: 30, endLine: 31 },
  ]

  it("grows a range that starts inside a statement out to that statement", () => {
    // Stryker mutates a node only when the node lies wholly inside the range,
    // so a range starting at line 8 would generate nothing for the 5-20
    // statement while still reporting a completed run.
    expect(widenToStatements([{ startLine: 8, endLine: 9 }], boundaries)).toEqual([
      { startLine: 5, endLine: 20 },
    ])
  })

  it("does not grow a range out to a statement that merely contains it whole", () => {
    // The 1-100 function body contains every range here. Widening to it would
    // restore the whole-file cost this scoping exists to remove, and the
    // revision did not change that body as a unit.
    expect(widenToStatements([{ startLine: 30, endLine: 31 }], boundaries)).toEqual([
      { startLine: 30, endLine: 31 },
    ])
  })

  it("leaves a range already covering whole statements untouched", () => {
    expect(widenToStatements([{ startLine: 5, endLine: 20 }], boundaries)).toEqual([
      { startLine: 5, endLine: 20 },
    ])
  })

  it("merges ranges that widening brought together", () => {
    expect(
      widenToStatements(
        [
          { startLine: 8, endLine: 8 },
          { startLine: 19, endLine: 19 },
        ],
        boundaries
      )
    ).toEqual([{ startLine: 5, endLine: 20 }])
  })

  it("returns nothing for no ranges, so a file with no head-side change stays unscoped", () => {
    expect(widenToStatements([], boundaries)).toEqual([])
  })
})

describe("toMutateEntries", () => {
  it("renders ranges in the path:startLine-endLine form Stryker parses", () => {
    expect(
      toMutateEntries("server/index.ts", [
        { startLine: 725, endLine: 850 },
        { startLine: 6226, endLine: 6242 },
      ])
    ).toEqual(["server/index.ts:725-850", "server/index.ts:6226-6242"])
  })

  it("renders a bare path when there are no ranges, which is whole-file scope", () => {
    expect(toMutateEntries("server/added.ts", [])).toEqual(["server/added.ts"])
  })
})

describe("freezeIntent line-range scope", () => {
  const hunks = new Map<string, readonly LineRange[]>([
    ["reference-implementation/server/index.ts", [{ startLine: 725, endLine: 850 }]],
  ])

  it("scopes a modified file to its changed ranges", () => {
    const intent = freezeIntent({
      cohort: referenceCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("M\0reference-implementation/server/index.ts\0"),
      executionInputs: { ...inputs, cohortRoot: "reference-implementation" },
      hunks,
    })
    expect(intent.mutate).toEqual(["server/index.ts:725-850"])
    expect(intent.scope).toEqual([
      { path: "server/index.ts", kind: "changed_ranges", ranges: [{ startLine: 725, endLine: 850 }] },
    ])
  })

  it("keeps whole-file scope for a newly added file, where the whole file is the change", () => {
    const intent = freezeIntent({
      cohort: referenceCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("A\0reference-implementation/server/added.ts\0"),
      executionInputs: { ...inputs, cohortRoot: "reference-implementation" },
      hunks: new Map(),
    })
    expect(intent.mutate).toEqual(["server/added.ts"])
    expect(intent.scope).toEqual([
      { path: "server/added.ts", kind: "whole_file", ranges: [] },
    ])
  })

  it("scopes a renamed file by its destination ranges", () => {
    const intent = freezeIntent({
      cohort: referenceCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ(
        "R92\0reference-implementation/server/old.ts\0reference-implementation/server/new.ts\0"
      ),
      executionInputs: { ...inputs, cohortRoot: "reference-implementation" },
      hunks: new Map([
        ["reference-implementation/server/new.ts", [{ startLine: 6, endLine: 6 }]],
      ]),
    })
    expect(intent.mutate).toEqual(["server/new.ts:6-6"])
  })

  it("selects nothing for a deleted file and records the deletion", () => {
    const intent = freezeIntent({
      cohort: referenceCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("D\0reference-implementation/server/gone.ts\0"),
      executionInputs: { ...inputs, cohortRoot: "reference-implementation" },
      hunks: new Map(),
    })
    expect(intent.mutate).toEqual([])
    expect(intent.applicability).toBe("not_applicable")
    expect(intent.excluded).toEqual([
      { path: "reference-implementation/server/gone.ts", reason: "deleted" },
    ])
  })

  it("covers the scope in the digest, so the mutated lines cannot be restated later", () => {
    const common = {
      cohort: referenceCohort,
      baseCommit: "base",
      headCommit: "head",
      diff: parseNameStatusZ("M\0reference-implementation/server/index.ts\0"),
      executionInputs: { ...inputs, cohortRoot: "reference-implementation" },
    }
    const narrow = freezeIntent({ ...common, hunks })
    const wide = freezeIntent({
      ...common,
      hunks: new Map([
        ["reference-implementation/server/index.ts", [{ startLine: 1, endLine: 9000 }]],
      ]),
    })
    expect(verifyIntentDigest(narrow)).toBe(true)
    expect(narrow.intentDigest).not.toBe(wide.intentDigest)
  })
})

describe("importsEscapingCohortRoot", () => {
  const files = (tree: Record<string, string>) => (path: string) => tree[path]

  it("finds the helper that reads the console above the reference root (PR #1342)", () => {
    // Shapes taken from reference-implementation/test/people-access-replay.test.ts
    // and test/helpers/people/console-harness.ts.
    const read = files({
      "test/people-access-replay.test.ts": `import { startConsoleHarness } from "./helpers/people/console-harness.ts";`,
      "test/helpers/people/console-harness.ts": `import type { PeopleWorld } from "./world.ts";
const CONSOLE_LIB = new URL("../../../../apps/console/src/app/(console)/lib/", import.meta.url);`,
      "test/helpers/people/world.ts": `export interface PeopleWorld {}`,
    })
    expect(escapesCohortRoot("test/people-access-replay.test.ts", read("test/people-access-replay.test.ts") as string)).toBe(false)
    expect(importsEscapingCohortRoot("test/people-access-replay.test.ts", read)).toBe(true)
  })

  it("follows imports more than one level deep", () => {
    const read = files({
      "test/a.test.ts": `import "./helpers/one.ts"`,
      "test/helpers/one.ts": `export * from "./two.ts"`,
      "test/helpers/two.ts": `const x = await import("../../../outside.ts")`,
    })
    expect(importsEscapingCohortRoot("test/a.test.ts", read)).toBe(true)
  })

  it("judges each helper by its own depth, so a climb that stays inside the root is fine", () => {
    const read = files({
      "test/a.test.ts": `import { x } from "./helpers/people/x.ts"`,
      "test/helpers/people/x.ts": `export const root = new URL("../../../", import.meta.url)`,
    })
    expect(importsEscapingCohortRoot("test/a.test.ts", read)).toBe(false)
  })

  it("follows import specifiers, not paths quoted in comments or strings", () => {
    const read = files({
      "test/a.test.ts": `// e.g. import { x } from "./helpers/leaky.ts"
const example = 'import("./helpers/leaky.ts")'
/* export * from "./helpers/leaky.ts" */`,
      "test/helpers/leaky.ts": `export const root = new URL("../../../../outside", import.meta.url)`,
    })
    expect(importsEscapingCohortRoot("test/a.test.ts", read)).toBe(false)
    const real = files({
      "test/a.test.ts": `import type { Leak } from "./helpers/leaky.ts"`,
      "test/helpers/leaky.ts": `export const root = new URL("../../../../outside", import.meta.url)`,
    })
    expect(importsEscapingCohortRoot("test/a.test.ts", real)).toBe(true)
  })

  it("follows only imports that land under test/, not production modules or paths above the root", () => {
    const read = files({
      "test/a.test.ts": `import { x } from "../server/reads.ts"
import { y } from "../../elsewhere/test/helpers/leaky.ts"`,
      "server/reads.ts": `export const root = new URL("../../../../outside", import.meta.url)`,
      "elsewhere/test/helpers/leaky.ts": `export const root = new URL("../../../../outside", import.meta.url)`,
    })
    expect(importsEscapingCohortRoot("test/a.test.ts", read)).toBe(false)
  })

  it("ignores package imports, missing files and import cycles", () => {
    const read = files({
      "test/a.test.ts": `import ts from "typescript"
import { b } from "./b.ts"
import { gone } from "./gone.ts"`,
      "test/b.ts": `import { a } from "./a.test.ts"`,
    })
    expect(importsEscapingCohortRoot("test/a.test.ts", read)).toBe(false)
  })
})

describe("escapesCohortRoot", () => {
  it("detects the repository-root read that rejected the baseline", () => {
    // Verbatim from reference-implementation/scripts/ci-console-prebuild.test.ts.
    // Stryker's sandbox is rooted at the cohort root, so this resolves to a path
    // the sandbox does not contain; the ENOENT failed the initial test run and
    // left the whole attempt with no evidence.
    const source = `const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_PATH = join(__dirname, "../../.github/workflows/reference-implementation.yml");`
    expect(escapesCohortRoot("scripts/ci-console-prebuild.test.ts", source)).toBe(true)
  })

  it("detects repository-root reads discovered through Git metadata", () => {
    const source = `const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
await readFile(join(root, "test-accounting.manifest.json"));`
    expect(escapesCohortRoot("scripts/test-accounting/inventory.test.ts", source)).toBe(true)
  })

  it("detects an above-root path reached through a directory alias", () => {
    const source = `const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");
const REPO_ROOT = join(REFERENCE_IMPL_DIR, "..");
await runCommand("npm", ["--prefix", "apps/console", "run", "build"], { cwd: REPO_ROOT });`
    expect(escapesCohortRoot("test/composed-origin.test.ts", source)).toBe(true)
  })

  it("measures the climb against the test's own depth, not a fixed one", () => {
    // The same literal escapes from `scripts/` but stays inside the root from
    // one directory deeper, so depth is what decides.
    const source = `readFileSync(join(__dirname, "../../lib/nullish.ts"))`
    expect(escapesCohortRoot("test/nested/deep.test.ts", source)).toBe(false)
    expect(escapesCohortRoot("scripts/shallow.test.ts", source)).toBe(true)
  })

  it("keeps a test that climbs only to the cohort root", () => {
    // Reaching a sibling directory inside the cohort is fine: the sandbox holds
    // the whole cohort, so this path resolves there exactly as it does on disk.
    const source = `await readFile(join(__dirname, "../test/composed-origin.test.ts"), "utf8")`
    expect(escapesCohortRoot("scripts/ci-console-prebuild.test.ts", source)).toBe(false)
  })

  it("keeps a test that reads no relative path at all", () => {
    const source = `import assert from "node:assert/strict"\ntest("x", () => assert.ok(true))`
    expect(escapesCohortRoot("test/plain.test.ts", source)).toBe(false)
  })

  it("detects the same escape written as separate `..` arguments", () => {
    // Verbatim from
    // reference-implementation/test/postgres-template-eligibility-inventory.test.ts.
    // `join` takes its segments either way, so this reads the repository-root
    // PG-PROFILE-51-REPORT.md exactly as `"../../PG-PROFILE-51-REPORT.md"`
    // would. Measuring only slash-joined literals missed it, and its ENOENT in
    // the sandbox rejected the reference-implementation baseline -- every
    // mutant inconclusive, the attempt with no evidence at all.
    const source = `const reportPath = join(testDir, "..", "..", "PG-PROFILE-51-REPORT.md");`
    expect(escapesCohortRoot("test/postgres-template-eligibility-inventory.test.ts", source)).toBe(true)
  })

  it("keeps a segmented climb that stops at the cohort root", () => {
    // The same spelling one level shallower stays inside the cohort, so the
    // segmented form is measured against depth rather than assumed to escape.
    const source = `const p = join(testDir, "..", "scripts", "postgres-template-eligibility.ts");`
    expect(escapesCohortRoot("test/postgres-template-eligibility-inventory.test.ts", source)).toBe(false)
  })

  it("keeps a literal whose `..` is part of a filename", () => {
    // `..` inside a name is not a traversal, and withholding on it would drop
    // real coverage -- the expensive error of the two.
    const source = `await readFile(join(__dirname, "fixtures", "archive..old.json"), "utf8")`
    expect(escapesCohortRoot("test/plain.test.ts", source)).toBe(false)
  })
})

describe("ownedByNestedTestRunner", () => {
  it("withholds a vendored package's tests, which the cohort command cannot run", () => {
    // vendor/brand-react declares its own `test` script requiring
    // `--import tsx --import ./css-stub-register.ts`; its tests import `.tsx`
    // components that `import "./components.css"`. Run under the cohort's bare
    // `node --test` they died with ERR_UNKNOWN_FILE_EXTENSION and rejected the
    // whole reference-implementation baseline.
    const owners = new Set(["reference-implementation/vendor/brand-react/package.json"])
    expect(
      ownedByNestedTestRunner("vendor/brand-react/src/popover-dom.test.ts", "reference-implementation", (p) =>
        owners.has(p)
      )
    ).toBe(true)
  })

  it("keeps a cohort test, whose nearest manifest is the cohort's own", () => {
    // The cohort root's own package.json must not count, or the guard would
    // withhold the entire suite it exists to protect.
    const owners = new Set(["reference-implementation/package.json"])
    expect(
      ownedByNestedTestRunner("test/hosted-mcp-oauth.test.ts", "reference-implementation", (p) => owners.has(p))
    ).toBe(false)
  })

  it("keeps a test under a nested package that declares no test script", () => {
    // The signal is a declared `test` script, not the mere presence of a
    // manifest -- withholding a runnable test is the expensive error.
    expect(
      ownedByNestedTestRunner("vendor/other/src/thing.test.ts", "reference-implementation", () => false)
    ).toBe(false)
  })
})

describe("readsMutatedSource", () => {
  it("detects the instrumented-source read that rejected PR #64's baseline", () => {
    // Verbatim from reference-implementation/test/web-push-notifications.test.ts.
    // The revision changed `runtime/controller.ts`, so Stryker instrumented it
    // and this regex met a `stryNS_`-prefixed, `@ts-nocheck` copy instead of the
    // authored source. The mismatch failed the initial test run and left the
    // attempt with no evidence.
    const source = `const src = await readFile(new URL("../runtime/controller.ts", import.meta.url), "utf8");
assert.match(src, /detachControllerTask\\(\\s*fireAssistanceWebPush\\(\\{/);`
    expect(
      readsMutatedSource("test/web-push-notifications.test.ts", source, [
        "runtime/controller.ts:2466-4597",
      ])
    ).toBe(true)
  })

  it("keeps the same test when the batch mutates nothing it reads", () => {
    // The decisive difference from escapesCohortRoot: this test is sound in a
    // batch that leaves controller.ts alone, so it must not be withheld there.
    const source = `const src = await readFile(new URL("../runtime/controller.ts", import.meta.url), "utf8");`
    expect(
      readsMutatedSource("test/web-push-notifications.test.ts", source, ["server/auth.ts:53-57"])
    ).toBe(false)
  })

  it("matches a whole-file mutate entry as well as a line-ranged one", () => {
    const source = `readFileSync(new URL("../server/grant-lifecycle.ts", import.meta.url), "utf8")`
    expect(
      readsMutatedSource("test/grant-lifecycle.test.ts", source, ["server/grant-lifecycle.ts"])
    ).toBe(true)
  })

  it("does not match a file whose name merely ends with a mutated one", () => {
    // `controller.ts` must not match `other-controller.ts`: resolution produces
    // a whole file identity, and these two identities differ.
    const source = `readFileSync(new URL("../runtime/other-controller.ts", import.meta.url), "utf8")`
    expect(readsMutatedSource("test/x.test.ts", source, ["runtime/controller.ts:1-10"])).toBe(false)
  })

  it("withholds nothing when the batch mutates nothing", () => {
    const source = `readFileSync(new URL("../runtime/controller.ts", import.meta.url), "utf8")`
    expect(readsMutatedSource("test/x.test.ts", source, [])).toBe(false)
  })

  it("keeps a test that imports a mutated module instead of reading its text", () => {
    // The one outcome that must never happen. Executing the mutated module is
    // what the baseline measures, so withholding an importing test would report
    // survivors for mutants nothing ran -- false evidence, which is worse than
    // the rejected baseline this predicate exists to prevent. Matching every
    // string literal rather than only file-reading calls did exactly that.
    const source = `import { createController } from "../runtime/controller.ts"\ntest("x", () => createController())`
    expect(
      readsMutatedSource("test/x.test.ts", source, ["runtime/controller.ts:2466-4597"])
    ).toBe(false)
  })

  it("recognises the read however it is spelled", () => {
    // The three forms in this repo: a `new URL` read, a member-call read, and a
    // `join(__dirname, ...)` read.
    expect(
      readsMutatedSource(
        "test/explore-timeline.test.ts",
        `const s = fs.readFileSync(new URL("../server/explore-timeline-substrate.ts", import.meta.url), "utf8")`,
        ["server/explore-timeline-substrate.ts:10-20"]
      )
    ).toBe(true)
    expect(
      readsMutatedSource(
        "test/operations.test.ts",
        `const s = readFileSync(join(__dirname, "../operations/x/index.ts"), "utf8")`,
        ["operations/x/index.ts"]
      )
    ).toBe(true)
  })

  it("keeps a test that reads a fixture whose path merely ends like the mutated file", () => {
    // The false exclusion this predicate was repaired for. The batch mutates
    // `src/target.ts`. This test EXECUTES that implementation and separately
    // reads `test/fixtures/src/target.ts` -- a different real file, checked in
    // beside the test. Comparing on a `../`-stripped suffix made the fixture
    // look like the implementation and withheld the whole test, taking its
    // behavioural coverage out of the baseline: a mutant in `compute` would
    // then be reported as surviving with nothing having run it.
    const source = `import { compute } from "../../src/target.ts"
const golden = await readFile(new URL("./fixtures/src/target.ts", import.meta.url), "utf8")
test("computes", () => assert.equal(compute(2), 4))`
    expect(readsMutatedSource("test/unit/compute.test.ts", source, ["src/target.ts:1-5"])).toBe(
      false
    )
  })

  it("keeps a test whose dynamic import follows an unrelated read on the same line", () => {
    // The second false exclusion. Taking a read's arguments as "text up to a
    // semicolon or newline" overran the call's closing paren; this repo writes
    // no semicolons, so the span ran to end of line and swallowed the
    // `import(...)` that followed. The import EXECUTES the mutated module,
    // which is the one thing that must never cause a withholding.
    const source = `const cfg = await readFile(configPath, "utf8"), mod = await import("../src/target.ts")`
    expect(readsMutatedSource("test/unit/dynamic.test.ts", source, ["src/target.ts:1-5"])).toBe(
      false
    )
  })

  it("keeps a test whose read path is assembled at runtime", () => {
    // Not statically knowable, so not resolvable to a file identity. The bias on
    // an unresolvable read is to retain: a wrongly retained test costs one
    // attempt its evidence and says so in the log, while a wrongly withheld one
    // silently removes the coverage that would have killed a mutant.
    const source = "const s = await readFile(join(base, `${name}.ts`), \"utf8\")"
    expect(readsMutatedSource("test/x.test.ts", source, ["src/target.ts:1-5"])).toBe(false)
  })

  it("resolves the read against the reading test's own directory", () => {
    // The same literal names different files from different directories. From
    // `test/` it is the mutated implementation; from `test/unit/` it is not.
    const literal = `const s = await readFile(new URL("../src/target.ts", import.meta.url), "utf8")`
    expect(readsMutatedSource("test/shallow.test.ts", literal, ["src/target.ts"])).toBe(true)
    expect(readsMutatedSource("test/unit/deep.test.ts", literal, ["src/target.ts"])).toBe(false)
  })
})
