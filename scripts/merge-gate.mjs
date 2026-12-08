#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The one check a branch ruleset requires. It waits for every other workflow
// that GitHub started for the same commit and event, then passes only when all
// of them passed or were skipped. Which tests must pass is therefore decided by
// the workflow files in this repository, not by the repository settings: add or
// remove a workflow and the gate follows without a settings change.
//
// Runs of the same workflow for the same commit (a reopened pull request, a
// re-run) are reduced to the newest one. Runs of this workflow are ignored.
//
// MERGE_GATE_EXPECT names workflows that run on every pull request, and
// MERGE_GATE_EXPECT_MERGE_QUEUE every workflow that runs on a merge-queue
// build. The gate keeps waiting until each of them has a run, so a run that
// GitHub creates late cannot be missed. A renamed workflow makes the gate time
// out, not pass.

import { pathToFileURL } from "node:url"

const PASSING = new Set(["success", "skipped", "neutral"])

/**
 * @param {Array<{id: number, workflow_id: number, name: string, status: string, conclusion: string | null, run_number: number, run_attempt?: number, html_url?: string}>} runs
 * @param {number} selfWorkflowId
 * @param {string[]} [expected] workflow names that must have a run
 * @returns {{state: "pending" | "pass" | "fail", pending: string[], failed: string[]}}
 */
export function mergeGateVerdict(runs, selfWorkflowId, expected = []) {
  const newest = new Map()
  for (const run of runs) {
    if (run.workflow_id === selfWorkflowId) continue
    const seen = newest.get(run.workflow_id)
    const order = (r) => [r.run_number, r.run_attempt ?? 1]
    if (!seen || compare(order(run), order(seen)) > 0) newest.set(run.workflow_id, run)
  }
  const pending = []
  const failed = []
  const present = new Set([...newest.values()].map((run) => run.name))
  for (const name of expected) if (!present.has(name)) pending.push(`${name} (not started)`)
  for (const run of newest.values()) {
    if (run.status !== "completed") pending.push(run.name)
    else if (!PASSING.has(run.conclusion ?? "")) failed.push(`${run.name}: ${run.conclusion}`)
  }
  pending.sort()
  failed.sort()
  const state = failed.length > 0 ? "fail" : pending.length > 0 ? "pending" : "pass"
  return { state, pending, failed }
}

function compare(a, b) {
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Rate limits (403, 429), server errors and network errors are retried with a
// growing delay. Any other error status fails the gate.
async function getJson(url, token) {
  for (let attempt = 1; ; attempt += 1) {
    let response
    try {
      response = await fetch(url, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      })
    } catch (error) {
      if (attempt >= 8) throw error
      console.log(`GET ${url} failed (${error.message}); retrying`)
      await sleep(attempt * 15_000)
      continue
    }
    if (response.ok) return response.json()
    const retryable = response.status === 403 || response.status === 429 || response.status >= 500
    if (!retryable || attempt >= 8) {
      throw new Error(`GET ${url} returned ${response.status}: ${await response.text()}`)
    }
    const retryAfter = Number(response.headers.get("retry-after"))
    const resetAt = Number(response.headers.get("x-ratelimit-reset")) * 1000
    const waitMs = retryAfter > 0 ? retryAfter * 1000 : resetAt > Date.now() ? resetAt - Date.now() + 1000 : attempt * 15_000
    console.log(`GET ${url} returned ${response.status}; retrying in ${Math.round(waitMs / 1000)} s`)
    await sleep(Math.min(waitMs, 10 * 60_000))
  }
}

async function listRuns({ repo, headSha, event, token }) {
  const runs = []
  for (let page = 1; ; page += 1) {
    const url = `https://api.github.com/repos/${repo}/actions/runs?head_sha=${headSha}&event=${event}&per_page=100&page=${page}`
    const body = await getJson(url, token)
    runs.push(...body.workflow_runs)
    if (body.workflow_runs.length < 100) return runs
  }
}

export function expectedWorkflows(event, env) {
  const list = event === "merge_group" ? env.MERGE_GATE_EXPECT_MERGE_QUEUE : env.MERGE_GATE_EXPECT
  return (list ?? "")
    .split("\n")
    .map((name) => name.trim())
    .filter(Boolean)
}

// The runs list can lag behind a run that just started, so the gate's own run
// may be missing from the first lists. Wait for it instead of failing.
export async function findOwnRun(listOnce, runId, { attempts = 10, intervalMs = 30_000, wait = sleep, log = console.log } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const runs = await listOnce()
    const self = runs.find((run) => run.id === runId)
    if (self) return { runs, self }
    if (attempt >= attempts) throw new Error(`Run ${runId} is not among the runs for this commit after ${attempts} lists.`)
    log(`Run ${runId} is not listed yet; listing again in ${Math.round(intervalMs / 1000)} s`)
    await wait(intervalMs)
  }
}

async function main() {
  const { GITHUB_REPOSITORY: repo, HEAD_SHA: headSha, GITHUB_EVENT_NAME: event, GITHUB_RUN_ID, GH_TOKEN: token } =
    process.env
  const runId = Number(GITHUB_RUN_ID)
  const intervalMs = Number(process.env.MERGE_GATE_INTERVAL_MS ?? 30_000)
  const expected = expectedWorkflows(event, process.env)
  if (!repo || !headSha || !event || !runId || !token) {
    throw new Error("Needs GITHUB_REPOSITORY, HEAD_SHA, GITHUB_EVENT_NAME, GITHUB_RUN_ID and GH_TOKEN.")
  }
  let lastReport = ""
  let passedOnce = false
  for (;;) {
    const { runs, self } = await findOwnRun(() => listRuns({ repo, headSha, event, token }), runId, { intervalMs })
    const verdict = mergeGateVerdict(runs, self.workflow_id, expected)
    const report = JSON.stringify(verdict)
    if (report !== lastReport) {
      console.log(`${new Date().toISOString()} ${verdict.state}; waiting on: ${verdict.pending.join(", ") || "nothing"}`)
      lastReport = report
    }
    if (verdict.state === "fail") {
      console.error(`These workflows did not pass:\n  ${verdict.failed.join("\n  ")}`)
      console.error("Fix or re-run them, then re-run this check.")
      process.exit(1)
    }
    // A workflow run can be created a moment after this one. Pass only when two
    // polls in a row see nothing left to wait for.
    if (verdict.state === "pass") {
      if (passedOnce) {
        console.log("Every other workflow for this commit passed.")
        return
      }
      passedOnce = true
    } else {
      passedOnce = false
    }
    await sleep(intervalMs)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
