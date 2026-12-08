// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
  ["root lockfile", ["package-lock.json"], "full"],
  ["workflow edit", [".github/workflows/reference-implementation.yml"], "full"],
  ["CI sampler edit", ["scripts/ci-test-resource-sampler.mjs"], "full"],
  ["CI sampler test edit", ["scripts/ci-test-resource-sampler.test.mjs"], "full"],
  ["server edit", ["reference-implementation/server/index.ts"], "reference"],
  ["unrelated docs", ["docs/unrelated.md"], "other"],
  ["empty diff", [], "full"],
] as const

const memoryPath = ".github/workflows/reference-implementation.yml"
const postgresPath = ".github/workflows/reference-implementation-postgres.yml"

type Job = {
  if?: string
  needs?: string | string[]
  steps?: Array<{ id?: string; run?: string }>
}

function jobsFor(workflowPath: string) {
  return (load(readFileSync(join(root, workflowPath), "utf8")) as { jobs: Record<string, Job> }).jobs
}

function decide(workflowPath: string, job: string, id: string, paths: readonly string[], env = {}) {
  const step = jobsFor(workflowPath)[job].steps?.find((step) => step.id === id)?.run ?? ""
  const dir = mkdtempSync(join(tmpdir(), "reference-classify-"))
  try {
    writeFileSync(join(dir, "changed"), paths.map((path) => `${path}\0`).join(""))
    writeFileSync(join(dir, "git"), '#!/bin/sh\n[ "$DIFF_FAIL" != true ] || exit 1\ncat "$DIFF_FIXTURE"\n')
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
  it.each(cases)("%s", (_title, paths, scope) => {
    expect(decide(memoryPath, "classify", "changes", paths)).toEqual({
      scope, reference_impacting: String(scope === "full" || scope === "reference"),
    })
    expect(decide(postgresPath, "gate", "decide", paths)).toEqual({
      scope, run: String(scope !== "console-only"),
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
    })
    expect(decide(postgresPath, "gate", "decide", [consoleStyle], env)).toEqual({
      scope: "full", run: "true",
    })
  })

  it.each([
    {
      name: "console-only PR",
      paths: [consoleStyle],
      memorySkips: ["typecheck-reference", "test-reference-shard", "affected-feedback", "check-vendor-freshness", "gate"],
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
