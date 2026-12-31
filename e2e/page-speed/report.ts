// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { LIMITS } from "./limits.ts"

type Times = { readonly median: number; readonly worst: number; readonly times: readonly number[] }
type Statement = { readonly ms: number; readonly sql: string; readonly plan: string }
export type Row = {
  readonly page: string
  readonly cold: Times
  readonly warm: Times
  readonly slowCold: readonly Statement[]
  readonly slowWarm: readonly Statement[]
}
const phases = ["cold", "warm"] as const
type Phase = typeof phases[number]

export function median(times: readonly number[]): number {
  if (!times.length || times.some(time => !Number.isFinite(time) || time < 0)) throw new Error("No valid timing samples")
  const sorted = [...times].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

export function compareMedian(ms: number, limit: number): string {
  if (!Number.isFinite(ms) || ms < 0 || !Number.isFinite(limit) || limit < 0) throw new Error("Invalid timing or limit")
  return ms <= limit ? "ok" : "over by " + Math.ceil(ms - limit) + " ms"
}

export function assess(row: Row) {
  const limits = Object.hasOwn(LIMITS, row.page) ? LIMITS[row.page] : undefined
  if (!limits) throw new Error("No proposed limit for " + row.page)
  return { ...row, limits, coldStatus: compareMedian(row.cold.median, limits.cold), warmStatus: compareMedian(row.warm.median, limits.warm) }
}

export function reportTable(rows: readonly Row[]) {
  const report = rows.map(assess)
  const table = ["| Page or answer | Cold median | Cold worst | Warm median | Warm worst | Result |", "|---|---|---|---|---|---|"]
  const over: { page: string; phase: Phase; status: string; slowest: Statement | null }[] = []
  for (const row of report) {
    table.push(`| ${row.page} | ${row.cold.median} | ${row.cold.worst} | ${row.warm.median} | ${row.warm.worst} | cold: ${row.coldStatus}; warm: ${row.warmStatus} |`)
    for (const phase of phases) {
      const status = phase === "cold" ? row.coldStatus : row.warmStatus
      if (status === "ok") continue
      const statements = phase === "cold" ? row.slowCold : row.slowWarm
      const slowest = [...statements].sort((a, b) => b.ms - a.ms)[0] ?? null
      over.push({ page: row.page, phase, status, slowest })
    }
  }
  return { report, table: table.join("\n"), over }
}

export const checkExitCode = (check: boolean, over: readonly unknown[]): number => check && over.length ? 1 : 0
