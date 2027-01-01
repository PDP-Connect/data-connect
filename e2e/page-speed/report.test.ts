// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import test from "node:test"
import { compareMedian, median, reportTable, checkExitCode, type Row } from "./report.ts"

const times = (ms: number) => ({ median: ms, times: [ms], worst: ms })
const row = (page: string, cold: number, warm: number): Row => ({
  page, cold: times(cold), warm: times(warm),
  slowCold: [{ ms: 42, sql: "SELECT 1", plan: "" }, { ms: 87, sql: "SELECT 2", plan: "" }],
  slowWarm: [],
})

test("median is not the worst sample, also for an even number of rounds", () => {
  assert.equal(median([8, 1, 2]), 2)
  assert.equal(median([8, 1, 2, 4]), 3)
  assert.throws(() => median([]))
  assert.throws(() => median([Number.NaN]))
})
test("proposed limits include equality, and reject missing or nonfinite timings", () => {
  assert.equal(compareMedian(1000, 1000), "ok")
  assert.equal(compareMedian(1000.1, 1000), "over by 1 ms")
  assert.throws(() => compareMedian(Number.NaN, 1000))
  assert.throws(() => reportTable([row("unknown", 1, 1)]), /No proposed limit/)
})
test("both phases and both endpoints show their specific result and slowest statement", () => {
  const result = reportTable([row("Home", 3000, 1000), row("/v1/streams", 3009, 1001), row("/v1/schema", 2999, 1002)])
  assert.match(result.table, /Home .*cold: ok; warm: ok/)
  assert.match(result.table, /\/v1\/streams .*cold: over by 9 ms; warm: over by 1 ms/)
  assert.deepEqual(result.over.map(item => [item.page, item.phase, item.status, item.slowest?.sql ?? null]), [
    ["/v1/streams", "cold", "over by 9 ms", "SELECT 2"],
    ["/v1/streams", "warm", "over by 1 ms", null],
    ["/v1/schema", "warm", "over by 2 ms", null],
  ])
  assert.equal(checkExitCode(false, result.over), 0)
  assert.equal(checkExitCode(true, result.over), 1)
  assert.equal(checkExitCode(true, []), 0)
})

test("the trace counts executions once and separates overlapping SQL from gaps", async () => {
  const { statementTrace } = await import("./trace.ts")
  const from = Date.parse("2026-01-01T00:00:00Z")
  const trace = statementTrace([
    "2026-01-01 00:00:00.003 UTC [3] LOG:  duration: 1.000 ms  bind <unnamed>: SELECT 1",
    "2026-01-01 00:00:00.010 UTC [3] LOG:  duration: 7.000 ms  execute <unnamed>: SELECT 1",
    "2026-01-01 00:00:00.011 UTC [4] LOG:  duration: 6.000 ms  statement: SELECT 1",
    "2026-01-01 00:00:00.017 UTC [3] LOG:  duration: 2.000 ms  statement: SELECT 2",
  ].join("\n"), from, from + 20)
  assert.deepEqual([trace.statements, trace.sqlMs, trace.busyMs, trace.gapsMs, trace.beforeMs, trace.afterMs], [3, 16, 11, 4, 2, 3])
  assert.deepEqual(trace.groups[0], { sql: "SELECT 1", calls: 2, ms: 13 })
})
