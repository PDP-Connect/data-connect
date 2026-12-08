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

import { pathToFileURL } from "node:url"

const PASSING = new Set(["success", "skipped", "neutral"])

/**
 * @param {Array<{id: number, workflow_id: number, name: string, status: string, conclusion: string | null, run_number: number, run_attempt?: number, html_url?: string}>} runs
 * @param {number} selfWorkflowId
 * @returns {{state: "pending" | "pass" | "fail", pending: string[], failed: string[]}}
 */
export function mergeGateVerdict(runs, selfWorkflowId) {
  const newest = new Map()
  for (const run of runs) {
    if (run.workflow_id === selfWorkflowId) continue
    const seen = newest.get(run.workflow_id)
    const order = (r) => [r.run_number, r.run_attempt ?? 1]
    if (!seen || compare(order(run), order(seen)) > 0) newest.set(run.workflow_id, run)
  }
  const pending = []
  const failed = []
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

async function listRuns({ repo, headSha, event, token }) {
  const runs = []
  for (let page = 1; ; page += 1) {
    const url = `https://api.github.com/repos/${repo}/actions/runs?head_sha=${headSha}&event=${event}&per_page=100&page=${page}`
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    })
    if (!response.ok) throw new Error(`GET ${url} returned ${response.status}: ${await response.text()}`)
    const body = await response.json()
    runs.push(...body.workflow_runs)
    if (body.workflow_runs.length < 100) return runs
  }
}

async function main() {
  const { GITHUB_REPOSITORY: repo, HEAD_SHA: headSha, GITHUB_EVENT_NAME: event, GITHUB_RUN_ID, GH_TOKEN: token } =
    process.env
  const runId = Number(GITHUB_RUN_ID)
  const intervalMs = Number(process.env.MERGE_GATE_INTERVAL_MS ?? 20_000)
  if (!repo || !headSha || !event || !runId || !token) {
    throw new Error("Needs GITHUB_REPOSITORY, HEAD_SHA, GITHUB_EVENT_NAME, GITHUB_RUN_ID and GH_TOKEN.")
  }
  let lastReport = ""
  let passedOnce = false
  for (;;) {
    const runs = await listRuns({ repo, headSha, event, token })
    const self = runs.find((run) => run.id === runId)
    if (!self) throw new Error(`Run ${runId} is not among the runs for ${headSha}.`)
    const verdict = mergeGateVerdict(runs, self.workflow_id)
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
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
