#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Used by fresh-start.sh. The shell decides nothing about remote access files: this does the wipe.
//
//   fresh-start-wipe.mjs list <data folder> [path...]
//       Print what a reset would remove of remote access files ("remove<TAB>path"), what it
//       leaves and why ("note<TAB>text"), and which of the given paths it will keep because the
//       hand-set home covers them ("keep<TAB>path"). Reads only.
//   fresh-start-wipe.mjs wipe <data folder> [path...]
//       Take the move lock of every home this install may use, before looking at or removing anything,
//       then, holding them, remove the remote access folders and each path given. A start that is
//       moving the files holds the same lock, so a reset never wipes under a live move; a holder that
//       stops frees it at once. The lock files are never removed. A home set by hand
//       (PDPP_REACHABILITY_HOME) is never touched: nothing inside it is removed, even where it sits inside
//       another folder the reset removes, nor is the link to it if it is a link. Folders are compared by file
//       identity, not spelling (a case-insensitive volume has many spellings of one folder). A folder that
//       cannot be checked is left in place and listed. It is not locked: it is never moved.
//
// Wait: FRESH_START_LOCK_WAIT_MS (default 30000) per lock.
// Exit codes: 0 done; 2 another DataConnect process holds a lock (nothing removed); 3 failed with no
// remove attempted (nothing removed); 1 a remove was attempted and failed, or some paths were removed
// first: what was removed is printed, and the failed path "may have removed part of" its tree;
// 4 done, but some folders could not be checked against the hand-set home and were left in place.
import { remoteAccessPlan, wipeUnderMoveLocks } from "../reference-implementation/server/reachability/socket-home.ts"

const [mode, dataDir, ...paths] = process.argv.slice(2)
if ((mode !== "list" && mode !== "wipe") || !dataDir) {
  console.error("Usage: fresh-start-wipe.mjs list <data folder> [path...] | wipe <data folder> [path...]")
  process.exit(64)
}
if (mode === "list") {
  const plan = await remoteAccessPlan(dataDir, {}, paths)
  for (const path of plan.remove) console.log(`remove\t${path}`)
  for (const path of plan.kept) console.log(`keep\t${path}`)
  for (const note of plan.notes) console.log(`note\t${note}`)
  if (plan.blocked) process.exit(4)
} else {
  try {
    const waitMs = Number(process.env.FRESH_START_LOCK_WAIT_MS ?? 30_000)
    const skipped = []
    for (const path of await wipeUnderMoveLocks(dataDir, paths, { waitMs, skipped })) console.log(`  removed ${path}`)
    for (const why of skipped) console.log(`  left in place: ${why}`)
    if (skipped.length) process.exit(4)
  } catch (error) {
    const removed = error && typeof error === "object" && Array.isArray(error.removed) ? error.removed : []
    for (const path of removed) console.log(`  removed ${path}`)
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith("Another DataConnect process")) {
      console.error(`${message}. Close DataConnect or wait for it, then run this again.`)
      process.exit(2)
    }
    const failedAt = error && typeof error === "object" && typeof error.failedAt === "string" ? error.failedAt : null
    if (failedAt) console.error(`Failed: may have removed part of ${failedAt}: ${message}`)
    else console.error(`Failed: ${message}`)
    process.exit(failedAt || removed.length ? 1 : 3)
  }
}
