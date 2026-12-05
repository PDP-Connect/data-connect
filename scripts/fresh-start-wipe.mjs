#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Used by fresh-start.sh. The shell decides nothing about remote access files: this does the wipe.
//
//   fresh-start-wipe.mjs list <data folder>
//       Print what a reset would remove of remote access files ("remove<TAB>path"), and what it
//       leaves and why ("note<TAB>text"). Reads only.
//   fresh-start-wipe.mjs wipe <data folder> [path...]
//       Take the move lock of every home this install may use, before looking at or removing anything,
//       then, holding them, remove the remote access folders and each path given. A start that is
//       moving the files holds the same lock, so a reset never wipes under a live move; a holder that
//       stops frees it at once. The lock files are never removed. A home set by hand is never removed:
//       only the app's own entries inside it.
//
// Wait: FRESH_START_LOCK_WAIT_MS (default 30000) per lock.
// Exit codes: 0 done; 2 another DataConnect process holds a lock (nothing removed); 3 failed before
// anything was removed; 1 failed after removing some (what was removed is printed).
import { remoteAccessPlan, wipeUnderMoveLocks } from "../reference-implementation/server/reachability/socket-home.ts"

const [mode, dataDir, ...paths] = process.argv.slice(2)
if ((mode !== "list" && mode !== "wipe") || !dataDir) {
  console.error("Usage: fresh-start-wipe.mjs list <data folder> | wipe <data folder> [path...]")
  process.exit(64)
}
if (mode === "list") {
  const plan = await remoteAccessPlan(dataDir)
  for (const path of plan.remove) console.log(`remove\t${path}`)
  for (const note of plan.notes) console.log(`note\t${note}`)
} else {
  try {
    const waitMs = Number(process.env.FRESH_START_LOCK_WAIT_MS ?? 30_000)
    for (const path of await wipeUnderMoveLocks(dataDir, paths, { waitMs })) console.log(`  removed ${path}`)
  } catch (error) {
    const removed = error && typeof error === "object" && Array.isArray(error.removed) ? error.removed : []
    for (const path of removed) console.log(`  removed ${path}`)
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith("Another DataConnect process")) {
      console.error(`${message}. Close DataConnect or wait for it, then run this again.`)
      process.exit(2)
    }
    console.error(`Failed: ${message}`)
    process.exit(removed.length ? 1 : 3)
  }
}
