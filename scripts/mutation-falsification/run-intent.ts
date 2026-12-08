// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Freezes the intent packet for one cohort, before Stryker runs.
//
// This is the entry point the mutation workflow calls for its INTENT stage. It
// records what was requested; it has no way to record an outcome, because the
// packet type it writes has no field for one.

import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import ts from "typescript"
import {
  type AttemptBound,
  classifyForCohort,
  type CohortDefinition,
  type CohortName,
  escapesCohortRoot,
  exercisedCandidates,
  type ExecutionInputs,
  freezeIntent,
  importsEscapingCohortRoot,
  isTestPath,
  type LineRange,
  NO_CONFIGURATION_READ,
  ownedByNestedTestRunner,
  parseNameStatusZ,
  parseUnifiedZeroHunks,
  readsMutatedSource,
  sampleAttempt,
  selectCohortTests,
  widenToStatements,
} from "./select-pr-files.ts"
import { classifySelection, describeNotAttempted, type NotAttempted } from "./selection-outcome.ts"

function argument(name: string): string {
  const index = process.argv.indexOf(`--${name}`)
  const value = index === -1 ? undefined : process.argv[index + 1]
  if (value === undefined) {
    throw new Error(`missing required argument --${name}`)
  }
  return value
}

function optionalArgument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

function digestOfFile(path: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`
}

const cohortName = argument("cohort") as CohortName
const cohortRoot = argument("cohort-root")
const cohort: CohortDefinition = {
  name: cohortName,
  root: cohortRoot,
  productionPrefixes: argument("prefixes")
    .split(/\s+/)
    .filter((prefix) => prefix.length > 0),
  excludedPrefixes: (optionalArgument("excluded-prefixes") ?? "")
    .split(/\s+/)
    .filter((prefix) => prefix.length > 0),
}

// Which Stryker configuration this attempt runs, recorded so the receipt names
// the configuration that actually produced the evidence. Deriving it from the
// cohort root alone is not sufficient any more: two cohorts now share the
// repository root and run different configurations, so a root-derived path
// would have the scripts cohort record the client cohort's digest and claim its
// evidence came from a configuration it never ran.
const configPath =
  optionalArgument("config") ??
  (cohortRoot === "." ? "stryker.config.mjs" : `${cohortRoot}/stryker.config.mjs`)

const diff = parseNameStatusZ(readFileSync(argument("diff"), "utf8"))

// Whether this cohort has anything to say about this revision, decided from the
// diff alone. `freezeIntent` reaches the same verdict from the same classifier;
// this asks the question early because what the run is required to have on disk
// depends on the answer.
//
// The configuration is a requirement of RUNNING the cohort, not of describing
// it. A revision that changes no production file in this cohort never invokes
// Stryker, so a missing configuration costs it no evidence and must not be
// reported as a failure of its tests. Digesting the configuration before this
// point made the requirement unconditional: a docs-only branch cut before the
// cohort existed died here on a bare ENOENT naming a file its own tree had no
// reason to carry.
//
// When the cohort IS applicable the configuration is still mandatory, and the
// digest is still bound into the intent, because evidence has to name the
// configuration that produced it. The distinction is applicability, not
// leniency.
const isApplicable = diff.some((entry) => classifyForCohort(entry, cohort).selected)

if (isApplicable && !existsSync(configPath)) {
  throw new Error(
    `the ${cohortName} cohort selected production files in this revision, so it must run, ` +
      `but its Stryker configuration ${configPath} is not present in the checked-out tree. ` +
      `This workflow's definition is read from the merge ref while its tree is the pull ` +
      `request head, so a head branched before this cohort was added does not carry the ` +
      `configuration the matrix names. Rebase onto the base branch and the cohort runs. ` +
      `This is a fact about the branch, not about its tests.`
  )
}

// Every input the run depends on, named so a later run can tell whether it is
// looking at the same thing. The lockfile is in here because Stryker's own
// incremental tracking does not see changes outside mutated and test files,
// which is exactly where a dependency change lives.
//
// `configDigest` is the empty-digest sentinel for a non-applicable cohort. Such
// an attempt runs no engine, so there is no configuration whose bytes produced
// its evidence; naming one would be a claim the attempt cannot support. The
// field stays present and typed so the packet shape and its digest do not fork
// on applicability.
const executionInputs: ExecutionInputs = {
  cohortRoot,
  configDigest: isApplicable ? digestOfFile(configPath) : NO_CONFIGURATION_READ,
  toolVersion: JSON.parse(
    readFileSync("node_modules/@stryker-mutator/core/package.json", "utf8")
  ).version,
  runtimeVersion: process.version,
  lockfileDigests: [{ path: "package-lock.json", digest: digestOfFile("package-lock.json") }],
}

/**
 * First and last line of every statement in a TypeScript source file.
 *
 * Stryker mutates a node only when the node lies wholly inside a `mutate`
 * range, so a range must not start or end in the middle of a statement. These
 * boundaries are what the widening step grows a hunk out to.
 *
 * Every statement is reported, at every nesting depth, and the widener takes
 * the union of the ones a hunk touches. That is what keeps widening tight: a
 * changed line inside a long function is enclosed by its own small statement as
 * well as by the function body, and both are covered, but the nearest enclosing
 * statements are what determine the result -- the outer ones only matter when a
 * hunk genuinely spans them.
 */
function statementBoundaries(source: string, fileName: string): LineRange[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)
  const boundaries: LineRange[] = []
  const visit = (node: ts.Node): void => {
    // Line numbers from the compiler are 0-based; Stryker's `mutate` ranges and
    // git's hunk headers are both 1-based.
    if (ts.isStatement(node) || ts.isPropertyAssignment(node) || ts.isPropertySignature(node)) {
      const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
      const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1
      boundaries.push({ startLine: start, endLine: end })
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sourceFile, visit)
  return boundaries
}

// The line ranges the revision changed, per file, taken from the same
// merge-base..head comparison the name-status diff came from. `-U0` is what
// makes these the changed lines rather than the changed lines plus context.
const hunkDiff = execFileSync(
  "git",
  ["diff", "-U0", "--no-color", argument("base"), argument("head")],
  { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }
)

const hunks = new Map<string, readonly LineRange[]>()
for (const file of parseUnifiedZeroHunks(hunkDiff)) {
  const onDisk = file.path
  if (!existsSync(onDisk)) {
    // The widener needs the file's text to find statement boundaries. A path the
    // diff names but the working tree does not hold means the tree is not the
    // revision the diff describes, and the ranges derived from it would not
    // describe what Stryker mutates. Recording no ranges here would hand
    // `freezeIntent` the shape it now rejects, so say what is wrong instead.
    throw new Error(
      `${onDisk} appears in the diff of ${argument("base")}..${argument("head")} but is not ` +
        `present in the working tree, so its changed lines cannot be widened to statements. ` +
        `The checked-out tree is not the revision the scope is being derived for.`
    )
  }
  const widened = widenToStatements(
    file.ranges,
    statementBoundaries(readFileSync(onDisk, "utf8"), onDisk)
  )
  hunks.set(file.path, widened)
}

const fullIntent = freezeIntent({
  cohort,
  baseCommit: argument("base"),
  headCommit: argument("head"),
  diff,
  executionInputs,
  hunks,
})

// The bound, when the workflow sets one. Both halves or neither: a bound on
// lines alone leaves each trial's cost unbounded, and the reverse leaves the
// mutant count unbounded.
const maxChangedLines = optionalArgument("max-changed-lines") || undefined
const maxTests = optionalArgument("max-tests") || undefined
if ((maxChangedLines === undefined) !== (maxTests === undefined)) {
  throw new Error(
    "--max-changed-lines and --max-tests bound one attempt together; pass both or neither"
  )
}
const bound: AttemptBound | undefined =
  maxChangedLines === undefined || maxTests === undefined
    ? undefined
    : { maxChangedLines: Number(maxChangedLines), maxTests: Number(maxTests) }
const isPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0
if (
  bound !== undefined &&
  !(isPositiveInteger(bound.maxChangedLines) && isPositiveInteger(bound.maxTests))
) {
  throw new Error(
    `the attempt bound must be two positive integers, got ${maxChangedLines} and ${maxTests}`
  )
}

// The tests this attempt runs, for cohorts whose runner cannot select tests
// itself. Written unconditionally when asked for: an absent file and an empty
// file mean different things to the config that reads it, and only one of them
// is "no selection was recorded". `--selection-outcome`
// then says which kind of empty an empty file is.
const selectedTestsPath = optionalArgument("selected-tests")
if (bound !== undefined && selectedTestsPath === undefined) {
  throw new Error("an attempt bound limits the tests each trial runs, so it needs --selected-tests")
}
// An empty selected-tests file cannot say whether nothing was requested or
// everything requested was withheld; only the outcome can. Without it the
// configuration would run its raw glob, which includes the withheld tests.
if (selectedTestsPath !== undefined && optionalArgument("selection-outcome") === undefined) {
  throw new Error(
    "--selected-tests needs --selection-outcome: an empty list cannot say whether no test was " +
      "requested or every requested test was withheld, and the runner would then fall back to its whole suite"
  )
}

let intent = fullIntent
if (selectedTestsPath !== undefined) {
  const onDiskPath = (path: string): string => (cohort.root === "." ? path : join(cohort.root, path))
  const readModule = (path: string): string | undefined =>
    existsSync(onDiskPath(path)) ? readFileSync(onDiskPath(path), "utf8") : undefined

  // A test that reads above the cohort root cannot run in Stryker's sandbox,
  // which is rooted there. Left in, its ENOENT fails the initial test run,
  // rejects the baseline, and makes every mutant inconclusive -- so one such
  // test costs the whole attempt its evidence. Held out here it still runs, and
  // still fails if broken, in the cohort's own suite; it is only kept out of a
  // baseline it could never inform, since it exercises no file this batch
  // mutates. The names are printed so the narrowing is visible in the log
  // rather than applied silently.
  //
  // `withhold` is the only place this is decided. Every path below -- changed
  // tests, the whole-suite fallback, a bounded sample -- takes its tests from its
  // result, so no path can run a test another path withheld, and every path
  // reports the names.
  const withheld = new Set<string>()
  const withheldNestedRunner = new Set<string>()
  const withheldReadingMutated: string[] = []
  const leftOutOfSample = new Set<string>()
  // A nested package's `test` script is read from disk here rather than guessed,
  // so the signal is the package's own declaration.
  const hasOwnTestScript = (packageJsonPath: string): boolean => {
    if (!existsSync(packageJsonPath)) {
      return false
    }
    try {
      return typeof JSON.parse(readFileSync(packageJsonPath, "utf8")).scripts?.test === "string"
    } catch {
      // An unreadable or malformed manifest is not evidence of a nested runner,
      // and guessing one would withhold a test that may be perfectly runnable.
      return false
    }
  }
  const withhold = (candidates: readonly string[]): string[] =>
    candidates.filter((test) => {
      const testSource = readModule(test)
      if (testSource === undefined) {
        return true
      }
      // The test's own text, or a test helper it imports, climbs above the root.
      if (escapesCohortRoot(test, testSource) || importsEscapingCohortRoot(test, readModule)) {
        withheld.add(test)
        return false
      }
      // A test a nested package runs its own way cannot run under this cohort's
      // single command, and is not in the cohort's suite either. Withheld on the
      // same terms as the two below: it can inform no mutant it cannot execute.
      if (ownedByNestedTestRunner(test, cohort.root, hasOwnTestScript)) {
        withheldNestedRunner.add(test)
        return false
      }
      return true
    })

  // What the selection asked for, before any withholding. With no changed test
  // the cohort's own command would run its whole suite, so that suite is what is
  // asked for: it is withheld from, bounded and written out like a list of
  // changed tests. Leaving it to the configuration's glob would run the very
  // tests withheld here. The configuration exports the glob so it has one source.
  const changedTests = selectCohortTests(diff, cohort)
  let requestedTests: readonly string[] = changedTests
  let requestedWholeSuite = false
  if (changedTests.length === 0 && fullIntent.applicability === "applicable") {
    const configModule = await import(pathToFileURL(resolve(configPath)).href)
    const patterns: unknown = configModule.wholeCohortTests
    if (Array.isArray(patterns) && patterns.every((pattern) => typeof pattern === "string")) {
      requestedTests = [...new Set(patterns.flatMap((pattern) => globSync(pattern, { cwd: cohort.root })))]
        .map((path) => path.split(sep).join("/"))
        .sort()
      requestedWholeSuite = true
    } else if (bound !== undefined) {
      throw new Error(
        `${configPath} must export \`wholeCohortTests\`, the globs its command falls back to ` +
          `when no test is selected, so the attempt bound can count the tests a trial runs`
      )
    }
  }
  const runnable = withhold(requestedTests)

  // A revision larger than one attempt can finish mutates a bounded sample.
  // The sample is frozen into the intent, so the receipt states it.
  let candidates = runnable
  // How many tests the bound's inventory held before withholding, when
  // withholding left it empty. Zero otherwise: an inventory with runnable tests
  // is classified from the final selection, and one that was never there is a
  // run that asked for nothing.
  let exhaustedInventory = 0
  let notAttempted: NotAttempted | undefined
  if (bound !== undefined && fullIntent.applicability === "applicable") {
    const inventory = runnable
    const inventoryBeforeWithholding = requestedTests.length
    if (requestedWholeSuite) {
      process.stdout.write(
        `no test changed in this revision; the attempt bound counts the cohort's whole suite ` +
          `(${inventory.length} runnable test files)\n`
      )
    }
    const scoped = new Set(fullIntent.scope.map((entry) => entry.path))
    // Sampled only from tests that read the text of no changed file. Such a
    // test is withheld whenever the file it reads is mutated, so letting it
    // qualify a file for the sample could leave that file with no test once
    // the final filter below runs, and every mutant in it a false survivor.
    const sampleable = inventory.filter((test) => {
      const testSource = readModule(test)
      if (testSource !== undefined && readsMutatedSource(test, testSource, fullIntent.mutate)) {
        leftOutOfSample.add(test)
        return false
      }
      return true
    })
    // An inventory that withholding emptied has nothing to sample, however large
    // the change is: sampling it would throw before any outcome is recorded, and
    // a fallback to the whole suite would bring the withheld tests back. Both
    // kinds of withholding count, since the final filter below applies the
    // second to whatever the first leaves. Classified below, from the count
    // taken before any of it.
    if (sampleable.length === 0 && inventoryBeforeWithholding > 0) {
      exhaustedInventory = inventoryBeforeWithholding
    }
    const sample =
      exhaustedInventory > 0
        ? ({ kind: "complete" } as const)
        : sampleAttempt({
            scope: fullIntent.scope,
            tests: sampleable,
            exercisedBy: (test) =>
              exercisedCandidates(
                test,
                scoped,
                (path) => isTestPath(cohort.root === "." ? path : `${cohort.root}/${path}`),
                readModule
              ),
            wholeFileLines: (path) => (readModule(path) ?? "").split("\n").length,
            bound,
            sampleKey: argument("head"),
          })
    if (sample.kind === "not_attempted") {
      // No changed file can be sampled, which is a fact about this revision and
      // the bound, not an error in the run. The intent is frozen with every file
      // deferred and the reason recorded; the engine is not started.
      notAttempted = sample.completeness
      intent = freezeIntent({
        cohort,
        baseCommit: argument("base"),
        headCommit: argument("head"),
        diff,
        executionInputs,
        hunks,
        sample: { paths: new Set(), completeness: sample.completeness },
      })
      candidates = []
      process.stdout.write(`${describeNotAttempted(sample.completeness)}\n`)
    }
    if (sample.kind === "partial") {
      intent = freezeIntent({
        cohort,
        baseCommit: argument("base"),
        headCommit: argument("head"),
        diff,
        executionInputs,
        hunks,
        sample,
      })
      candidates = [...sample.tests]
      const { files, changedLines, tests } = sample.completeness
      process.stdout.write(
        `partial attempt: the change set exceeds the bound of ${bound.maxChangedLines} changed ` +
          `lines and ${bound.maxTests} test files per trial; sampled ${files.sampled} of ` +
          `${files.total} files (${changedLines.sampled} of ${changedLines.total} changed lines) ` +
          `and the ${tests.sampled} of ${tests.total} selected tests that exercise them\n`
      )
    }
  }

  // A test that asserts on the TEXT of a file this batch mutates reads
  // Stryker's instrumented copy instead of the authored source, and fails for
  // a reason the revision did not cause -- rejecting the baseline exactly as
  // an unreachable path does. Withheld on the same terms, and for the same
  // reason: it can inform no mutant whose instrumentation it cannot read.
  // Checked against the final mutate list, since what a test may read depends
  // on what this batch mutates.
  const tests = candidates.filter((test) => {
    const testSource = readModule(test)
    if (testSource !== undefined && readsMutatedSource(test, testSource, intent.mutate)) {
      withheldReadingMutated.push(test)
      return false
    }
    return true
  })
  if (withheld.size > 0) {
    process.stdout.write(
      `withheld from the mutation baseline, reads above the cohort root (itself or through a test helper it imports): ${[...withheld].join(", ")}\n`
    )
  }
  if (leftOutOfSample.size > 0) {
    process.stdout.write(
      `left out of the bounded sample, asserts on the source text of a file this revision changes: ${[...leftOutOfSample].join(", ")}\n`
    )
  }
  if (withheldReadingMutated.length > 0) {
    process.stdout.write(
      `withheld from the mutation baseline, asserts on the source text of a mutated file: ${withheldReadingMutated.join(", ")}\n`
    )
  }
  if (withheldNestedRunner.size > 0) {
    process.stdout.write(
      `withheld from the mutation baseline, run by a nested package's own test script: ${[...withheldNestedRunner].join(", ")}\n`
    )
  }
  writeFileSync(selectedTestsPath, tests.length === 0 ? "" : `${tests.join("\n")}\n`)

  // An empty file is ambiguous (see selection-outcome.ts), so what it means is
  // written beside it. The requested count is taken before the withholding
  // filters above: a revision whose only changed tests were all withheld
  // requested tests and has none left, which is not the same as one that
  // changed no test.
  const requested = requestedTests.length
  const outcome = notAttempted?.reason ?? classifySelection(requested, tests.length)
  writeFileSync(argument("selection-outcome"), `${outcome}\n`)
  if (outcome === "none_runnable") {
    process.stdout.write(
      `every selected test was withheld; the ${cohortName} cohort will not be run on its whole suite\n`
    )
  }
}

writeFileSync(argument("out"), `${JSON.stringify(intent, null, 2)}\n`)

// The scope is printed in full. It is the difference between "this revision was
// mutated" and "these lines of this revision were mutated", and a reader of the
// log should not have to open the artifact to tell which one happened.
for (const entry of intent.scope) {
  // `whole_file` is now reachable only from a status-`A` file, so the
  // parenthetical is a fact about the entry rather than an assumption about it.
  const where =
    entry.kind === "whole_file"
      ? "whole file (added in this revision)"
      : entry.ranges.map((range) => `${range.startLine}-${range.endLine}`).join(", ")
  process.stdout.write(`scope ${entry.path}: ${where}\n`)
}

process.stdout.write(
  `intent ${intent.intentDigest} cohort=${intent.cohort} ` +
    `applicability=${intent.applicability} completeness=${intent.completeness.kind} ` +
    `mutate=${intent.mutate.length} excluded=${intent.excluded.length}\n`
)
