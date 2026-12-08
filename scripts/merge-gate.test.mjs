// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { load } from "js-yaml"
import { describe, expect, it } from "vitest"
import { expectedWorkflows, findOwnRun, mergeGateVerdict } from "./merge-gate.mjs"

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

describe("expected workflows", () => {
  const dir = join(process.cwd(), ".github", "workflows")
  const workflows = readdirSync(dir)
    .filter((file) => file.endsWith(".yml"))
    .map((file) => load(readFileSync(join(dir, file), "utf8")))
  const gate = workflows.find((workflow) => workflow.name === "merge gate")
  const env = gate.jobs["merge-gate"].steps.find((step) => step.env?.MERGE_GATE_EXPECT).env
  const others = workflows.filter((workflow) => workflow !== gate)
  const sorted = (names) => [...names].sort()

  // A merge_group trigger takes no paths filter, so each of these runs on every
  // merge-queue build. A missing name could let the gate pass before it starts.
  it("waits in a merge queue for every workflow with a merge_group trigger", () => {
    const names = others.filter((workflow) => "merge_group" in workflow.on).map((workflow) => workflow.name)
    expect(names.length).toBeGreaterThan(0)
    expect(sorted(expectedWorkflows("merge_group", env))).toEqual(sorted(names))
  })

  it("waits on a pull request for every merge-queue workflow that runs on all of them", () => {
    const names = others
      .filter((workflow) => {
        const trigger = workflow.on.pull_request
        return trigger !== undefined && !trigger?.paths && !trigger?.["paths-ignore"] && "merge_group" in workflow.on
      })
      .map((workflow) => workflow.name)
    expect(names.length).toBeGreaterThan(0)
    expect(sorted(expectedWorkflows("pull_request", env))).toEqual(sorted(names))
  })
})
