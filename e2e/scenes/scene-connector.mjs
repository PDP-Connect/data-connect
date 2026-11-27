#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scene connector: speaks the real connector protocol and replays one scripted
 * run. The scene server's path resolver hands the runtime a one-line wrapper
 * per connector that calls `replayQueue(dir)`; each run takes the oldest
 * script in that directory. The runtime, not this file, turns the messages
 * into runs, spine events, gaps and setup status, so every page sees answers
 * the server itself produced. Test tool only; never shipped.
 *
 * Besides real protocol messages a script may hold one pseudo step,
 * `{ "type": "_hold" }`: the connector writes `held` and stops until the file
 * `release` appears in the queue directory (a run that is still going).
 */

import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

function takeScript(dir) {
  const next = readdirSync(dir).filter(name => name.endsWith(".json")).sort()[0]
  if (!next) throw new Error(`No scripted run left in ${dir}`)
  const taken = join(dir, `${next}.taken`)
  renameSync(join(dir, next), taken)
  return JSON.parse(readFileSync(taken, "utf8"))
}

export async function replayQueue(dir) {
  const script = takeScript(dir)
  const lines = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value)
  const emit = message => process.stdout.write(`${JSON.stringify(message)}\n`)

  const start = await next()
  if (start.type !== "START") throw new Error(`Expected START, got ${start.type}`)
  const emittedAt = new Date().toISOString()
  let failed = false
  for (let message of script.messages) {
    if (message.type === "DONE") failed = message.status !== "succeeded"
    if (message.type === "_hold") {
      writeFileSync(join(dir, "held"), `${process.env.PDPP_RUN_ID ?? ""}\n`)
      while (!existsSync(join(dir, "release"))) await delay(200)
      continue
    }
    if (message.type === "DONE" && message.coverage === "_all_collected") {
      // Claim full coverage of every requested stream, in the form START asked for.
      const { coverage: _, ...rest } = message
      message =
        start.run_coverage_version === 1
          ? {
              ...rest,
              coverage: {
                collection_scope: start.collection_scope ?? "unscoped",
                streams: start.scope.streams.map(stream => ({ scoped: false, stores: [{ status: "collected", store: "records" }], stream: stream.name })),
                version: 1,
              },
            }
          : rest
    }
    emit(message.type === "RECORD" ? { emitted_at: emittedAt, ...message } : message)
    if (message.type === "INTERACTION") {
      const response = await next()
      if (response.request_id !== message.request_id) {
        throw new Error(`Unexpected interaction response for ${response.request_id}`)
      }
    }
  }
  // The runtime requires a failed or cancelled DONE to end with a non-zero exit.
  process.exit(failed ? 1 : 0)
}
