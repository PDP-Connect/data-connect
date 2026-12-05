#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Used by fresh-start.sh. The shell decides nothing about remote access files: this does the wipe.
//
//   fresh-start-wipe.mjs list <data folder>
//       Print the remote access folders a reset would remove (reads only).
//   fresh-start-wipe.mjs wipe <data folder> [path...]
//       Take the move lock of every home this install may use, before looking at or removing anything,
//       then, holding them, remove the remote access folders and each path given. A start that is
//       moving the files holds the same lock, so a reset never wipes under a live move; a holder that
//       stops frees it at once. The lock files are never removed.
//
// Wait: FRESH_START_LOCK_WAIT_MS (default 30000) per lock. Exit 0 on success; 2 when another DataConnect
// process holds a lock (nothing removed).
import { remoteAccessFolders, wipeUnderMoveLocks } from "../reference-implementation/server/reachability/socket-home.ts"

const [mode, dataDir, ...paths] = process.argv.slice(2)
if ((mode !== "list" && mode !== "wipe") || !dataDir) {
  console.error("Usage: fresh-start-wipe.mjs list <data folder> | wipe <data folder> [path...]")
  process.exit(64)
}
if (mode === "list") {
  for (const path of await remoteAccessFolders(dataDir)) console.log(path)
} else {
  try {
    const waitMs = Number(process.env.FRESH_START_LOCK_WAIT_MS ?? 30_000)
    for (const path of await wipeUnderMoveLocks(dataDir, paths, { waitMs })) console.log(`  removed ${path}`)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Another DataConnect process")) {
      console.error(`${error.message}. Close DataConnect or wait for it, then run this again.`)
      process.exit(2)
    }
    throw error
  }
}
