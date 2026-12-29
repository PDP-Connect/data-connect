// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { expectedWorkflows, findOwnRun, mergeGateVerdict, sameEventRuns, workflowStarts } from "./merge-gate.mjs"
import { buildMergeGateTriggers, formatMergeGateTriggers } from "./write-merge-gate-triggers.mjs"

const SELF = 1

function run(workflow_id, name, status, conclusion, run_number = 1, run_attempt = 1) {
  return { id: workflow_id * 1000 + run_number * 10 + run_attempt, workflow_id, name, status, conclusion, run_number, run_attempt }
}

describe("mergeGateVerdict", () => {
  it("passes when every other workflow passed or was skipped", () => {
    const verdict = mergeGateVerdict(
      [
        run(SELF, "merge gate", "in_progress", null),
        run(2, "client-tests", "completed", "success"),
        run(3, "scene-checks", "completed", "skipped"),
        run(4, "SPDX headers", "completed", "neutral"),
      ],
      SELF,
    )
    expect(verdict).toEqual({ state: "pass", pending: [], failed: [] })
  })

  it("waits while another workflow is still running", () => {
    const verdict = mergeGateVerdict(
      [run(2, "client-tests", "completed", "success"), run(3, "reference-implementation", "queued", null)],
      SELF,
    )
    expect(verdict).toEqual({ state: "pending", pending: ["reference-implementation"], failed: [] })
  })

  it("fails as soon as one workflow fails, even while others still run", () => {
    const verdict = mergeGateVerdict(
      [
        run(2, "client-tests", "completed", "failure"),
        run(3, "reference-implementation", "in_progress", null),
        run(4, "mutation", "completed", "cancelled"),
      ],
      SELF,
    )
    expect(verdict).toEqual({
      state: "fail",
      pending: ["reference-implementation"],
      failed: ["client-tests: failure", "mutation: cancelled"],
    })
  })

  it("judges only the newest run of each workflow", () => {
    const verdict = mergeGateVerdict(
      [
        run(2, "client-tests", "completed", "cancelled", 7),
        run(2, "client-tests", "completed", "success", 8),
        run(3, "scene-checks", "completed", "failure", 5, 1),
        run(3, "scene-checks", "completed", "success", 5, 2),
      ],
      SELF,
    )
    expect(verdict).toEqual({ state: "pass", pending: [], failed: [] })
  })

  it("waits for an expected workflow that has no run yet", () => {
    const verdict = mergeGateVerdict([run(2, "client-tests", "completed", "success")], SELF, [
      "client-tests",
      "reference-implementation",
    ])
    expect(verdict).toEqual({ state: "pending", pending: ["reference-implementation (not started)"], failed: [] })
  })

  it("ignores its own earlier runs", () => {
    const verdict = mergeGateVerdict(
      [run(SELF, "merge gate", "completed", "failure", 1), run(SELF, "merge gate", "in_progress", null, 2)],
      SELF,
    )
    expect(verdict).toEqual({ state: "pass", pending: [], failed: [] })
  })
})

describe("findOwnRun", () => {
  const quiet = { wait: async () => {}, log: () => {} }

  it("lists again until the gate's own run appears", async () => {
    const lists = [[{ id: 5 }], [{ id: 5 }], [{ id: 5 }, { id: 9 }]]
    let calls = 0
    const listOnce = async () => lists[calls++]
    const { self, runs } = await findOwnRun(listOnce, 9, quiet)
    expect(calls).toBe(3)
    expect(self).toEqual({ id: 9 })
    expect(runs).toEqual([{ id: 5 }, { id: 9 }])
  })

  it("fails after the given number of lists without it", async () => {
    let calls = 0
    const listOnce = async () => {
      calls += 1
      return [{ id: 1 }]
    }
    await expect(findOwnRun(listOnce, 9, { ...quiet, attempts: 3 })).rejects.toThrow("after 3 lists")
    expect(calls).toBe(3)
  })
})

describe("which workflows start", () => {
  const pr = (files, action = "synchronize") => ({ event: "pull_request", baseRef: "integration", action, files })
  const always = { name: "always", pullRequest: {}, mergeGroup: {} }
  const server = { name: "server", pullRequest: { paths: ["personal-server/**"] }, mergeGroup: null }
  const notDocs = { name: "not-docs", pullRequest: { "paths-ignore": ["docs/**"] }, mergeGroup: null }
  const toMain = { name: "to-main", pullRequest: { branches: ["main"] }, mergeGroup: null }
  const labelled = { name: "labelled", pullRequest: { types: ["labeled"] }, mergeGroup: null }
  const pushOnly = { name: "push-only", pullRequest: null, mergeGroup: null }
  const all = [always, server, notDocs, toMain, labelled, pushOnly]

  it("applies paths, paths-ignore, branches and types as GitHub does", () => {
    expect(expectedWorkflows(all, pr(["personal-server/src/a.ts"]))).toEqual(["always", "not-docs", "server"])
    expect(expectedWorkflows(all, pr(["docs/a.md"]))).toEqual(["always"])
    expect(expectedWorkflows(all, pr(["docs/a.md", "src/b.ts"]))).toEqual(["always", "not-docs"])
    expect(workflowStarts(labelled, pr([], "labeled"))).toBe(true)
    expect(workflowStarts(toMain, { ...pr([]), baseRef: "main" })).toBe(true)
  })

  it("expects every merge_group workflow in a merge queue, whatever the files", () => {
    expect(expectedWorkflows(all, { event: "merge_group", baseRef: "integration" })).toEqual(["always"])
  })

  it("does not wait for path-filtered workflows past GitHub's 300-file limit", () => {
    const files = Array.from({ length: 301 }, (_, i) => `personal-server/${i}.ts`)
    expect(expectedWorkflows(all, pr(files))).toEqual(["always"])
  })

  it("has no personal-server-tests workflow and expects rust-unit-tests in a merge queue", () => {
    const workflows = JSON.parse(readFileSync(join(process.cwd(), "scripts", "merge-gate-triggers.json"), "utf8"))
    const names = workflows.map((workflow) => workflow.name)
    expect(names.some((name) => /personal-server/i.test(name))).toBe(false)
    expect(expectedWorkflows(workflows, { event: "merge_group", baseRef: "integration" })).toContain("rust-unit-tests")
  })
})

describe("merge-gate-triggers.json", () => {
  const workflows = buildMergeGateTriggers(process.cwd())

  it("matches the workflow files (regenerate: node scripts/write-merge-gate-triggers.mjs)", () => {
    const committed = readFileSync(join(process.cwd(), "scripts", "merge-gate-triggers.json"), "utf8")
    expect(committed).toBe(formatMergeGateTriggers(workflows))
  })

  // Node's matchesGlob and GitHub's filter patterns agree on "*", "**" as a whole
  // segment and literal paths. They differ on forms such as "**.js", "!", "?",
  // "+" and "[]", so a pattern using one must be handled before it is allowed.
  it("uses only path and branch patterns the gate matches the way GitHub does", () => {
    const patterns = workflows.flatMap((workflow) =>
      [workflow.pullRequest, workflow.mergeGroup]
        .filter(Boolean)
        .flatMap((filter) => ["paths", "paths-ignore", "branches", "branches-ignore"].flatMap((key) => filter[key] ?? []))
    )
    expect(patterns.length).toBeGreaterThan(0)
    expect(patterns.filter((pattern) => /\*\*[^/]|^!|[?+[\]]/.test(pattern))).toEqual([])
  })
})

describe("sameEventRuns", () => {
  const source = { head_branch: "feature", head_repository: { full_name: "PDP-Connect/data-connect" } }
  const self = { id: 1, workflow_id: SELF, created_at: "2026-12-08T12:00:00Z", ...source }

  it("ignores a failed run from an earlier event for the same commit", () => {
    const old = { ...run(2, "client-tests", "completed", "failure"), ...source, created_at: "2026-12-08T10:00:00Z" }
    const runs = [self, old]
    expect(mergeGateVerdict(runs, SELF).state).toBe("fail")
    expect(mergeGateVerdict(sameEventRuns(runs, self), SELF, ["client-tests"])).toEqual({
      state: "pending",
      pending: ["client-tests (not started)"],
      failed: [],
    })
  })

  it("ignores another pull request's runs for the same commit", () => {
    const mine = { ...run(2, "client-tests", "completed", "success"), ...source, created_at: self.created_at, pull_requests: [{ number: 7 }] }
    const theirs = { ...run(3, "lint", "completed", "failure"), ...source, created_at: self.created_at, pull_requests: [{ number: 8 }] }
    expect(sameEventRuns([self, mine, theirs], self, "7")).toEqual([self, mine])
  })

  // Fork runs list no pull requests; the source repository and branch still tell
  // two fork pull requests at the same commit apart.
  it("ignores runs from another fork or branch at the same commit", () => {
    const forkSelf = { ...self, head_branch: "fix", head_repository: { full_name: "alice/data-connect" } }
    const sameFork = { ...run(2, "client-tests", "completed", "success"), created_at: self.created_at, head_branch: "fix", head_repository: { full_name: "alice/data-connect" }, pull_requests: [] }
    const otherFork = { ...sameFork, ...run(3, "lint", "completed", "failure"), head_repository: { full_name: "bob/data-connect" } }
    const otherBranch = { ...sameFork, ...run(4, "scene", "completed", "failure"), head_branch: "other" }
    expect(sameEventRuns([forkSelf, sameFork, otherFork, otherBranch], forkSelf, "9")).toEqual([forkSelf, sameFork])
  })

  it("ignores a run created more than a minute before the gate", () => {
    const earlier = { ...run(2, "client-tests", "completed", "success"), ...source, created_at: "2026-12-08T11:58:59Z" }
    expect(sameEventRuns([self, earlier], self)).toEqual([self])
  })

  it("keeps runs this event created, including re-runs", () => {
    const sibling = { ...run(2, "client-tests", "completed", "failure", 1, 2), ...source, created_at: "2026-12-08T12:00:01Z" }
    expect(sameEventRuns([self, sibling], self)).toEqual([self, sibling])
  })
})

describe("advisory workflow paths", () => {
  it("does not wait for advice, but still requires the exact required workflow", () => {
    const advice = new Set([".github/workflows/advice.yml"])
    const workflows = [
      { name: "shared display name", path: ".github/workflows/required.yml", pullRequest: {}, mergeGroup: {} },
      { name: "shared display name", path: ".github/workflows/advice.yml", pullRequest: {}, mergeGroup: {} },
    ]
    expect(expectedWorkflows(workflows, {event:"merge_group",baseRef:"main"}, advice)).toEqual(["shared display name"])
    const expected = [workflows[0]]
    const redAdvice = { ...run(2, "shared display name", "completed", "failure"), path: workflows[1].path }
    const queuedAdvice = { ...run(2, "shared display name", "queued", null), path: workflows[1].path }
    const green = { ...run(3, "shared display name", "completed", "success"), path: workflows[0].path }
    const red = { ...green, conclusion: "failure" }
    expect(mergeGateVerdict([green, redAdvice], SELF, expected, advice).state).toBe("pass")
    expect(mergeGateVerdict([green, queuedAdvice], SELF, expected, advice).state).toBe("pass")
    expect(mergeGateVerdict([red, redAdvice], SELF, expected, advice).state).toBe("fail")
    expect(mergeGateVerdict([redAdvice], SELF, expected, advice).state).toBe("pending")
    expect(mergeGateVerdict([green,{...redAdvice,path:undefined}],SELF,expected,advice).state).toBe("fail")
  })

  it("requires a readable well-formed advisory list", async () => {
    const { readAdvisoryPaths } = await import("./merge-gate.mjs")
    const paths = readAdvisoryPaths(join(process.cwd(),".github","required-checks.json"))
    expect(paths.has(".github/workflows/browser-tests.yml")).toBe(true)
    expect(paths.has(".github/workflows/client-tests.yml")).toBe(false)
    expect(()=>readAdvisoryPaths(join(process.cwd(),".github","does-not-exist.json"))).toThrow()
  })
})
