// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** PostgreSQL's default UTC log prefix and log_min_duration_statement=0. Bind and
 * parse are work too, but only an execute (or simple statement) counts as a read. */
export function statementTrace(log: string, from: number, to: number) {
  const intervals: { start: number; end: number }[] = []
  const groups = new Map<string, { calls: number; ms: number }>()
  let sqlMs = 0
  let statements = 0
  for (const entry of log.split(/\n(?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/)) {
    const match = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ UTC) \[\d+\] LOG:\s+duration: ([\d.]+) ms\s+(statement|execute|bind|parse)[^:]*: ([\s\S]*)/.exec(entry)
    if (!match) continue
    const end = Date.parse(match[1]!)
    if (end < from || end > to) continue
    const ms = Number(match[2])
    intervals.push({ start: Math.max(from, end - ms), end })
    sqlMs += ms
    const execution = match[3] === "statement" || match[3] === "execute"
    if (execution) statements++
    // Keep the query shape, never the bind values.
    const key = execution ? match[4]!.replace(/\s+/g, " ").trim() : match[3]!
    const group = groups.get(key) ?? { calls: 0, ms: 0 }
    group.ms += ms
    group.calls++
    groups.set(key, group)
  }
  if (!statements) throw new Error("No PostgreSQL statements found. Check duration logging and the UTC log prefix.")
  let gapsMs = 0
  intervals.sort((a, b) => a.start - b.start)
  const first = intervals[0]!.start
  let last = first
  for (const { start, end } of intervals) {
    gapsMs += Math.max(0, start - last)
    last = Math.max(last, end)
  }
  return {
    statements, sqlMs, busyMs: last - first - gapsMs, gapsMs, beforeMs: first - from, afterMs: to - last,
    groups: [...groups].map(([sql, totals]) => ({ sql, ...totals })).sort((a, b) => b.ms - a.ms),
  }
}
