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

/**
 * A run nobody scripted (a person pressed Sync now in a running world, or the scheduler ran on):
 * the provider answers as it did the last time it answered plainly. Replays the newest taken
 * script that has no prompt, no hold and ended in success; with none, the run fails as before.
 * Only in worlds a person uses (the hands host writes `replay-plain` after seeding): photographed
 * scenes keep failing an unscripted run, as their states were made with. A connector with no run
 * yet takes its default run from `defaults/<key>.json`.
 */
function lastPlainScript(dir) {
  for (const name of readdirSync(dir).filter(item => item.endsWith(".json.taken")).sort().reverse()) {
    const script = JSON.parse(readFileSync(join(dir, name), "utf8"))
    const messages = script.messages ?? []
    const plain = !messages.some(message => message.type === "INTERACTION" || message.type === "_hold")
    const done = messages.findLast?.(message => message.type === "DONE")
    if (plain && done?.status === "succeeded") return script
  }
  return null
}

function takeScript(dir) {
  const next = readdirSync(dir).filter(name => name.endsWith(".json")).sort()[0]
  if (!next) {
    const person = existsSync(join(dir, "..", "replay-plain"))
    const again = person ? lastPlainScript(dir) : null
    if (again) return again
    // A connector this world never ran (a person adds a new account): one plain run of its own
    // streams, written for every shipped connector by the hands host.
    const fallback = join(dir, "..", "defaults", `${dir.split("/").pop()}.json`)
    if (person && existsSync(fallback)) return JSON.parse(readFileSync(fallback, "utf8"))
    throw new Error(`No scripted run left in ${dir}`)
  }
  const taken = join(dir, `${next}.taken`)
  renameSync(join(dir, next), taken)
  return JSON.parse(readFileSync(taken, "utf8"))
}

/**
 * Hand the server the address of the scene's fake remote browser for this interaction, as a real
 * connector hands over its browser's address. Best effort: with no fake browser file, nothing
 * is registered and the sign-in helper shows what it shows for a run with no browser.
 */
async function registerFakeBrowser(dir, message, mode) {
  const file = join(dir, "..", "cdp-ws")
  const base = process.env.PDPP_REFERENCE_BASE_URL
  const token = process.env.PDPP_STREAMING_REGISTRATION_TOKEN
  const run = process.env.PDPP_RUN_ID
  if (!existsSync(file) || !base || !token || !run) return
  const url = `${base}/admin/runs/${encodeURIComponent(run)}/interactions/${encodeURIComponent(message.request_id)}/streaming-target`
  try {
    const response = await fetch(url, {
      body: JSON.stringify({ backend: "cdp", ws_url: readFileSync(file, "utf8").trim() + (mode ? `-${mode}` : "") }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      method: "PUT",
    })
    writeFileSync(join(dir, "registration.log"), `${response.status} ${await response.text()}\n`)
  } catch (error) {
    writeFileSync(join(dir, "registration.log"), `error ${String(error)}\n`)
  }
}

export async function replayQueue(dir) {
  const script = takeScript(dir)
  const lines = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value)
  const emit = message => process.stdout.write(`${JSON.stringify(message)}\n`)

  const start = await next()
  if (start.type !== "START") throw new Error(`Expected START, got ${start.type}`)
  // Each record of a run is one millisecond later than the one before, ending now, so a list sorted by
  // time has a true order instead of a tie.
  const recordCount = script.messages.filter(message => message.type === "RECORD").length
  const firstAt = Date.now() - (recordCount - 1)
  let recordIndex = 0
  let fakeBrowserMode = ""
  let failed = false
  for (let message of script.messages) {
    if (message.type === "DONE") failed = message.status !== "succeeded"
    if (message.type === "_fakeBrowser") {
      fakeBrowserMode = message.mode
      continue
    }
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
    emit(message.type === "RECORD" ? { emitted_at: new Date(firstAt + recordIndex++).toISOString(), ...message } : message)
    if (message.type === "INTERACTION") {
      await registerFakeBrowser(dir, message, fakeBrowserMode)
      const response = await next()
      if (response.request_id !== message.request_id) {
        throw new Error(`Unexpected interaction response for ${response.request_id}`)
      }
      // `accepts`: the one answer this made-up provider takes, by request id. Any other answer ends the run as a
      // provider's refusal does, so a code that was lost or changed on the way cannot look like a finished sync.
      const accepted = script.accepts?.[message.request_id]
      if (accepted !== undefined && !Object.values(response.data ?? {}).includes(accepted)) {
        emit({ error: { code: "login_failed", message: "The provider did not accept this code", retryable: false }, records_emitted: 0, status: "failed", type: "DONE" })
        failed = true
        break
      }
    }
  }
  // The runtime requires a failed or cancelled DONE to end with a non-zero exit. Exit only after the pipe has
  // taken every message: exiting at once cuts a long run off at the pipe's 64 KB, before its DONE.
  await new Promise(done => process.stdout.write("", done))
  process.exit(failed ? 1 : 0)
}
