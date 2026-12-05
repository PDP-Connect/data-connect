#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Used by fresh-start.sh: remove remote access homes (`remote-<8 hex>` folders and their half-finished
// copies) while holding the same exclusive lock a start holds when it moves them, so a reset never
// wipes under a live move. A holder that stops frees the lock at once. The lock file is never removed.
//
// Usage: fresh-start-remote.mjs <home>...      Wait: FRESH_START_LOCK_WAIT_MS (default 30000).
// Exit 0 when every home is removed; 2 when another DataConnect process holds a lock (nothing wiped).
import { removeRemoteHome } from "../reference-implementation/server/reachability/socket-home.ts"

const waitMs = Number(process.env.FRESH_START_LOCK_WAIT_MS ?? 30_000)
for (const home of process.argv.slice(2)) {
  try {
    for (const path of await removeRemoteHome(home, waitMs)) console.log(`  removed ${path}`)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Another DataConnect process")) {
      console.error(`${error.message}. Close DataConnect or wait for it, then run this again.`)
      process.exit(2)
    }
    throw error
  }
}
