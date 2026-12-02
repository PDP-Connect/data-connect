// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Renders one attempt receipt as the pull request's job summary.
//
// The summary reports projected outcomes and raw Stryker statuses side by side,
// and never reduces them to a single score. A percentage would have to pick a
// denominator, and every choice of denominator either hides the trials that
// produced no evidence or counts them as if they had.

import { readFileSync } from "node:fs"
import { describeNotAttempted, ENGINE_NOT_RUN } from "./selection-outcome.ts"
import type { AttemptReceipt } from "./stryker-adapter.ts"

const receipt = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as AttemptReceipt
const { killed, survived, inconclusive, validDenominator, rawStatusCounts } = receipt.summary

const lines: string[] = []

// An attempt that was never made has no counts to show: a zero survivors line
// beside it would read as a run that found nothing.
if (receipt.completeness.kind === "not_attempted") {
  process.stdout.write(
    `${describeNotAttempted(receipt.completeness)}\n\nIntent: \`${receipt.intentDigest}\`\nReceipt: \`${receipt.receiptDigest}\`\n`
  )
  process.exit(0)
}

// A bounded attempt says so before any count, because every count below then
// describes the sample and not the revision.
if (receipt.completeness.kind === "partial") {
  const { bound, files, changedLines, tests } = receipt.completeness
  lines.push(
    `**Partial evidence.** This revision's change set exceeds what one attempt can finish ` +
      `(${bound.maxChangedLines} changed lines, ${bound.maxTests} test files per trial). ` +
      `This attempt mutated ${files.sampled} of ${files.total} changed files ` +
      `(${changedLines.sampled} of ${changedLines.total} changed lines), sampled in an order ` +
      `fixed by the head commit, and ran the ${tests.sampled} of ${tests.total} selected tests ` +
      "that import them. Every count below describes that sample. The other files have no " +
      "mutation evidence from this run; the intent lists them as `deferred_by_attempt_bound`.",
    ""
  )
}

// An engine that was never started produced zero counts, which would otherwise
// read as a run that found nothing.
if (receipt.attempt.engineExit === ENGINE_NOT_RUN) {
  lines.push(
    "**The engine was not started.** Every test selected for this revision was withheld from",
    "the mutation baseline, so no test could inform a mutant, and running the cohort's whole",
    "suite would have run the withheld tests. The counts below are zero because nothing ran.",
    "This is not a pass and not a failure.",
    ""
  )
}

lines.push(
  "| Projected outcome | Count |",
  "| --- | --- |",
  `| killed (a test protecting this code failed) | ${killed} |`,
  `| survived (pending triage) | ${survived} |`,
  `| inconclusive | ${inconclusive} |`,
  `| valid denominator (killed + survived) | ${validDenominator} |`,
  "",
  "Inconclusive trials stay outside the valid denominator, so no ratio here is",
  "inflated by dropping the trials that produced no evidence.",
  "",
  "| Raw engine status | Count |",
  "| --- | --- |",
  ...Object.entries(rawStatusCounts)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([status, count]) => `| ${status} | ${count} |`),
  "",
  // `report written` is file existence, which a zero-byte or unparseable report
  // also satisfies. Rendering it alone told a reader the engine had spoken when
  // it had not, so the classification is shown beside it.
  `Engine exit: \`${receipt.attempt.engineExit}\` · report written: ${receipt.attempt.reportPresent} ` +
    `(${receipt.attempt.reportValidity}) · baseline established: ${receipt.attempt.baselineComplete}`,
  "",
  `Intent: \`${receipt.intentDigest}\``,
  `Raw report: \`${receipt.rawReportDigest}\``,
  `Receipt: \`${receipt.receiptDigest}\``,
  ""
)

if (survived > 0) {
  lines.push(
    "A survivor is an observation, not a defect finding. Dismissing one as equivalent",
    "requires a separate triage record written by someone other than the author of",
    "this change.",
    ""
  )
}

if (inconclusive > 0) {
  lines.push(
    "Inconclusive trials produced no evidence either way. In particular a timeout is",
    "not a kill, unreached code is not a survivor, and an engine `Killed` that names",
    "no failing test, or whose output shows the runner crashed, is not a kill.",
    ""
  )
}

process.stdout.write(`${lines.join("\n")}\n`)
