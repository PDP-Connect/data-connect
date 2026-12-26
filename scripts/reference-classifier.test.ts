// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runInNewContext } from "node:vm"
import { load } from "js-yaml"
import { describe, expect, it } from "vitest"

const root = resolve(import.meta.dirname, "..")
const consoleStyle = "apps/console/src/app/(console)/components/shell-account.module.css"

const cases = [
  ["console stylesheet", [consoleStyle], "console-only"],
  ["two console stylesheets", [consoleStyle, "apps/console/src/app/invite/invite.module.css"], "console-only"],
  ["shared console tokens", ["apps/console/src/styles/ink-carbon.css"], "full"],
  ["shared grammar tokens", ["apps/console/src/styles/grammar-tokens.css"], "full"],
  ["vendor approval tokens", ["reference-implementation/vendor/brand/styles/tokens/approval-type.css"], "reference"],
  ["generated server tokens", ["reference-implementation/server/hosted-ui-tokens.generated.css"], "reference"],
  ["generated desktop tokens", ["public/desktop-ui-tokens.generated.css"], "full"],
  ["consent stylesheet read by server tests", ["apps/console/src/components/consent-screen/consent-screen.module.css"], "full"],
  ["console source read by People tests", ["apps/console/src/app/(console)/settings/owner-sessions-actions.ts"], "full"],
  ["console build config", ["apps/console/next.config.mjs"], "full"],
  ["console stylesheet plus docs", [consoleStyle, "docs/unrelated.md"], "full"],
  ["console stylesheet plus shared package", [consoleStyle, "packages/display/src/index.ts"], "full"],
  ["console lockfile", ["apps/console/pnpm-lock.yaml"], "full"],
  ["root lockfile", ["pnpm-lock.yaml"], "full"],
  ["reference workflow edit", [".github/workflows/reference-implementation.yml"], "full", true],
  ["CI sampler edit", ["scripts/ci-test-resource-sampler.mjs"], "full"],
  ["CI sampler test edit", ["scripts/ci-test-resource-sampler.test.mjs"], "full"],
  ["server edit", ["reference-implementation/server/index.ts"], "reference"],
  ["unrelated docs", ["docs/unrelated.md"], "other"],
  ["empty diff", [], "full", true],
] as const

const memoryPath = ".github/workflows/reference-implementation.yml"
const postgresPath = ".github/workflows/reference-implementation-postgres.yml"

type Job = {
  if?: string
  needs?: string | string[]
  steps?: Array<{ id?: string; name?: string; run?: string; env?: Record<string, string> }>
}

type Workflow = {
  on: Record<string, unknown>
  concurrency?: { group: string; "cancel-in-progress": boolean | string }
  jobs: Record<string, Job>
}

function readWorkflow(workflowPath: string) {
  return load(readFileSync(join(root, workflowPath), "utf8")) as Workflow
}

function jobsFor(workflowPath: string) {
  return readWorkflow(workflowPath).jobs
}

function decide(workflowPath: string, job: string, id: string, paths: readonly string[], env = {}) {
  const step = jobsFor(workflowPath)[job].steps?.find((step) => step.id === id)?.run ?? ""
  const dir = mkdtempSync(join(tmpdir(), "reference-classify-"))
  try {
    writeFileSync(join(dir, "changed"), paths.map((path) => `${path}\0`).join(""))
    writeFileSync(join(dir, "git"), `#!/bin/sh
if [ "$1" = ls-remote ]; then
  [ -n "$REMOTE_HEAD" ] || exit 1
  printf '%s\t%s\n' "$REMOTE_HEAD" "$3"
else
  [ "$DIFF_FAIL" != true ] || exit 1
  cat "$DIFF_FIXTURE"
fi
`)
    chmodSync(join(dir, "git"), 0o755)
    const output = join(dir, "output")
    writeFileSync(output, "")
    execFileSync("bash", ["-c", step], {
      cwd: root,
      env: {
        EVENT_NAME: "pull_request", EVENT: "pull_request", BASE_REF: "integration", HEAD_REF: "feature",
        BASE_SHA: "base", HEAD_SHA: "head",
        GITHUB_OUTPUT: output, RUNNER_TEMP: dir, DIFF_FIXTURE: join(dir, "changed"),
        PATH: `${dir}:${process.env.PATH ?? ""}`, ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => line.split("=")))
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}

function selectedJobs(workflowPath: string, decisionJob: string, outputs: Record<string, string>) {
  const results: Record<string, { result: string; outputs: Record<string, string> }> = {}
  for (const [id, job] of Object.entries(jobsFor(workflowPath))) {
    const needs = Object.fromEntries([job.needs ?? []].flat().map((name) => {
      if (!results[name]) throw new Error(`Process ${name} before ${id}`)
      return [name, results[name]]
    }))
    // These job conditions use comparisons, Boolean operators and always().
    // Run those expressions with the same successful/skipped needs as Actions.
    const condition = (job.if ?? "true").replace(/needs\.([\w-]+)\./g, 'needs["$1"].')
    const needsSucceeded = Object.values(needs).every(({ result }) => result === "success")
    const selected = (needsSucceeded || condition.includes("always()")) && runInNewContext(condition, {
      needs, github: { event_name: "pull_request" }, always: () => true,
    }, { timeout: 100 }) === true
    results[id] = {
      result: selected ? "success" : "skipped",
      outputs: id === decisionJob ? outputs : {},
    }
  }
  return Object.entries(results).filter(([, { result }]) => result === "skipped").map(([id]) => id)
}

describe("reference workflow classifier", () => {
  it.each(cases)("%s", (_title, paths, scope, ratchets = false) => {
    expect(decide(memoryPath, "classify", "changes", paths)).toEqual({
      scope, reference_impacting: String(scope === "full" || scope === "reference"),
      test_file_ratchets: String(ratchets),
    })
    expect(decide(postgresPath, "gate", "decide", paths)).toEqual({
      scope, run: String(scope !== "console-only"),
      // The files that only repeat the memory lane are left out only where that lane runs too.
      postgres_files_only: scope === "full" || scope === "reference" ? "1" : "0",
    })
  })

  it.each([
    { FULL_CI: "true" },
    { BASE_REF: "main", HEAD_REF: "integration" },
    { EVENT: "push", EVENT_NAME: "push" },
    { EVENT: "merge_group", EVENT_NAME: "merge_group" },
    { DIFF_FAIL: "true" },
  ])("runs both full suites on a Console stylesheet with %j", (env) => {
    expect(decide(memoryPath, "classify", "changes", [consoleStyle], env)).toEqual({
      scope: "full", reference_impacting: "true",
      test_file_ratchets: String(env.DIFF_FAIL === "true"),
    })
    expect(decide(postgresPath, "gate", "decide", [consoleStyle], env)).toEqual({
      scope: "full", run: "true", postgres_files_only: env.BASE_REF === "main" ? "0" : "1",
    })
  })

  it.each(["schedule", "workflow_dispatch"])("runs every PostgreSQL file on %s, where the memory lane does not run beside it", (event) => {
    expect(decide(postgresPath, "gate", "decide", [consoleStyle], { EVENT: event, EVENT_NAME: event })).toEqual({
      scope: "full", run: "true", postgres_files_only: "0",
    })
  })

  it.each([
    {
      name: "console-only PR",
      paths: [consoleStyle],
      memorySkips: ["test-file-ratchets", "typecheck-reference", "test-reference-shard", "affected-feedback", "check-vendor-freshness", "gate"],
      postgresSkips: ["test-postgres-shard", "affected-feedback", "verify-console-distdir"],
    },
    {
      name: "workflow-changing PR",
      paths: [consoleStyle, memoryPath],
      memorySkips: ["affected-feedback"],
      postgresSkips: ["affected-feedback"],
    },
  ])("$name skips exactly the selected reference jobs", ({ name, paths, memorySkips, postgresSkips }) => {
    const memory = decide(memoryPath, "classify", "changes", paths)
    const postgres = decide(postgresPath, "gate", "decide", paths)
    const skippedMemory = selectedJobs(memoryPath, "classify", { has_content: "true", affected_files: "", ...memory })
    const skippedPostgres = selectedJobs(postgresPath, "gate", { affected_files: "", ...postgres })
    expect(skippedMemory).toEqual(memorySkips)
    expect(skippedPostgres).toEqual(postgresSkips)
    console.log(`${name} skipped jobs — memory: ${skippedMemory.join(", ")} | PostgreSQL: ${skippedPostgres.join(", ")}`)
  })
})


it("stops stale first attempts before either reference lane schedules shards", () => {
  const stale = { GITHUB_RUN_ATTEMPT: "1", PR_NUMBER: "41", PR_HEAD: "a".repeat(40), REMOTE_HEAD: "b".repeat(40) }
  expect(() => decide(memoryPath, "classify", "changes", [memoryPath], stale)).toThrow()
  expect(() => decide(postgresPath, "gate", "decide", [memoryPath], stale)).toThrow()
  for (const env of [
    { ...stale, REMOTE_HEAD: stale.PR_HEAD },
    { ...stale, REMOTE_HEAD: "" },
    { ...stale, GITHUB_RUN_ATTEMPT: "2" },
    { ...stale, BASE_REF: "main" },
  ]) {
    expect(decide(memoryPath, "classify", "changes", [memoryPath], env).scope).toBe("full")
    expect(decide(postgresPath, "gate", "decide", [memoryPath], env).run).toBe("true")
  }
})

it.each([
  "reference-implementation/test/withheld-field-fact.test.ts",
  "reference-implementation/test/fixtures/example.fixture.ts",
])("runs every reference test-file ratchet for an affected-only change to %s", (path) => {
  const jobs = jobsFor(memoryPath)
  const scope = decide(memoryPath, "classify", "changes", [path])
  expect(scope).toEqual({ scope: "reference", reference_impacting: "true", test_file_ratchets: "true" })
  const skipped = selectedJobs(memoryPath, "classify", {
    has_content: "true", affected_files: JSON.stringify({ files: [path.slice("reference-implementation/".length)], consoleFiles: [] }), ...scope,
  })
  expect(skipped).toContain("test-reference-shard")
  expect(skipped).not.toContain("affected-feedback")
  expect(skipped).not.toContain("test-file-ratchets")
  const files = jobs["test-file-ratchets"].steps
    ?.find((step) => step.name === "Run ratchets that inspect reference tests")?.env?.RATCHET_FILES.trim().split("\n")
  expect(files).toEqual([
    "test/close-test-server-ratchet.test.ts",
    "test/real-wait-ratchet.test.ts",
    "test/health-verdict-fixture-no-shape-cast.test.ts",
    "test/people-known-red-ratchet.test.ts",
    "test/people-read-seam-ratchet.test.ts",
    "test/postgres-template-eligibility-inventory.test.ts",
    "test/dedicated-postgres-test-url.test.ts",
  ])
})

const pullRequestWorkflows = readdirSync(join(root, ".github/workflows"))
  .filter((file) => file.endsWith(".yml"))
  .map((file) => [file, readWorkflow(`.github/workflows/${file}`)] as const)
  .filter(([, workflow]) => "pull_request" in workflow.on)

it.each(pullRequestWorkflows)("%s isolates old heads, reruns, retargets and non-PR runs", (_file, workflow) => {
  const concurrency = workflow.concurrency
  if (!concurrency) throw new Error("Missing pull request concurrency")
  const event = {
    event_name: "pull_request", ref: "refs/pull/41/merge", base_ref: "integration",
    sha: "checkout-b", run_attempt: 1, run_id: 101,
  }
  function evaluate(template: string, github = event) {
    return template.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) => String(runInNewContext(expression, {
      github, inputs: { publish_tag: "" },
      format: (pattern: string, ...values: unknown[]) => pattern.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)])),
    }, { timeout: 100 })))
  }
  const current = evaluate(concurrency.group)
  for (const separate of [
    { ...event, sha: "checkout-a", run_id: 98 },
    { ...event, sha: "checkout-a", run_id: 98, run_attempt: 2 },
    { ...event, run_attempt: 2 },
    { ...event, base_ref: "main", run_id: 102 },
    { ...event, base_ref: "stack", run_id: 103 },
    { ...event, event_name: "workflow_dispatch", run_id: 104 },
    { ...event, event_name: "merge_group", run_id: 105 },
    { ...event, event_name: "push", run_id: 106 },
  ]) {
    expect(evaluate(concurrency.group, separate)).not.toBe(current)
  }
  for (const isolated of [
    { ...event, run_attempt: 2 },
    { ...event, base_ref: "main", run_id: 102 },
    { ...event, event_name: "workflow_dispatch", run_id: 104 },
    { ...event, event_name: "merge_group", run_id: 105 },
    { ...event, event_name: "push", run_id: 106 },
  ]) {
    expect(evaluate(String(concurrency["cancel-in-progress"]), isolated)).toBe("false")
  }
})

it("runs the full memory suite on a main-targeted docs-only change", () => {
  expect(decide(memoryPath, "classify", "changes", ["docs/unrelated.md"], { BASE_REF: "main" })).toEqual({
    scope: "full", reference_impacting: "true", test_file_ratchets: "false",
  })
})

it.each([
  ["main", "current", "success", 0],
  ["main", "previous", "success", 1],
  ["integration", "current", "success", 1],
  ["main", "current", "skipped", 1],
] as const)("main proof with %s checkout %s and coverage %s returns %s", (base, checkout, conclusion, expected) => {
  const step = jobsFor(".github/workflows/reference-main-full-run.yml")["full-run"].steps?.[0].run
  if (!step) throw new Error("Missing main reference guard")
  const dir = mkdtempSync(join(tmpdir(), "reference-main-proof-"))
  try {
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs: [
      { name: "reference-implementation gate", conclusion: "success" },
      { name: "test reference implementation", conclusion: "success", steps: [
        { name: `Verify complete file and skip coverage for ${base} at ${checkout}`, conclusion },
      ] },
    ] }))
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
if [[ "$2" == --paginate ]]; then
  printf '%s\n' '2026-12-08T23:00:00Z 111 completed'
else
  jq "\${@: -1}" "$RUNNER_TEMP/jobs.json"
fi
`)
    chmodSync(join(dir, "gh"), 0o755)
    const result = spawnSync("bash", ["-c", `SECONDS=301\n${step}`], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GH_REPO: "example/repo", HEAD_SHA: "head", MERGE_SHA: "current",
        RUNNER_TEMP: dir, PATH: `${dir}:${process.env.PATH ?? ""}` },
    })
    expect(result.status, result.stderr).toBe(expected)
    expect(result.stdout).toContain(expected === 0 ? "verified all shards" : "No successful full reference run")
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})
