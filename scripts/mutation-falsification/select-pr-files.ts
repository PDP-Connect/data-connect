// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// INTENT stage of the reactive mutation pipeline.
//
// Stryker has no `--since` / changed-files selection of its own, so git
// supplies the scope and Stryker consumes it as a `mutate` list. This module
// derives that list from a merge-base..head diff and freezes it, together with
// the identity of every input the run depends on, into an intent packet whose
// identity is DERIVED from its own bytes rather than supplied by a caller.
//
// The intent packet records what was requested. It never records, and must
// never be able to record, what the outcome was: `killed`, `survived`, and
// `inconclusive` are computed downstream in project-outcome.ts from raw
// observations, and are not accepted as inputs here or anywhere else.
//
// There are deliberately no duration, budget, mutant-count, or admission
// thresholds in this file. Scope is whatever the pull request touched, unless
// the workflow passes an attempt bound (`AttemptBound`) and the change set
// exceeds it; then the scope is a recorded sample and the packet says so.
//
// "What the pull request touched" is measured in LINES, not files. Stryker's
// `mutate` entries take a `path:startLine-endLine` form, so the diff's own hunk
// ranges become the scope directly. A file entry with no range mutates every
// statement in the file, which for a 10,000-line file means thousands of
// mutants for a four-line change -- work that produces no evidence about the
// change, because a mutant a thousand lines away is not a fault this revision
// could have introduced.

import { createHash } from "node:crypto"
import ts from "typescript"
import { isNotAttempted, type NotAttempted } from "./selection-outcome.ts"

/**
 * A production source entry selected for mutation, relative to the cohort root.
 *
 * Either a bare path -- the whole file -- or `path:startLine-endLine`, the form
 * Stryker reads as "mutate only the statements overlapping these lines".
 */
export type SelectedFile = string

export type CohortName = "client" | "reference-implementation" | "scripts"

/**
 * Everything a cohort's mutation run reads, recorded in the intent so a reader
 * can tell what the evidence was produced against. It is a description of the
 * attempt, not an authorisation to reuse anything: this pipeline has no result
 * cache, and an earlier revision that used this identity for that purpose got
 * it wrong -- it did not cover the resolved test command.
 */
/**
 * `configDigest` for an attempt that read no Stryker configuration at all.
 *
 * A cohort the revision made no production change to never invokes the engine,
 * so no configuration's bytes produced its evidence. Recording a real digest
 * there would name a file the attempt never read, and recording a plausible
 * hex string would be indistinguishable from one. This value is deliberately
 * not a digest: it cannot collide with one, and it reads as what it is.
 *
 * Only a `not_applicable` packet may carry it. An applicable attempt has a
 * configuration by construction -- `run-intent.ts` refuses to freeze one
 * without it.
 */
export const NO_CONFIGURATION_READ = "none:not-applicable"

export interface ExecutionInputs {
  /** Cohort root relative to the repository root, e.g. "." or "reference-implementation". */
  readonly cohortRoot: string
  /**
   * Digest of the resolved Stryker configuration for this cohort, or
   * {@link NO_CONFIGURATION_READ} when the cohort is not applicable to this
   * revision and therefore read no configuration.
   */
  readonly configDigest: string
  /** Resolved version of the mutation tool, e.g. "10.0.0". */
  readonly toolVersion: string
  /** Resolved runtime version the cohort's tests execute under, e.g. "v22.23.1". */
  readonly runtimeVersion: string
  /**
   * Digests of the dependency manifests governing the cohort.
   */
  readonly lockfileDigests: readonly { readonly path: string; readonly digest: string }[]
}

export interface IntentPacket {
  readonly schema: "pdpp.mutation.intent.v1"
  readonly cohort: CohortName
  /** Merge base of the pull request's base branch and the exact tested head. */
  readonly baseCommit: string
  /** The exact commit the evidence is about. */
  readonly headCommit: string
  /**
   * Stryker `mutate` entries, sorted, deduplicated. Each is either
   * `path:startLine-endLine` -- the changed line ranges of a modified file,
   * widened to whole statements -- or a bare path for a newly added file, where
   * the whole file is the change.
   *
   * This is the exact list handed to the engine, so the evidence says precisely
   * what was mutated rather than only which files were involved.
   */
  readonly mutate: readonly SelectedFile[]
  /**
   * How each selected file was scoped, kept beside `mutate` so a reader can see
   * the derivation without re-parsing the entries. `whole_file` appears only for
   * a file the diff gave status `A`, and is decided by that status rather than
   * by an empty range list, so no other shape can fall into it.
   */
  readonly scope: readonly {
    readonly path: string
    readonly kind: "changed_ranges" | "whole_file"
    readonly ranges: readonly LineRange[]
  }[]
  /** Files the diff named that were deliberately not selected, with the reason. */
  readonly excluded: readonly { readonly path: string; readonly reason: ExclusionReason }[]
  readonly executionInputs: ExecutionInputs
  /**
   * `not_applicable` when the diff selected no production file. This is neither
   * a pass nor a failure: no mutation evidence exists for such a revision.
   */
  readonly applicability: "applicable" | "not_applicable"
  /**
   * Whether `mutate` is the revision's whole scope or a bounded sample of it.
   * See {@link AttemptBound}. A `partial` packet lists every deferred file in
   * `excluded` with reason `deferred_by_attempt_bound`.
   */
  readonly completeness: Completeness
  /** SHA-256 over the canonical bytes of every field above. Derived, never supplied. */
  readonly intentDigest: string
}

export type ExclusionReason =
  | "deleted"
  | "not_production_source"
  | "outside_cohort"
  | "test_file"
  | "excluded_tooling"
  | "generated_source"
  | "no_mutable_change"
  | "deferred_by_attempt_bound"

/**
 * The most one attempt takes on, for a cohort whose every trial runs its whole
 * test selection.
 *
 * The command runner reports no per-test coverage, so each mutant runs every
 * selected test file. An attempt's cost is therefore roughly mutants times the
 * selection's run time, and both grow with the change set. On PR #141, an
 * integration merge of roughly 1,200 files, the reference cohort selected 158
 * files (about 61,000 changed lines and 33,000 mutants) and over 300 test files
 * whose single run takes about four minutes on the hosted runner -- hundreds of
 * runner-hours, against a job limit of six. The dry run alone exceeded Stryker's five-minute
 * dry-run limit on one attempt.
 *
 * Above the bound the attempt does not fail and does not pretend: it mutates a
 * deterministic sample and records the rest as deferred. The bound is a
 * property of the job's time limit, not of the code, and lives in the workflow
 * beside that limit.
 */
export interface AttemptBound {
  /** Changed statement lines handed to the engine; a proxy for mutant count. */
  readonly maxChangedLines: number
  /** Test files each trial runs; this sets the cost of every trial. */
  readonly maxTests: number
}

export type Completeness =
  | { readonly kind: "complete" }
  | NotAttempted
  | {
      readonly kind: "partial"
      readonly bound: AttemptBound
      /** Orders the sample. The head commit, so each revision samples afresh. */
      readonly sampleKey: string
      readonly files: { readonly sampled: number; readonly total: number }
      readonly changedLines: { readonly sampled: number; readonly total: number }
      readonly tests: { readonly sampled: number; readonly total: number }
    }

/** One `git diff` name-status record, already parsed out of the NUL-delimited stream. */
export interface DiffEntry {
  /** "A", "M", "D", "R100", "C75", ... */
  readonly status: string
  /** Path in the head tree; for a rename this is the destination. */
  readonly path: string
}

/**
 * Parse `git diff --name-status -z --diff-filter=ACMRT <base> <head>`.
 *
 * NUL delimiting is not cosmetic: it is what lets a path containing a space,
 * a quote, or a newline survive into the `mutate` list intact instead of being
 * split by a shell. Rename and copy records carry two path fields (source then
 * destination); the destination is the file that exists at head, so that is the
 * one that can be mutated.
 */
export function parseNameStatusZ(raw: string): DiffEntry[] {
  const fields = raw.split("\0").filter((field) => field.length > 0)
  const entries: DiffEntry[] = []
  let index = 0
  while (index < fields.length) {
    const status = fields[index]
    if (status === undefined) {
      break
    }
    index += 1
    const takesTwoPaths = status.startsWith("R") || status.startsWith("C")
    const first = fields[index]
    index += 1
    if (first === undefined) {
      throw new Error(`git name-status record "${status}" has no path field`)
    }
    if (takesTwoPaths) {
      const second = fields[index]
      index += 1
      if (second === undefined) {
        throw new Error(`git name-status record "${status}" has no destination path`)
      }
      entries.push({ status, path: second })
      continue
    }
    entries.push({ status, path: first })
  }
  return entries
}

/** A closed, 1-based line interval in the head revision of a file. */
export interface LineRange {
  readonly startLine: number
  readonly endLine: number
}

/** The changed line ranges of one file at head, as read from `git diff -U0`. */
export interface FileHunks {
  /** Path in the head tree. */
  readonly path: string
  readonly ranges: readonly LineRange[]
}

/**
 * Parse the hunk headers of `git diff -U0 <base> <head>`.
 *
 * Only two line kinds matter: `+++ b/<path>` names the file the following hunks
 * belong to, and `@@ -<old> +<newStart>[,<newCount>] @@` gives the range those
 * hunks occupy in the head revision. Zero context (`-U0`) is what makes those
 * ranges the changed lines themselves rather than the changed lines plus three
 * lines of neighbourhood on each side.
 *
 * A `newCount` of 0 marks a pure deletion: the hunk removed lines and added
 * none, so there is nothing at head to mutate and the hunk contributes no
 * range. Git reports the position as the line *before* the removal for such a
 * hunk, so treating it as a one-line range would scope mutation to an unrelated
 * surviving line. Deleted content cannot carry a fault into head.
 *
 * `/dev/null` as the destination is a deleted file; it is skipped for the same
 * reason, and the file-level classifier records the deletion separately.
 */
export function parseUnifiedZeroHunks(diff: string): FileHunks[] {
  const byPath = new Map<string, LineRange[]>()
  let current: LineRange[] | undefined
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const destination = line.slice(4).trim()
      if (destination === "/dev/null") {
        current = undefined
        continue
      }
      // `+++ b/<path>`. Git prefixes the destination with `b/` unless
      // `--no-prefix` was used, in which case the path stands alone.
      const path = destination.startsWith("b/") ? destination.slice(2) : destination
      current = byPath.get(path) ?? []
      byPath.set(path, current)
      continue
    }
    if (!line.startsWith("@@") || current === undefined) {
      continue
    }
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (header === null) {
      continue
    }
    const startLine = Number(header[1])
    const count = header[2] === undefined ? 1 : Number(header[2])
    if (count === 0) {
      continue
    }
    current.push({ startLine, endLine: startLine + count - 1 })
  }
  return [...byPath].map(([path, ranges]) => ({ path, ranges: mergeRanges(ranges) }))
}

/**
 * Merge ranges that touch or overlap, so the mutate list carries one entry per
 * contiguous region instead of several that name the same statements. Adjacent
 * ranges are merged too: two hunks on lines 10 and 11 describe one region, and
 * emitting them separately would ask Stryker the same question twice.
 */
export function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  const sorted = [...ranges].sort((left, right) => left.startLine - right.startLine)
  const merged: LineRange[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range.startLine <= last.endLine + 1) {
      merged[merged.length - 1] = {
        startLine: last.startLine,
        endLine: Math.max(last.endLine, range.endLine),
      }
      continue
    }
    merged.push(range)
  }
  return merged
}

/**
 * Grow each range until it covers whole statements.
 *
 * This is a correctness requirement, not tidying. Stryker mutates a node only
 * when the node is wholly *inside* a range -- `locationIncluded`, not
 * `locationOverlaps` -- so a range that starts in the middle of a multi-line
 * statement mutates nothing in that statement. PR #83 changes exactly this
 * shape: one hunk replaces the first lines of a `setImmediate(...)` call whose
 * remaining lines are unchanged, and a range of only the changed lines would
 * silently mutate none of it while still reporting a completed run.
 *
 * A range is left alone when it cuts no statement -- when every statement is
 * either wholly inside it or wholly outside it -- however much else encloses it.
 * That restraint is what keeps this tight: growing out to every enclosing
 * statement would widen a one-line change to its function and then to the
 * module, which on `server/index.ts` turned four changed lines into ranges
 * covering a third of a 10,000-line file, the whole-file cost this change
 * exists to remove.
 *
 * A range that does cut a statement grows outward only, and only as far as the
 * *smallest* statement containing it whole. Where no statement contains it --
 * the usual shape at the top level of a module -- each edge grows out to the
 * smallest statement that edge cuts, and the union covers every statement
 * between. Both halves matter: a range spanning two adjacent top-level
 * statements has no single containing statement, and looking only for one left
 * it slicing both, generating nothing for either while the run still reported
 * completion. Growth repeats until no statement is left straddling the range,
 * because moving an edge can expose a further statement across the new edge --
 * the ordinary shape wherever statement spans partially overlap, as an `if`'s
 * two blocks do on the `} else {` line.
 *
 * `boundaries` gives, for each statement in the file, its first and last line.
 * Supplying it as data keeps this function a pure interval computation that can
 * be tested without a parser, and lets the caller decide what "statement" means
 * for a given language.
 */
export function widenToStatements(
  ranges: readonly LineRange[],
  boundaries: readonly LineRange[]
): LineRange[] {
  /**
   * Grow a range out to the smallest statement cut by each of its edges.
   *
   * A statement is "cut" by an edge when it lies partly inside the range and
   * partly outside: that is the statement Stryker cannot mutate, because the
   * range does not contain it whole. Each edge is treated separately and the
   * results unioned, which is what makes a range spanning several statements
   * cover all of them -- at the top level of a module there is often no single
   * statement containing the whole range, and looking only for one left such a
   * range slicing every statement it touched.
   *
   * "Smallest" is what keeps this tight. A cut line sits inside its own small
   * statement and inside the function body alike, and following the body out
   * would restore the whole-file cost this scoping removes -- on
   * `server/index.ts` the enclosing body spans the file. The innermost one is
   * the smallest region Stryker can mutate as a unit that holds the cut
   * statement whole, so growing stops there.
   *
   * A statement lying wholly inside the range is already covered, and one
   * strictly containing a range that cuts nothing is left alone: the revision
   * did not change it as a unit, and Stryker still mutates the statements
   * nested within.
   */
  const smaller = (candidate: LineRange, held: LineRange | undefined): boolean =>
    held === undefined || candidate.endLine - candidate.startLine < held.endLine - held.startLine

  /** Whether any statement lies partly inside `range` and partly outside it. */
  const cutsAStatement = (range: LineRange): boolean =>
    boundaries.some(
      (statement) =>
        (statement.startLine < range.startLine && statement.endLine >= range.startLine) ||
        (statement.endLine > range.endLine && statement.startLine <= range.endLine)
    )

  /** Whether some statement's span is exactly `range`. */
  const isWholeStatement = (range: LineRange): boolean =>
    boundaries.some(
      (statement) =>
        statement.startLine === range.startLine && statement.endLine === range.endLine
    )

  /**
   * Whether any statement overlaps `range` while the range neither holds it
   * whole nor is held whole by it -- the statements Stryker generates nothing
   * for. A statement inside the range is mutated; one containing the range is
   * the unit the range sits within, and Stryker still mutates the statements
   * nested inside it. Anything else is a genuine loss, and is what growing must
   * eliminate.
   */
  const straddlesAStatement = (range: LineRange): boolean =>
    boundaries.some(
      (statement) =>
        statement.startLine <= range.endLine &&
        statement.endLine >= range.startLine &&
        !(statement.startLine >= range.startLine && statement.endLine <= range.endLine) &&
        !(statement.startLine <= range.startLine && statement.endLine >= range.endLine)
    )

  const widenOne = (range: LineRange): LineRange => {
    // A range that cuts nothing is already made of whole statements, whatever
    // else encloses it. Growing it out to that encloser would reach the
    // function and then the module -- the whole-file cost this scoping removes
    // -- and buys nothing, because Stryker mutates the statements inside a
    // range it contains whole.
    if (!cutsAStatement(range)) {
      return range
    }

    // The smallest statement containing the whole range. Where one exists this
    // is the multi-line call or block the range splits, and covering it is what
    // makes Stryker mutate it at all. Smallest is what keeps the result tight.
    let covering: LineRange | undefined
    for (const statement of boundaries) {
      if (statement.startLine > range.startLine || statement.endLine < range.endLine) {
        continue
      }
      // A statement whose span is exactly the range is no progress: returning it
      // makes growth a fixed point at a range a sibling still straddles. That is
      // the `} else {` shape -- the consequent block ends on the line the
      // alternative starts, so a hunk on that line is contained by both, and this
      // lookup returns the one the range already equals.
      if (statement.startLine === range.startLine && statement.endLine === range.endLine) {
        continue
      }
      if (smaller(statement, covering)) {
        covering = statement
      }
    }
    if (covering !== undefined) {
      return { startLine: covering.startLine, endLine: covering.endLine }
    }

    // Nothing contains the range: it spans several statements, which at the top
    // level of a module is the usual shape. Each edge grows out to the smallest
    // statement it cuts, and the union covers every statement between them.
    // Looking only for a single covering statement left these ranges slicing
    // every statement they touched, generating nothing for any of them.
    let atStart: LineRange | undefined
    let atEnd: LineRange | undefined
    for (const statement of boundaries) {
      if (
        statement.startLine < range.startLine &&
        statement.endLine >= range.startLine &&
        smaller(statement, atStart)
      ) {
        atStart = statement
      }
      if (
        statement.endLine > range.endLine &&
        statement.startLine <= range.endLine &&
        smaller(statement, atEnd)
      ) {
        atEnd = statement
      }
    }
    return {
      startLine: Math.min(range.startLine, atStart?.startLine ?? range.startLine),
      endLine: Math.max(range.endLine, atEnd?.endLine ?? range.endLine),
    }
  }

  /**
   * Grow a range until no statement straddles it.
   *
   * `widenOne` treats both edges, but one application of it is not enough:
   * moving an edge can expose a further statement straddling the *new* edge.
   * Real ASTs make this ordinary, because statement spans partially overlap --
   * an `if`'s consequent block ends on the line its alternative begins
   * (`} else {`), so a hunk on that line grows to one block while the other is
   * left straddled and Stryker generates nothing for it. A hunk that starts
   * inside a nested statement and runs into the next top-level statement fails
   * the same way: the start edge grows to the innermost statement it cut and
   * leaves the encloser straddled.
   *
   * Termination: growth is monotone, each step only moving edges outward, and it
   * is bounded by the outermost statement in `boundaries`. The step cap is a
   * guard against a malformed boundary set rather than a normal exit -- one
   * statement can move an edge at most once, so a run longer than `boundaries`
   * means the range had already stopped growing.
   */
  const widenToFixpoint = (range: LineRange): LineRange => {
    let current = range
    for (let step = 0; step <= boundaries.length + 1; step += 1) {
      // A range that is exactly some statement's span with nothing straddling it
      // is done: every statement it touches is either held whole by it or holds
      // it whole. Stopping here is what keeps a one-line change inside a long
      // function at its own line rather than following the function out to the
      // module. A range that is not yet a whole statement falls through to
      // `widenOne`, whose own `cutsAStatement` gate decides whether to grow.
      if (isWholeStatement(current) && !straddlesAStatement(current)) {
        return current
      }
      const grown = widenOne(current)
      if (grown.startLine === current.startLine && grown.endLine === current.endLine) {
        return current
      }
      current = grown
    }
    return current
  }

  // Asking instead for a single statement covering the *whole* range failed in
  // three ways, each measured: at the top level of a module nothing covers a
  // range spanning two adjacent statements, so it was returned still cutting
  // both; a range whose two ends happened to touch the boundaries of two
  // *different* statements was taken as already clean while a third statement
  // straddled it; and one pass of edge growth leaves the shapes `widenToFixpoint`
  // above exists for. Each yielded zero mutants for genuinely changed code while
  // the run reported completion -- the silent false evidence this widening exists
  // to prevent.
  return mergeRanges(ranges.map(widenToFixpoint))
}

/**
 * Render one file's ranges as Stryker `mutate` entries.
 *
 * A file with no ranges yields a bare path -- whole-file scope. That is the
 * correct reading for a newly added file, where every line is part of the
 * change, and an added file is the only thing `freezeIntent` calls this with no
 * ranges for: every other selected file must carry ranges or be rejected.
 */
export function toMutateEntries(path: string, ranges: readonly LineRange[]): SelectedFile[] {
  if (ranges.length === 0) {
    return [path]
  }
  return ranges.map((range) => `${path}:${range.startLine}-${range.endLine}`)
}

export interface CohortDefinition {
  readonly name: CohortName
  /** Repository-relative cohort root; "." for the client cohort. */
  readonly root: string
  /** Repository-relative path prefixes whose files are mutable production source. */
  readonly productionPrefixes: readonly string[]
  /**
   * Repository-relative prefixes carved back out of `productionPrefixes`.
   *
   * A production prefix is a directory, so it selects everything beneath it,
   * including tooling that happens to live there. The scripts cohort needs
   * `scripts/` without `scripts/mutation-falsification/`: the latter is this
   * pipeline's own machinery, and mutating the code that decides what counts as
   * killed, survived, or inconclusive to ask whether that same code notices is
   * circular. The exclusion is recorded with its own reason rather than applied
   * silently, because the receipt's `excluded` list is supposed to be a complete
   * account of the diff.
   */
  readonly excludedPrefixes?: readonly string[]
}

const PRODUCTION_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"]

export function isTestPath(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1)
  return (
    /\.test\.[cm]?tsx?$/.test(base) ||
    /\.conformance\.test\./.test(base) ||
    path.includes("/test/") ||
    path.includes("/__tests__/")
  )
}

/**
 * Whether a path is a test FILE a runner executes, as opposed to a file that
 * merely lives under a test directory.
 *
 * `isTestPath` answers "is this production source?" and is deliberately broad:
 * a fixture or helper under `test/` is not production code and must never be
 * mutated. Running a file is a narrower question. A cohort's own suite runs
 * only `*.test.*` files -- reference-implementation discovery matches
 * `.test.ts` names (`reference-implementation/scripts/run-tests-discovery.ts`)
 * -- and a support file such as `test/fixtures/device-ingest-failstop-server.ts`
 * is a child-process entrypoint that exits non-zero when started without the
 * arguments its parent test passes. Selected because it sat under `test/`, three
 * such fixtures ran as tests on PR #141, failed, and rejected the baseline.
 */
function isExecutableTestFile(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1)
  return /\.test\.[cm]?tsx?$/.test(base)
}

function isGeneratedSource(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1)
  return /\.generated\.[cm]?tsx?$/.test(base)
}

function isProductionSourceExtension(path: string): boolean {
  return (
    PRODUCTION_SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension)) &&
    !path.endsWith(".d.ts")
  )
}

function isCohortTestPath(entryPath: string, cohort: CohortDefinition): boolean {
  if (cohort.root !== ".") {
    return entryPath.startsWith(`${cohort.root}/`)
  }
  return cohort.productionPrefixes.some((prefix) => entryPath.startsWith(prefix))
}

/**
 * Classify one diff entry for one cohort.
 *
 * Deleted paths are excluded because there is nothing at head to mutate; the
 * exclusion is recorded rather than dropped so the receipt shows the diff was
 * seen in full. A test-only change selects nothing: it is the accepted blind
 * spot of a diff-scoped design, recorded as `not_applicable` rather than
 * silently reported as a clean run.
 */
export function classifyForCohort(
  entry: DiffEntry,
  cohort: CohortDefinition
): { readonly selected: true } | { readonly selected: false; readonly reason: ExclusionReason } {
  if (entry.status.startsWith("D")) {
    return { selected: false, reason: "deleted" }
  }
  // `test_file` is decided before cohort membership, because a cohort's tests
  // usually live outside its production prefixes -- the reference
  // implementation keeps them in `test/` -- and calling those `outside_cohort`
  // describes them wrongly. Both reasons exclude, so the mutate list is the
  // same either way; only the recorded reason differs, and the receipt is
  // supposed to say why a file was skipped.
  if (isTestPath(entry.path)) {
    return { selected: false, reason: "test_file" }
  }
  const withinCohort = cohort.productionPrefixes.some((prefix) => entry.path.startsWith(prefix))
  if (!withinCohort) {
    return { selected: false, reason: "outside_cohort" }
  }
  // Carved back out of a production prefix that would otherwise swallow it.
  // Checked after cohort membership so the recorded reason is the specific one:
  // a file here is inside the cohort and deliberately held out of it, which is a
  // different fact from a file that was never in the cohort at all.
  if (cohort.excludedPrefixes?.some((prefix) => entry.path.startsWith(prefix))) {
    return { selected: false, reason: "excluded_tooling" }
  }
  if (!isProductionSourceExtension(entry.path)) {
    return { selected: false, reason: "not_production_source" }
  }
  // A `*.generated.*` file is the output of a generator, not authored code: its
  // authored source is the generator and the inputs it reads, and a fault
  // there reaches this file only by regeneration. Mutating it asks whether the
  // suite notices a hand-edit the file's own header forbids. It also cannot
  // run: a drift check that pins such a file compares it byte-for-byte with a
  // fresh regeneration, so Stryker's instrumented copy fails that check in the
  // baseline and rejects it, as it did on PR #141.
  if (isGeneratedSource(entry.path)) {
    return { selected: false, reason: "generated_source" }
  }
  return { selected: true }
}

/**
 * The tests a command-runner cohort should run for this attempt.
 *
 * The command runner reports no per-test identities, so Stryker cannot select
 * tests itself and the selection has to be expressed inside the command. This
 * derives it from the same diff that produced the `mutate` list: every test file
 * the revision touched, cohort-relative, sorted and deduplicated.
 *
 * An empty result means the revision touched no test file in this cohort, which
 * is not the same as "run nothing". The caller falls back to the cohort's whole
 * suite, so a mutant is never recorded as surviving a selection that was empty.
 */
export function selectCohortTests(
  diff: readonly DiffEntry[],
  cohort: CohortDefinition
): SelectedFile[] {
  const selected: SelectedFile[] = []
  for (const entry of diff) {
    if (entry.status.startsWith("D")) {
      continue
    }
    if (!isExecutableTestFile(entry.path)) {
      continue
    }
    // Non-root cohorts can keep tests beside their own root even when tests
    // live outside production prefixes. Root cohorts share the repository root,
    // so their tests must be narrowed by production prefix; otherwise the
    // scripts cohort picks up client/reference tests that its Stryker config
    // cannot honestly run for script mutants.
    if (!isCohortTestPath(entry.path, cohort)) {
      continue
    }
    selected.push(toCohortRelative(entry.path, cohort.root))
  }
  return [...new Set(selected)].sort()
}

/**
 * Whether a test belongs to a nested package that runs its tests its own way.
 *
 * A cohort's command runner executes one command for the whole selection, so
 * every selected test has to be runnable by that one command. A vendored
 * sub-package with its own `package.json` `test` script is not: it declares a
 * different contract. `vendor/brand-react` runs
 * `node --import tsx --import ./css-stub-register.ts` because its tests import
 * `.tsx` components which in turn `import "./components.css"` -- two loaders the
 * cohort command does not carry, and would have to adopt wholesale to run these.
 *
 * Such a test is not part of the cohort's suite either: reference-implementation
 * discovery walks `test/` only (`scripts/run-tests.ts:57`), so these files never
 * run in the cohort's own test job. They reached the baseline solely because the
 * revision touched them, and there they failed with ERR_UNKNOWN_FILE_EXTENSION,
 * rejected the baseline, and cost the attempt every mutant's verdict.
 *
 * Withholding is not skipping, and here it removes no coverage the baseline
 * otherwise had: the package's own `pnpm test` still runs these, and they still
 * fail if broken. They are held out only of a cohort baseline whose single
 * command was never able to execute them.
 *
 * The judgement is the package boundary, not the file extension -- a nested
 * `package.json` declaring its own `test` script is the durable signal that some
 * other runner owns these files.
 */
export function ownedByNestedTestRunner(
  testPath: SelectedFile,
  cohortRoot: string,
  hasOwnTestScript: (packageJsonPath: string) => boolean
): boolean {
  const segments = testPath.split("/")
  // Every directory strictly above the test file, nearest first. The cohort root
  // itself is excluded: its `package.json` is the cohort's own, and treating it
  // as a nested runner would withhold the whole suite.
  for (let depth = segments.length - 1; depth > 0; depth -= 1) {
    const directory = segments.slice(0, depth).join("/")
    const packageJsonPath =
      cohortRoot === "." ? `${directory}/package.json` : `${cohortRoot}/${directory}/package.json`
    if (hasOwnTestScript(packageJsonPath)) {
      return true
    }
  }
  return false
}

/**
 * Whether a test can run inside Stryker's sandbox for a cohort.
 *
 * Stryker copies a cohort into a sandbox rooted at the cohort root and writes
 * each file at its path relative to that root, so nothing above the root exists
 * in the sandbox and no `files` or `ignorePatterns` entry can put it there. A
 * test that reads a repository-root path -- `../../.github/workflows/...`, say --
 * therefore fails with ENOENT in the sandbox while passing on disk. One such
 * failure fails Stryker's initial test run, which rejects the baseline and makes
 * every mutant in the batch inconclusive, so the whole attempt yields nothing.
 *
 * Excluding these is not the same as letting a test skip when its file is
 * missing: the test still runs, and still fails, in the cohort's own suite. It
 * is held out of the mutation baseline only, where it can bear on no mutant --
 * it exercises a file outside the cohort, which no mutant in this batch touches.
 * The exclusion is recorded in the intent packet rather than applied silently.
 */
export function escapesCohortRoot(testPath: SelectedFile, testSource: string): boolean {
  // Git can walk out of a Stryker sandbox to the enclosing checkout metadata.
  // A test that asks for the repository root can then read files outside the
  // copied cohort. That is the same boundary as an explicit ../ path, but the
  // traversal is hidden behind Git.
  if (/\bexecFileSync\(\s*["'`]git["'`]\s*,\s*\[\s*["'`]rev-parse["'`]\s*,\s*["'`]--show-toplevel["'`]/.test(testSource)) {
    return true
  }

  // How far the test's own directory sits below the cohort root. A `../` budget
  // larger than this climbs past the root, which is what leaves the sandbox.
  const depth = testPath.split("/").length - 1

  // Follow simple `join(alias, "relative/path")` bindings as well as direct
  // literals. Tests often derive the repository root through an intermediate
  // cohort-root constant; counting each `..` independently misses that the
  // second join starts at the root rather than at the test directory.
  const aliasDepths = new Map([["__dirname", depth]])
  let foundAlias = true
  while (foundAlias) {
    foundAlias = false
    for (const [, alias, base, relativePath] of testSource.matchAll(
      /(?:const|let)\s+([\w$]+)\s*=\s*join\(\s*([\w$]+)\s*,\s*["'`]([^"'`]*)["'`]\s*\)/g
    )) {
      const baseDepth = aliasDepths.get(base)
      if (baseDepth === undefined || aliasDepths.has(alias)) {
        continue
      }
      let aliasDepth = baseDepth
      for (const segment of relativePath.split("/")) {
        if (segment === "..") {
          aliasDepth -= 1
        } else if (segment !== "" && segment !== ".") {
          aliasDepth += 1
        }
      }
      if (aliasDepth < 0) {
        return true
      }
      aliasDepths.set(alias, aliasDepth)
      foundAlias = true
    }
  }

  // The traversals these tests build with `join(__dirname, "../../...")`. Each
  // literal is measured against the budget rather than matched at a fixed
  // depth, because the same `../../` escapes from `scripts/` but not from
  // `test/nested/`.
  //
  // `join` takes its segments either way, so the same escape has two spellings:
  // one literal `"../../x"`, or separate arguments `"..", "..", "x"`. Measuring
  // only the first missed `join(testDir, "..", "..", "PG-PROFILE-51-REPORT.md")`
  // -- a real repository-root read whose ENOENT in the sandbox rejected a whole
  // cohort's baseline. A run of adjacent `".."` literals is therefore counted as
  // one climb, the same as the slash-joined form it is equivalent to.
  for (const [, literals] of testSource.matchAll(
    /((?:["'`][^"'`\n]*["'`]\s*,\s*)*["'`][^"'`\n]*\.\.[^"'`\n]*["'`])/g
  )) {
    let climbed = 0
    for (const [, literal] of literals.matchAll(/["'`]([^"'`\n]*)["'`]/g)) {
      // A lone `".."` argument climbs one level; a slash-joined literal climbs
      // by its own leading `..` segments. Either way the run ends at the first
      // segment that names something, which is where the descent begins.
      let escaped = false
      for (const segment of literal.split("/")) {
        if (segment === "..") {
          climbed += 1
        } else if (segment !== "." && segment !== "") {
          escaped = true
          break
        }
      }
      if (escaped) {
        break
      }
    }
    if (climbed > depth) {
      return true
    }
  }
  return false
}

/** The only folder whose imports `importsEscapingCohortRoot` follows. */
const TEST_HELPER_PREFIX = "test/"

/**
 * Whether a test imports, through relative imports, a helper that escapes the
 * cohort root.
 *
 * `escapesCohortRoot` reads one file. A test that only imports a helper which
 * reads above the root looks sound from its own text and still fails in the
 * sandbox: `test/people-access-replay.test.ts` imports
 * `test/helpers/people/console-harness.ts`, which imports
 * `../../../../apps/console/.../owner-token.ts`. The sandbox is rooted at the
 * cohort, so that path resolves to `.stryker-tmp/reference-implementation/apps/...`,
 * which no `ignorePatterns` entry can fill; the ERR_MODULE_NOT_FOUND failed the
 * initial test run and rejected the baseline of PR #1342.
 *
 * Only relative imports that land under `test/` are followed. Each helper is
 * judged by its own path (the climb budget is its own depth), and `readSource`
 * returns `undefined` for a path that is not a readable file, which ends that
 * branch.
 */
export function importsEscapingCohortRoot(
  testPath: SelectedFile,
  readSource: (path: SelectedFile) => string | undefined
): boolean {
  const seen = new Set<string>([testPath])
  const queue: string[] = [testPath]
  while (queue.length > 0) {
    const current = queue.shift() as string
    const source = readSource(current)
    if (source === undefined) {
      continue
    }
    const directory = current.split("/").slice(0, -1)
    // The import specifiers the parser finds, so a path quoted in a comment or
    // a string is not mistaken for one.
    for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        continue
      }
      const resolved: string[] = []
      let aboveCohortRoot = false
      for (const segment of [...directory, ...specifier.split("/")]) {
        if (segment === "..") {
          aboveCohortRoot = resolved.pop() === undefined || aboveCohortRoot
        } else if (segment !== "." && segment !== "") {
          resolved.push(segment)
        }
      }
      const helper = resolved.join("/")
      // Test helpers only, and only those inside the cohort. Production modules
      // also climb with `import.meta.url` for paths they read on demand, so
      // judging them here would withhold tests that run in the sandbox without
      // trouble; an import that leaves the cohort is not a file the sandbox has.
      if (aboveCohortRoot || !helper.startsWith(TEST_HELPER_PREFIX) || seen.has(helper)) {
        continue
      }
      seen.add(helper)
      const helperSource = readSource(helper)
      if (helperSource === undefined) {
        continue
      }
      if (escapesCohortRoot(helper, helperSource)) {
        return true
      }
      queue.push(helper)
    }
  }
  return false
}

/**
 * Whether a test reads, as TEXT, a production source file this batch mutates.
 *
 * Some tests assert against the source of a production file rather than its
 * behaviour -- `readFile(new URL("../runtime/controller.ts", ...), "utf8")`
 * followed by a regex. Stryker instruments the files it mutates, rewriting them
 * in the sandbox with a `stryNS_` namespace, mutant switches, and a
 * `// @ts-nocheck` header. A test reading one of those files therefore sees
 * instrumented text, not the authored source its assertion describes, and fails
 * for a reason the revision did not cause.
 *
 * That failure is not a survivor signal. It fails Stryker's initial test run,
 * which rejects the baseline and makes every mutant in the batch inconclusive,
 * so one such test costs the whole attempt its evidence -- the same cost
 * `escapesCohortRoot` exists to prevent, reached by a different route.
 *
 * Unlike `escapesCohortRoot`, this depends on what the batch mutates: the same
 * test is perfectly sound in a batch that mutates nothing it reads. So the
 * mutate list is an input, and a test is withheld only when the two intersect.
 *
 * Withholding is not skipping. The test still runs, and still fails if broken,
 * in the cohort's own suite. It is held out only of a baseline whose
 * instrumentation is precisely what it cannot read.
 *
 * A wrongly withheld test is the expensive error, not the cheap one. Leaving a
 * source-reading test in costs one attempt its evidence, and the log says so.
 * Withholding a behavioural test removes the coverage that would have killed a
 * mutant, and the run still reports a completed baseline -- a survivor for a
 * fault nothing tested. So every judgement here is biased toward RETAINING:
 * only a read whose target this function can resolve to an exact file identity,
 * and which is exactly a mutated file, withholds anything. A read built from a
 * variable, a template with a substitution, or any shape not statically
 * resolvable leaves the test in.
 *
 * `testPath` is the test's own cohort-relative path; it is what the literals are
 * resolved against, since a literal in a test is relative to that test's
 * directory while a mutate entry is relative to the cohort root. Comparing
 * without it -- on a `./`- and `../`-stripped suffix -- treated a fixture at
 * `test/fixtures/src/target.ts` as the mutated `src/target.ts`. Those are
 * different real files, and the test reading the fixture while EXECUTING the
 * implementation was the exact behavioural coverage that must not be dropped.
 *
 * `mutateEntries` are cohort-relative Stryker entries, either `path` or
 * `path:start-end`; only the path part identifies the file.
 */
export function readsMutatedSource(
  testPath: SelectedFile,
  testSource: string,
  mutateEntries: readonly SelectedFile[]
): boolean {
  const mutatedPaths = new Set(mutateEntries.map((entry) => entry.split(":")[0]))
  if (mutatedPaths.size === 0) {
    return false
  }
  const testDirectory = testPath.includes("/") ? testPath.slice(0, testPath.lastIndexOf("/")) : ""
  for (const literal of readArgumentPathLiterals(testSource)) {
    const resolved = resolveCohortRelative(testDirectory, literal)
    if (resolved !== undefined && mutatedPaths.has(resolved)) {
      return true
    }
  }
  return false
}

/**
 * The string literals appearing inside the ARGUMENTS of a file-reading call.
 *
 * Parsing rather than scanning is the whole point. The anchor is the
 * `readFile`/`readFileSync` callee -- plain or as a member call -- and what
 * counts is the literals within that call's argument list, at any nesting depth,
 * so the three spellings in this repo all work: `readFile(new URL(p,
 * import.meta.url))`, `readFileSync(join(__dirname, p))`, and `fs.readFileSync(p)`.
 *
 * Taking the argument text as "everything up to a semicolon or newline" instead
 * read past the call's closing paren. This repo writes no semicolons, so that
 * span ran to the end of the line and swept in whatever followed -- including a
 * dynamic `import("../src/target.ts")` after an unrelated `readFile`, which was
 * then treated as a read of the mutated file and withheld the test. An argument
 * list has an exact end, and the parser knows where it is.
 *
 * Only literals with no substitutions are returned. A template holding `${...}`
 * names no single statically knowable file, and guessing at one would withhold a
 * test on a path that was never read.
 */
function readArgumentPathLiterals(testSource: string): string[] {
  const sourceFile = ts.createSourceFile(
    "test.ts",
    testSource,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true
  )
  const literals: string[] = []

  const isReadCallee = (expression: ts.Expression): boolean => {
    const name = ts.isPropertyAccessExpression(expression)
      ? expression.name.text
      : ts.isIdentifier(expression)
        ? expression.text
        : undefined
    return name === "readFile" || name === "readFileSync"
  }

  /** Every substitution-free string literal inside one subtree. */
  const collectLiterals = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.push(node.text)
    }
    ts.forEachChild(node, collectLiterals)
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isReadCallee(node.expression)) {
      // The arguments only. The callee subtree is deliberately skipped: a
      // member-call receiver is not something the call reads.
      for (const argument of node.arguments) {
        collectLiterals(argument)
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sourceFile, visit)
  return literals
}

/**
 * Resolve a path literal read by a test into a cohort-relative file identity,
 * or `undefined` when it names no statically knowable file inside the cohort.
 *
 * `directory` is the reading test's own cohort-relative directory, so
 * `../runtime/controller.ts` read from `test/web-push.test.ts` resolves to
 * `runtime/controller.ts` -- the form a mutate entry takes -- while
 * `./fixtures/src/target.ts` read from the same place resolves to
 * `test/fixtures/src/target.ts` and matches no mutate entry, because it is a
 * different file.
 *
 * `undefined` is returned for anything not a plain relative path: an absolute
 * path, a bare specifier, a URL, or a literal that climbs above the cohort root.
 * None of those can be compared to a cohort-relative mutate entry, and the bias
 * on an unresolvable read is to retain the test.
 */
function resolveCohortRelative(directory: string, literal: string): string | undefined {
  if (literal.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(literal)) {
    return undefined
  }
  if (!literal.startsWith("./") && !literal.startsWith("../")) {
    // A bare specifier like `node:fs` or a package name names no file in the
    // cohort tree. A literal that is already cohort-relative is not a shape any
    // read in this repo writes, and reading it as one would resurrect the
    // context-free comparison this function replaces.
    return undefined
  }
  const segments = directory === "" ? [] : directory.split("/")
  for (const segment of literal.split("/")) {
    if (segment === "" || segment === ".") {
      continue
    }
    if (segment === "..") {
      if (segments.length === 0) {
        // Climbs above the cohort root. `escapesCohortRoot` is what handles
        // that case; it is not a read of a file this batch mutates.
        return undefined
      }
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.length === 0 ? undefined : segments.join("/")
}

/**
 * The cohort-relative files a module imports by a relative specifier.
 *
 * Static `import`/`export ... from` declarations and `import("...")` calls with
 * a literal argument count. A specifier without an extension also names its
 * `.ts` sibling, the one extensionless form this repository writes. Anything
 * not statically resolvable is left out.
 */
export function relativeImports(modulePath: SelectedFile, source: string): SelectedFile[] {
  const sourceFile = ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true)
  const directory = modulePath.includes("/") ? modulePath.slice(0, modulePath.lastIndexOf("/")) : ""
  const found = new Set<SelectedFile>()
  const add = (specifier: string): void => {
    const resolved = resolveCohortRelative(directory, specifier)
    if (resolved === undefined) {
      return
    }
    found.add(resolved)
    if (!/\.[cm]?[jt]sx?$|\.json$/.test(resolved)) {
      found.add(`${resolved}.ts`)
    }
  }
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !isErasedAtRuntime(node)
    ) {
      add(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      add(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sourceFile, visit)
  return [...found].sort()
}

/**
 * Whether an import or re-export disappears when types are stripped.
 *
 * `import type`, `export type ... from`, and a declaration whose every named
 * specifier is `type` load nothing under tsx, which drops the whole statement.
 * Counting them would relate a test to a file it never loads; with coverage
 * analysis off, every mutant there would then be reported as a survivor.
 */
function isErasedAtRuntime(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) {
      return true
    }
    const clause = node.exportClause
    return (
      clause !== undefined &&
      ts.isNamedExports(clause) &&
      clause.elements.length > 0 &&
      clause.elements.every((element) => element.isTypeOnly)
    )
  }
  const clause = node.importClause
  if (clause === undefined) {
    // `import "./x.ts"` is a side-effect import: it always loads.
    return false
  }
  if (clause.isTypeOnly) {
    return true
  }
  const bindings = clause.namedBindings
  return (
    clause.name === undefined &&
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  )
}

/**
 * The candidate files a test exercises through its own imports.
 *
 * Import edges are followed through test-support modules -- helpers and
 * fixtures under the cohort's test tree -- and stop at the first file outside
 * it. A test that imports `../server/index.ts` reaches most of the server, and
 * following production imports transitively would call every test related to
 * every file, which selects nothing. `readModule` returns a module's source, or
 * `undefined` when it does not exist.
 */
export function exercisedCandidates(
  testPath: SelectedFile,
  candidates: ReadonlySet<SelectedFile>,
  isSupportModule: (path: SelectedFile) => boolean,
  readModule: (path: SelectedFile) => string | undefined
): SelectedFile[] {
  const reached = new Set<SelectedFile>()
  const visited = new Set<SelectedFile>([testPath])
  const pending = [testPath]
  while (pending.length > 0) {
    const current = pending.pop() as SelectedFile
    const source = readModule(current)
    if (source === undefined) {
      continue
    }
    for (const target of relativeImports(current, source)) {
      if (candidates.has(target)) {
        reached.add(target)
      } else if (!visited.has(target) && isSupportModule(target)) {
        visited.add(target)
        pending.push(target)
      }
    }
  }
  return [...reached].sort()
}

/**
 * Decide whether an attempt fits its bound and, if not, which files it samples.
 *
 * The revision fits when its changed lines and its test selection are both
 * within the bound; then nothing changes. Otherwise files are taken in an order
 * fixed by `digest(sampleKey, path)` -- reproducible for one revision, different
 * for the next, so repeated pushes spread over the change set rather than
 * re-testing the same files. A file is taken when at least one candidate test
 * exercises it and taking it keeps both totals within the bound. The tests run
 * are exactly the tests that exercise the files taken.
 *
 * A file no candidate test exercises is never sampled: every mutant in it would
 * survive a selection that does not reach it, which is a false survivor rather
 * than evidence.
 *
 * When no file can be taken the result is `not_attempted`, and says which of two
 * facts left it empty: no changed file has a statically traced test, or traced
 * tests exist and none fits both limits.
 */
export function sampleAttempt(input: {
  readonly scope: IntentPacket["scope"]
  /** The cohort-relative tests the complete attempt would run. */
  readonly tests: readonly SelectedFile[]
  /** The candidates `test` exercises; see {@link exercisedCandidates}. */
  readonly exercisedBy: (test: SelectedFile) => readonly SelectedFile[]
  /** Line count of a file scoped `whole_file`. */
  readonly wholeFileLines: (path: SelectedFile) => number
  readonly bound: AttemptBound
  readonly sampleKey: string
}):
  | { readonly kind: "complete" }
  | {
      readonly kind: "partial"
      readonly paths: ReadonlySet<SelectedFile>
      readonly tests: readonly SelectedFile[]
      readonly completeness: Extract<Completeness, { kind: "partial" }>
    }
  | { readonly kind: "not_attempted"; readonly completeness: NotAttempted } {
  const linesOf = (entry: IntentPacket["scope"][number]): number =>
    entry.kind === "whole_file"
      ? input.wholeFileLines(entry.path)
      : entry.ranges.reduce((total, range) => total + range.endLine - range.startLine + 1, 0)
  const totalLines = input.scope.reduce((total, entry) => total + linesOf(entry), 0)
  if (totalLines <= input.bound.maxChangedLines && input.tests.length <= input.bound.maxTests) {
    return { kind: "complete" }
  }

  const testsOf = new Map<SelectedFile, SelectedFile[]>()
  const tracedTests = new Set<SelectedFile>()
  for (const test of input.tests) {
    for (const path of input.exercisedBy(test)) {
      testsOf.set(path, [...(testsOf.get(path) ?? []), test])
      tracedTests.add(test)
    }
  }

  const order = (path: SelectedFile): string => digestOf(`${input.sampleKey}\0${path}`)
  const ordered = [...input.scope].sort((left, right) =>
    order(left.path) < order(right.path) ? -1 : order(left.path) > order(right.path) ? 1 : 0
  )
  const paths = new Set<SelectedFile>()
  const tests = new Set<SelectedFile>()
  let sampledLines = 0
  for (const entry of ordered) {
    const exercising = testsOf.get(entry.path) ?? []
    if (exercising.length === 0) {
      continue
    }
    const lines = linesOf(entry)
    const testsAfter = new Set([...tests, ...exercising])
    if (sampledLines + lines > input.bound.maxChangedLines || testsAfter.size > input.bound.maxTests) {
      continue
    }
    paths.add(entry.path)
    for (const test of exercising) {
      tests.add(test)
    }
    sampledLines += lines
  }

  if (paths.size === 0) {
    return {
      kind: "not_attempted",
      completeness: {
        kind: "not_attempted",
        reason: tracedTests.size === 0 ? "no_traceable_test" : "no_candidate_fits_bound",
        bound: input.bound,
        files: { total: input.scope.length },
        changedLines: { total: totalLines },
        tests: { selected: input.tests.length, traced: tracedTests.size },
      },
    }
  }

  return {
    kind: "partial",
    paths,
    tests: [...tests].sort(),
    completeness: {
      kind: "partial",
      bound: input.bound,
      sampleKey: input.sampleKey,
      files: { sampled: paths.size, total: input.scope.length },
      changedLines: { sampled: sampledLines, total: totalLines },
      tests: { sampled: tests.size, total: input.tests.length },
    },
  }
}

/** Make a repository-relative path cohort-relative, so it can be a `mutate` glob. */
export function toCohortRelative(path: string, cohortRoot: string): string {
  if (cohortRoot === ".") {
    return path
  }
  const prefix = `${cohortRoot}/`
  return path.startsWith(prefix) ? path.slice(prefix.length) : path
}

/**
 * Canonical JSON per RFC 8785's ordering rule: object keys sorted by code unit,
 * no insignificant whitespace. Two packets with the same content therefore have
 * the same bytes and the same digest regardless of construction order.
 */
export function canonicalJSON(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null"
  }
  if (Array.isArray(value)) {
    return `[${value.map((element) => canonicalJSON(element)).join(",")}]`
  }
  const record = value as Record<string, unknown>
  const members = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJSON(record[key])}`)
  return `{${members.join(",")}}`
}

export function digestOf(bytes: string): string {
  return `sha256:${createHash("sha256").update(bytes, "utf8").digest("hex")}`
}

/**
 * Build the frozen intent packet. The digest is computed over the packet's own
 * canonical bytes with the digest field absent, so it cannot be asserted by a
 * caller; `verifyIntentDigest` recomputes it the same way.
 */
export function freezeIntent(input: {
  readonly cohort: CohortDefinition
  readonly baseCommit: string
  readonly headCommit: string
  readonly diff: readonly DiffEntry[]
  readonly executionInputs: ExecutionInputs
  /**
   * Changed line ranges per repository-relative path, already widened to whole
   * statements by the caller, which is the only place with a parser. A selected
   * path absent from this map, or present with no ranges, is an error unless the
   * diff gave it status `A`; it is never quietly promoted to whole-file scope.
   */
  readonly hunks?: ReadonlyMap<string, readonly LineRange[]>
  /**
   * A bounded sample from {@link sampleAttempt}. Selected files outside
   * `paths` (cohort-relative) are deferred: recorded in `excluded`, not mutated.
   */
  readonly sample?: {
    readonly paths: ReadonlySet<SelectedFile>
    readonly completeness: Extract<Completeness, { kind: "partial" | "not_attempted" }>
  }
}): IntentPacket {
  const selectedPaths: string[] = []
  const excluded: { path: string; reason: ExclusionReason }[] = []
  for (const entry of input.diff) {
    const verdict = classifyForCohort(entry, input.cohort)
    if (!verdict.selected) {
      excluded.push({ path: entry.path, reason: verdict.reason })
      continue
    }
    if (
      input.sample !== undefined &&
      !input.sample.paths.has(toCohortRelative(entry.path, input.cohort.root))
    ) {
      excluded.push({ path: entry.path, reason: "deferred_by_attempt_bound" })
      continue
    }
    selectedPaths.push(entry.path)
  }

  // A newly added file has no prior revision to diff against line by line: the
  // whole file is the change, so whole-file scope is the accurate scope for it
  // rather than a concession. Every other selected file is scoped to the ranges
  // the diff attributed to it.
  const statusByPath = new Map(input.diff.map((entry) => [entry.path, entry.status]))

  const scope: { path: string; kind: "changed_ranges" | "whole_file"; ranges: LineRange[] }[] = []
  const mutate: SelectedFile[] = []
  for (const path of [...new Set(selectedPaths)].sort()) {
    const relative = toCohortRelative(path, input.cohort.root)
    const status = statusByPath.get(path) ?? ""

    // Whole-file scope is keyed on the status, never on an empty range list.
    // Deriving it from "no ranges" instead made it reachable by accident: a
    // 100%-similarity rename produces no `git diff -U0` hunk at all, and a
    // modification whose only hunk is a pure deletion contributes no range by
    // design, so both used to be scoped to the entire file and recorded as
    // "added in this revision". That is the whole-file cost this scoping exists
    // to remove, reappearing silently, on a revision that added nothing.
    if (status.startsWith("A")) {
      scope.push({ path: relative, kind: "whole_file", ranges: [] })
      mutate.push(...toMutateEntries(relative, []))
      continue
    }

    // `Map.get` distinguishes "no entry for this path" from "an entry whose
    // ranges are empty" -- `parseUnifiedZeroHunks` only ever inserts a path
    // when `git diff -U0` emits a `+++ b/<path>` header for it at all, so an
    // ABSENT entry means git supplied no hunk output whatsoever (a
    // 100%-similarity rename: the file's bytes are identical at head, and
    // its being selected as changed at all is exactly the anomaly this
    // scoping exists to catch). A PRESENT entry with an empty array means
    // git did emit hunks for the file, and every one of them was a pure
    // deletion (`newCount` 0 -- see `parseUnifiedZeroHunks`'s doc comment:
    // deleted content cannot carry a fault into head, so it contributes no
    // range by design). These are not the same fact and must not collapse
    // into the same branch: the first is a signal something is wrong with
    // what the diff even claims changed; the second is an ordinary,
    // legitimate code change (removing dead code) that happens to leave
    // nothing mutable behind.
    const entry = input.hunks?.get(path)
    if (entry === undefined) {
      // The caller selected this file, so the evidence has to say which of
      // its lines were mutated; there is no reading of "none" that a
      // completed run could honestly report. A revision that legitimately
      // changes no line of a selected file -- a pure rename -- must drop it
      // from the diff rather than have it silently mutated whole.
      throw new Error(
        `${relative} was selected for mutation (status ${status || "unknown"}) but has no ` +
          `changed line ranges. Whole-file scope is reserved for added files; a selected file ` +
          `with no derived ranges cannot be scoped, and silently mutating it in full would ` +
          `report evidence this revision's diff does not support.`
      )
    }
    const ranges = [...entry]
    if (ranges.length === 0) {
      // A modification whose diff exists but whose every hunk is a pure
      // deletion changed zero lines AT HEAD -- there is nothing left to
      // mutate, the same fact a deleted or renamed-with-no-content-change
      // file already records via `excluded`, not a crash.
      excluded.push({ path, reason: "no_mutable_change" })
      continue
    }
    scope.push({ path: relative, kind: "changed_ranges", ranges })
    mutate.push(...toMutateEntries(relative, ranges))
  }
  mutate.sort()
  excluded.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))

  // The sentinel says "this attempt read no configuration", which only a cohort
  // that never runs can truthfully say. Allowing it on an applicable packet
  // would let a revision that DOES mutate production code record evidence
  // naming no configuration, which is the failure this whole distinction exists
  // to keep out.
  if (mutate.length > 0 && input.executionInputs.configDigest === NO_CONFIGURATION_READ) {
    throw new Error(
      `the ${input.cohort.name} cohort selected ${mutate.length} mutation target(s) in this ` +
        `revision, so it runs an engine against a configuration, but its execution inputs ` +
        `record ${NO_CONFIGURATION_READ}. An applicable attempt must name the configuration ` +
        `whose bytes produced its evidence.`
    )
  }

  const body = {
    schema: "pdpp.mutation.intent.v1" as const,
    cohort: input.cohort.name,
    baseCommit: input.baseCommit,
    headCommit: input.headCommit,
    mutate,
    scope,
    excluded,
    executionInputs: input.executionInputs,
    // A `not_attempted` packet has files to mutate and defers every one of them:
    // it is applicable, and the engine is not run. Reading its empty `mutate` as
    // "nothing changed" would print the wrong sentence for it.
    applicability: (mutate.length === 0 && input.sample?.completeness.kind !== "not_attempted"
      ? "not_applicable"
      : "applicable") as
      | "applicable"
      | "not_applicable",
    completeness: (input.sample?.completeness ?? { kind: "complete" }) as Completeness,
  }
  return { ...body, intentDigest: digestOf(canonicalJSON(body)) }
}

/**
 * Turn a parsed intent file into an {@link IntentPacket}, or say what is wrong with
 * it. The digest proves the bytes were not edited after freezing; it does not prove
 * the bytes were ever a packet, so the shape is checked first and the digest second.
 * This is the one place a packet enters the projection step.
 */
export function readIntentPacket(raw: unknown): IntentPacket {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
  const completeness = record.completeness as { kind?: unknown } | null | undefined
  const problems: string[] = []
  if (typeof record.intentDigest !== "string") {
    problems.push("intentDigest is not a string")
  }
  if (!Array.isArray(record.mutate) || record.mutate.some((entry) => typeof entry !== "string")) {
    problems.push("mutate is not a list of strings")
  }
  if (completeness?.kind === "not_attempted") {
    if (!isNotAttempted(completeness)) {
      problems.push(
        "completeness is not_attempted without a known reason and the counts that go with it"
      )
    }
  } else if (completeness?.kind !== "complete" && completeness?.kind !== "partial") {
    problems.push("completeness.kind is not complete, partial or not_attempted")
  }
  if (problems.length > 0) {
    throw new Error(`intent packet is malformed: ${problems.join("; ")}`)
  }
  const packet = raw as IntentPacket
  if (!verifyIntentDigest(packet)) {
    // The packet was edited between freezing and projection. Refusing here is the
    // point: evidence bound to an intent nobody can vouch for is not evidence.
    throw new Error(`intent packet digest does not match its contents: ${packet.intentDigest}`)
  }
  return packet
}

export function verifyIntentDigest(packet: IntentPacket): boolean {
  const { intentDigest, ...body } = packet
  return digestOf(canonicalJSON(body)) === intentDigest
}
