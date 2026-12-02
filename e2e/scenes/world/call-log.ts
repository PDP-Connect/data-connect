// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The per-world call log: every stand-in appends one line per call. It is how the
 * tool learns which page or job depends on which outside dependency.
 * File: `<world dir>/calls.jsonl`. Appends of one short line are atomic on Linux,
 * so the server and the tool can both write.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { DialName } from "./dials.ts"

export interface CallRecord {
  readonly at: string
  readonly dependency: DialName
  readonly operation: string
  /** The route or job that caused the call, when the stand-in can know it; else null. */
  readonly caller: string | null
  /** The dial value when the call was made. */
  readonly dial: string
  /** What the stand-in answered: "ok", or the error it threw (name: message). */
  readonly answer: string
  readonly detail?: Record<string, unknown>
}

export const callLogFile = (worldDir: string) => join(worldDir, "calls.jsonl")

export function logCall(worldDir: string, record: Omit<CallRecord, "at">): void {
  mkdirSync(worldDir, { recursive: true })
  appendFileSync(callLogFile(worldDir), `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`)
}

export function readCalls(worldDir: string): CallRecord[] {
  const file = callLogFile(worldDir)
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line) as CallRecord)
}

export function errorAnswer(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}
