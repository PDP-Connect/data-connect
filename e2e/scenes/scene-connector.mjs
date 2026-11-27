#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scene connector: speaks the real connector protocol and replays the message
 * list of one scene file. The runtime filters the child environment, so the
 * seed writes a one-line wrapper that calls `replay(sceneFile)`. The runtime, not this file,
 * turns the messages into runs, spine events, gaps and setup status, so every
 * page sees answers the server itself produced. Test tool only; never shipped.
 */

import { readFileSync } from "node:fs"
import { createInterface } from "node:readline"

export async function replay(sceneFile) {
  const scene = JSON.parse(readFileSync(sceneFile, "utf8"))
  const lines = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value)
  const emit = message => process.stdout.write(`${JSON.stringify(message)}\n`)

  const start = await next()
  if (start.type !== "START") throw new Error(`Expected START, got ${start.type}`)
  const emittedAt = new Date().toISOString()
  for (const message of scene.messages) {
    emit(message.type === "RECORD" ? { emitted_at: emittedAt, ...message } : message)
    if (message.type === "INTERACTION") {
      const response = await next()
      if (response.request_id !== message.request_id) {
        throw new Error(`Unexpected interaction response for ${response.request_id}`)
      }
    }
  }
  process.exit(0)
}
