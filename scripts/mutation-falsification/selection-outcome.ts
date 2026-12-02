// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What the test selection for one attempt amounted to, and whether the engine
// may start on it.
//
// `selected-tests.txt` cannot carry this by itself. An empty file means two
// different things: "no test changed in this revision, so nothing narrows the
// cohort's own suite" and "tests were selected but every one was withheld from
// the baseline". The runners read the first as "run the whole cohort", which is
// right for the first and wrong for the second -- it brings back exactly the
// tests that were withheld because they cannot run in the sandbox or cannot read
// the source they assert on. The distinction is therefore written down beside the
// file, by the step that knows it, and read back by the step that acts on it.

/**
 * Why a bounded attempt could sample no changed file at all. Both are facts about
 * the revision and the bound, not about the tests' quality, so neither is a
 * failure.
 */
export type NotAttemptedReason = "no_traceable_test" | "no_candidate_fits_bound"

/**
 * The completeness an intent records when the attempt bound left nothing to
 * mutate: every changed production file is deferred, and the reason says why.
 * The counts are the denominator a reader needs to read "0 attempted".
 */
export interface NotAttempted {
  readonly kind: "not_attempted"
  readonly reason: NotAttemptedReason
  readonly bound: { readonly maxChangedLines: number; readonly maxTests: number }
  readonly files: { readonly total: number }
  readonly changedLines: { readonly total: number }
  /** `selected` runnable tests offered to the sample; `traced` of them exercise a changed file. */
  readonly tests: { readonly selected: number; readonly traced: number }
}

const NOT_ATTEMPTED_TEXT: Record<NotAttemptedReason, string> = {
  no_traceable_test:
    "no test file selected for this revision statically imports a changed production file, " +
    "so no test can inform a mutant in it",
  no_candidate_fits_bound:
    "tests that exercise the changed production files exist, but no changed file fits the " +
    "attempt bound together with the tests that exercise it",
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0

/** A record with exactly these keys, each a count. Extra keys are refused: the packet is hashed whole. */
const hasExactCounts = (value: unknown, keys: readonly string[]): value is Record<string, number> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => isCount((value as Record<string, unknown>)[key]))

const NOT_ATTEMPTED_KEYS = ["kind", "reason", "bound", "files", "changedLines", "tests"]

/**
 * Whether a parsed JSON value has the shape of {@link NotAttempted}: a reason this
 * program can say in words, every count the sentence prints, and counts that agree
 * with that reason. An intent is read from a file, so the type alone vouches for
 * nothing, and an intact digest only proves the bytes were not edited afterwards.
 */
export function isNotAttempted(value: unknown): value is NotAttempted {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  const record = value as Record<string, unknown>
  if (
    Object.keys(record).length !== NOT_ATTEMPTED_KEYS.length ||
    !NOT_ATTEMPTED_KEYS.every((key) => Object.hasOwn(record, key)) ||
    record.kind !== "not_attempted" ||
    typeof record.reason !== "string" ||
    !Object.hasOwn(NOT_ATTEMPTED_TEXT, record.reason) ||
    !hasExactCounts(record.bound, ["maxChangedLines", "maxTests"]) ||
    !hasExactCounts(record.files, ["total"]) ||
    !hasExactCounts(record.changedLines, ["total"]) ||
    !hasExactCounts(record.tests, ["selected", "traced"])
  ) {
    return false
  }
  const { bound, tests } = record as { bound: Record<string, number>; tests: Record<string, number> }
  // A bound of zero admits no file, so it could never have been the cause of a deferral.
  if (bound.maxChangedLines < 1 || bound.maxTests < 1 || tests.traced > tests.selected) {
    return false
  }
  // The reason is derived from the traced count (`sampleAttempt`): none traced is
  // `no_traceable_test`, some traced but none fitting is `no_candidate_fits_bound`.
  return record.reason === "no_traceable_test" ? tests.traced === 0 : tests.traced > 0
}

/** The one sentence a reader sees, in the log and in the job summary. */
export function describeNotAttempted(completeness: NotAttempted): string {
  const { bound, files, changedLines, tests } = completeness
  const why =
    NOT_ATTEMPTED_TEXT[completeness.reason] ??
    "the attempt recorded no reason, so none can be stated here"
  return (
    `Not applicable: ${why}. ` +
    `0 of ${files.total} changed production files (0 of ${changedLines.total} changed lines) ` +
    `attempted; ${tests.selected} selected test files, ${tests.traced} of them tracing to a ` +
    `changed file; bound ${bound.maxChangedLines} changed lines and ${bound.maxTests} test ` +
    `files per trial. This is not a pass and not a failure; no mutation evidence exists for it.`
  )
}

export type SelectionOutcome =
  /** One or more tests are listed; the runner runs exactly those. */
  | "selected"
  /**
   * No test changed in this revision, so there is nothing to narrow the cohort's
   * own suite. Running that whole suite is an explicit choice of the cohort's
   * configuration (`wholeCohortTests`, or the root Vitest project with per-test
   * coverage), recorded here rather than inferred from an empty list.
   */
  | "whole_cohort"
  /**
   * Tests were requested and every one was withheld. Running the cohort anyway
   * would run the withheld tests, so no engine run is attempted.
   */
  | "none_runnable"
  /**
   * The attempt bound left no changed file with a test that fits (see
   * {@link NotAttemptedReason}). No suite fallback, for the reason above.
   */
  | NotAttemptedReason

const OUTCOMES: readonly SelectionOutcome[] = [
  "selected",
  "whole_cohort",
  "none_runnable",
  "no_traceable_test",
  "no_candidate_fits_bound",
]

/**
 * @param requested tests the revision (or the attempt bound's inventory) put in
 *   front of the withholding filters
 * @param runnable tests left after every filter
 */
export function classifySelection(
  requested: number,
  runnable: number
): SelectionOutcome {
  if (runnable > 0) {
    return "selected"
  }
  return requested > 0 ? "none_runnable" : "whole_cohort"
}

/** The engine-exit value the receipt records when the engine was not started. */
export const ENGINE_NOT_RUN = "not_run"

export type EnginePlan =
  | { readonly run: true }
  | {
      readonly run: false
      readonly engineExit: typeof ENGINE_NOT_RUN
      readonly reason: string
    }

/**
 * Whether Stryker may start. An outcome this function does not recognise is an
 * error, not a default: the one answer that must never be reached by accident is
 * "run everything".
 */
export function planEngineRun(outcome: string): EnginePlan {
  if (!OUTCOMES.includes(outcome as SelectionOutcome)) {
    throw new Error(
      `unrecognised test-selection outcome ${JSON.stringify(outcome)}; expected one of ` +
        `${OUTCOMES.join(", ")}. The engine is not started on a selection nobody classified.`
    )
  }
  if (outcome === "none_runnable") {
    return {
      run: false,
      engineExit: ENGINE_NOT_RUN,
      reason:
        "every test selected for this revision was withheld from the mutation baseline, so no " +
        "test can inform a mutant and the engine was not started. Running the cohort's whole " +
        "suite instead would run the withheld tests.",
    }
  }
  if (outcome === "no_traceable_test" || outcome === "no_candidate_fits_bound") {
    return {
      run: false,
      engineExit: ENGINE_NOT_RUN,
      reason: `${NOT_ATTEMPTED_TEXT[outcome]}, so the engine was not started and the cohort's whole suite was not run instead.`,
    }
  }
  return { run: true }
}
