// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The postcondition of the release pipeline: after a run that published a
// release, EVERY lockstep package (scripts/lockstep-packages.ts) is live at
// that version.
//
// This exists because "the release job exited 0" is not the same claim as
// "the release happened". The v2.2.1 failure is the proof: the run reported a
// created tag and one successful publish, then died, and nothing in the
// pipeline ever asserted the difference. The tag said the release existed;
// the registry disagreed; no step was responsible for noticing.
//
// So this step makes the lockstep invariant — the packages share a
// version — an ENFORCED postcondition rather than a property the pipeline
// hopes it maintained. A run that leaves the set incomplete fails here, with
// the missing packages named, instead of succeeding quietly and leaving the
// discovery to whoever installs next.
//
// It is deliberately the LAST step of the publishing path, and deliberately
// re-reads the registry rather than trusting anything the publish steps
// reported about themselves. The maker is not the judge: a publish step
// asserting its own success is exactly the assumption that failed.
//
// PROPAGATION: `npm publish` returning success does not mean every read
// replica can resolve the version yet — this repo has measured ~3 minutes for
// a just-published version to become fetchable. A bare check here would fail
// on a release that is actually fine. So a MISSING answer is retried with a
// bounded wait before it is believed, while an UNKNOWN answer (the registry
// did not answer at all) fails immediately, because waiting cannot turn "I
// could not tell" into an answer.
//
// The wait is an INJECTED PARAMETER defaulting to the real values, not an
// environment override or a test-mode branch. A release run passes nothing and
// gets the real 30s; a test passes a fast wait and still drives this exact
// code. Nothing here reads the environment to decide how long to wait.

import { lockstepPackageNames } from "./lockstep-packages.js"
import { registryStateFor, RegistryUnknownError } from "./release-registry-state.js"

// 8 attempts sleep 7 times = 210s of waiting, above the ~180s propagation lag
// measured for this repo's packages. N attempts sleep N-1 times, so a budget
// quoted as "attempts x delay" overstates the wait by one delay; the numbers
// here are chosen against the real elapsed figure, not the nominal product.
export const PROPAGATION_ATTEMPTS = 8

// The real delay, and the only value any release run uses. There is no
// environment override and no test-mode branch: a code path that behaves
// differently under test is the same defect class this whole step exists to
// catch — a pipeline believing its own report instead of the registry. A test
// that needs a faster retry passes `delayMs` through the same parameter a
// release run leaves at its default, so the path under test IS the production
// path.
export const PROPAGATION_DELAY_MS = 30_000

export const PROPAGATION_BUDGET_MS = (PROPAGATION_ATTEMPTS - 1) * PROPAGATION_DELAY_MS

function fail(message: string): never {
  process.stderr.write(`[verify-release-complete] ${message}\n`)
  process.exit(1)
}

function log(message: string): void {
  process.stdout.write(`[verify-release-complete] ${message}\n`)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// The propagation wait, as an injected parameter. Both fields default to the
// real production values, so every release run gets the real 30s delay and the
// real sleep without passing anything — and a caller that wants a faster retry
// (a test) drives the SAME code path rather than a second one.
export interface PropagationWait {
  /** Milliseconds to wait between attempts. Defaults to the real 30s. */
  delayMs?: number
  /** How to wait. Defaults to a real timer. */
  sleepFn?: (ms: number) => Promise<void>
}

// Resolves once the package is live, or throws after the propagation budget.
// An UNKNOWN registry answer is rethrown immediately rather than retried.
export async function awaitPublished(
  name: string,
  version: string,
  wait: PropagationWait = {}
): Promise<void> {
  const { delayMs = PROPAGATION_DELAY_MS, sleepFn = sleep } = wait
  for (let attempt = 1; attempt <= PROPAGATION_ATTEMPTS; attempt++) {
    let state: "published" | "missing"
    try {
      state = await registryStateFor(name, version)
    } catch (error) {
      if (error instanceof RegistryUnknownError) throw error
      throw error
    }

    if (state === "published") return

    if (attempt === PROPAGATION_ATTEMPTS) {
      // The budget is quoted from the delay ACTUALLY used, not from the
      // production constant: an error message that reports a 210s wait after
      // waiting 70ms is a false statement about what the step did.
      const budgetMs = (PROPAGATION_ATTEMPTS - 1) * delayMs
      throw new Error(
        `${name}@${version} is still not resolvable after ${attempt} attempts ` +
          `(~${Math.round(budgetMs / 1000)}s) — the release is incomplete`
      )
    }

    log(`${name}@${version} not yet resolvable (attempt ${attempt}/${PROPAGATION_ATTEMPTS}), waiting...`)
    await sleepFn(delayMs)
  }
}

// Exported so a test can drive the whole postcondition — argv parsing, the
// per-package loop, the UNKNOWN-vs-MISSING split — with a fast wait, instead of
// asserting against a substitute. `wait` defaults to the production values, so
// the CLI path below passes nothing and behaves exactly as it did.
export async function main(wait: PropagationWait = {}): Promise<void> {
  const version = process.argv[2]
  if (!version) {
    fail("Usage: verify-release-complete.ts <version>")
  }

  const packages = lockstepPackageNames()
  log(`asserting all ${packages.length} lockstep packages are live at ${version}`)

  // All packages are observed against one propagation window. Previously six
  // missing packages spent six sequential 210s wait budgets (over the whole
  // CI deadline), hiding the last failures. Still fail immediately on UNKNOWN;
  // no lookup or publish-ordering barrier classification changes.
  let missing: string[]
  try {
    const outcomes = await Promise.all(packages.map(async name => {
      try {
        await awaitPublished(name, version, wait)
        log(`  ok  ${name}@${version}`)
        return null
      } catch (error) {
        if (error instanceof RegistryUnknownError) throw error
        log(`  MISSING  ${name}@${version}`)
        return name
      }
    }))
    missing = outcomes.filter((name): name is string => name !== null)
  } catch (error) {
    // UNKNOWN is not MISSING; the original exception names the exact package.
    fail(`could not determine whether the release is live: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (missing.length > 0) {
    fail(
      `lockstep release ${version} is INCOMPLETE — missing: ${missing.join(", ")}. ` +
        `The tag claims a release the registry does not hold. Do not re-run this workflow run: ` +
        `the tag is already on this commit, so semantic-release finds zero commits since the last ` +
        `release and resolves no version at all. ${version} stays incomplete. Land the next in-scope ` +
        `commit on main — or any commit plus a forced dispatch — and the next version supersedes it.`
    )
  }

  log(`lockstep release ${version} is complete`)
}

if (process.argv[1] && process.argv[1].endsWith("verify-release-complete.ts")) {
  await main()
}
