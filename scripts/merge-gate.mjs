#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Advisory summary of other workflows for the same commit and event.
// The native required checks are listed in .github/required-checks.json.
// This summary waits for non-advisory workflows and never changes branch rules.
//
// Runs of the same workflow for the same commit (a reopened pull request, a
// re-run) are reduced to the newest one. Runs of this workflow are ignored.
//
// The gate also works out which workflows GitHub starts for this event, from
// each workflow's triggers (scripts/merge-gate-triggers.json, generated from
// .github/workflows by scripts/write-merge-gate-triggers.mjs) and, on a pull
// request, the files it changes. It waits until each of them has a run, so a
// run that GitHub lists late cannot be missed.

import { readFileSync } from "node:fs"
import { matchesGlob } from "node:path"
import { pathToFileURL } from "node:url"

const PASSING = new Set(["success", "skipped", "neutral"])

/**
 * @param {Array<{id: number, workflow_id: number, name: string, status: string, conclusion: string | null, run_number: number, run_attempt?: number, html_url?: string}>} runs
 * @param {number} selfWorkflowId
 * @param {string[]} [expected] workflow names that must have a run
 * @returns {{state: "pending" | "pass" | "fail", pending: string[], failed: string[]}}
 */
export function mergeGateVerdict(runs, selfWorkflowId, expected = [], advisoryPaths = new Set()) {
  const newest = new Map()
  for (const run of runs) {
    if (run.workflow_id === selfWorkflowId || advisoryPaths.has(run.path)) continue
    const seen = newest.get(run.workflow_id)
    const order = (r) => [r.run_number, r.run_attempt ?? 1]
    if (!seen || compare(order(run), order(seen)) > 0) newest.set(run.workflow_id, run)
  }
  const pending = []
  const failed = []
  const present = [...newest.values()]
  for (const workflow of expected) {
    const name = typeof workflow === "string" ? workflow : workflow.name
    const found = typeof workflow === "string"
      ? present.some(run => run.name === name)
      : present.some(run => run.path === workflow.path)
    if (!found) pending.push(`${name} (not started)`)
  }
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

// GitHub's default pull_request activity types.
const DEFAULT_PULL_REQUEST_TYPES = ["opened", "synchronize", "reopened"]
// GitHub decides path filters from the first 300 changed files only.
export const PATH_FILTER_FILE_LIMIT = 300

const anyMatch = (value, patterns) => patterns.some((pattern) => matchesGlob(value, pattern))

function branchMatches(filter, baseRef) {
  if (filter.branches && !anyMatch(baseRef, filter.branches)) return false
  if (filter["branches-ignore"] && anyMatch(baseRef, filter["branches-ignore"])) return false
  return true
}

/**
 * Whether GitHub starts a workflow with these triggers for this event.
 * @param {{name: string, pullRequest: object | null, mergeGroup: object | null}} workflow
 * @param {{event: string, baseRef: string, action?: string, files?: string[]}} context
 */
export function workflowStarts(workflow, { event, baseRef, action, files = [] }) {
  if (event === "merge_group") return workflow.mergeGroup !== null && branchMatches(workflow.mergeGroup, baseRef)
  const filter = workflow.pullRequest
  if (event !== "pull_request" || filter === null) return false
  if (!(filter.types ?? DEFAULT_PULL_REQUEST_TYPES).includes(action)) return false
  if (!branchMatches(filter, baseRef)) return false
  if (filter.paths && !files.some((file) => anyMatch(file, filter.paths))) return false
  if (filter["paths-ignore"] && files.length > 0 && files.every((file) => anyMatch(file, filter["paths-ignore"]))) {
    return false
  }
  return true
}

// Names of the workflows the gate must see a run of. Past the file limit GitHub's
// path decision cannot be reproduced, so path-filtered workflows are not waited
// for; a run of one that GitHub does start still counts once it is listed.
function expectedWorkflowRuns(workflows, context, advisoryPaths = new Set()) {
  const pathsKnown = context.event !== "pull_request" || (context.files ?? []).length <= PATH_FILTER_FILE_LIMIT
  return workflows
    .filter((workflow) => {
      if (advisoryPaths.has(workflow.path)) return false
      const filter = workflow.pullRequest
      if (!pathsKnown && filter && (filter.paths || filter["paths-ignore"])) return false
      return workflowStarts(workflow, context)
    })
}
export function expectedWorkflows(workflows, context, advisoryPaths = new Set()) {
  return expectedWorkflowRuns(workflows, context, advisoryPaths).map(workflow => workflow.name).sort()
}

// Only the exact configured workflow path is advice. An unreadable or
// malformed list is a hard failure, never an empty or guessed allowlist.
export function readAdvisoryPaths(path = new URL("../.github/required-checks.json", import.meta.url)) {
  const config = JSON.parse(readFileSync(path, "utf8"))
  if (!config || !Array.isArray(config.required) || config.required.length === 0 ||
      !config.advisory || typeof config.advisory !== "object" || Array.isArray(config.advisory)) {
    throw new Error("Invalid required-checks advisory list")
  }
  const result = new Set()
  for (const [file, reason] of Object.entries(config.advisory)) {
    if (!/^[A-Za-z0-9_.-]+\.ya?ml$/.test(file) || typeof reason !== "string" || !reason.trim())
      throw new Error("Invalid required-checks advisory entry")
    result.add(`.github/workflows/${file}`)
  }
  return result
}

async function listChangedFiles({ repo, pullRequest, token }) {
  const files = []
  for (let page = 1; page <= 30; page += 1) {
    const url = `https://api.github.com/repos/${repo}/pulls/${pullRequest}/files?per_page=100&page=${page}`
    const body = await getJson(url, token)
    files.push(...body.map((file) => file.filename))
    if (body.length < 100) break
  }
  return files
}

// Only runs of the gate's own event decide it. Runs for the same commit from an
// earlier event (a pull request reopened at that commit) or another pull request
// sharing it must not: an old failure, or an old pass, listed before the new run
// would decide the gate for it.
// - Every run records the repository and branch it was built from, a fork's
//   too, so runs from any other source are dropped. A same-repository run also
//   lists its pull requests (a fork's lists none), so another pull request from
//   the same branch is dropped too.
// - GitHub creates every run of one event within a second of the gate's own, so
//   runs created more than a minute before it are dropped. A re-run keeps its
//   run's creation time, so re-runs of this event still count.
export const SAME_EVENT_WINDOW_MS = 60_000

export function sameEventRuns(runs, self, pullRequest) {
  const start = Date.parse(self.created_at) - SAME_EVENT_WINDOW_MS
  return runs.filter((run) => {
    if (Date.parse(run.created_at) < start) return false
    if (run.head_branch !== self.head_branch) return false
    if (run.head_repository?.full_name !== self.head_repository?.full_name) return false
    const numbers = (run.pull_requests ?? []).map((pr) => pr.number)
    return !pullRequest || numbers.length === 0 || numbers.includes(Number(pullRequest))
  })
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
  if (!repo || !headSha || !event || !runId || !token || !process.env.BASE_REF) {
    throw new Error("Needs GITHUB_REPOSITORY, HEAD_SHA, GITHUB_EVENT_NAME, GITHUB_RUN_ID, GH_TOKEN and BASE_REF.")
  }
  const workflows = JSON.parse(readFileSync(new URL("./merge-gate-triggers.json", import.meta.url), "utf8"))
  const advisoryPaths = readAdvisoryPaths()
  if (!Array.isArray(workflows) || workflows.some(w => typeof w?.path !== "string" || !w.path.startsWith(".github/workflows/")))
    throw new Error("Workflow trigger file is missing required paths")
  const files =
    event === "pull_request" ? await listChangedFiles({ repo, pullRequest: process.env.PR_NUMBER, token }) : []
  const expected = expectedWorkflowRuns(workflows, {
    event,
    baseRef: process.env.BASE_REF.replace(/^refs\/heads\//, ""),
    action: process.env.EVENT_ACTION,
    files,
  }, advisoryPaths)
  console.log(`Waiting for: ${expected.map(w => w.name).sort().join(", ") || "no named workflows"}`)
  let lastReport = ""
  let passedOnce = false
  for (;;) {
    const { runs, self } = await findOwnRun(() => listRuns({ repo, headSha, event, token }), runId, { intervalMs })
    const verdict = mergeGateVerdict(sameEventRuns(runs, self, process.env.PR_NUMBER), self.workflow_id, expected, advisoryPaths)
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
        console.log("Every non-advisory workflow for this commit passed.")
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
