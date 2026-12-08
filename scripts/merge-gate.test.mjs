// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest"
import { findOwnRun, mergeGateVerdict } from "./merge-gate.mjs"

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
