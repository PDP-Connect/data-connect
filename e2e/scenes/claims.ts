// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Claims shared by every `scenes` process on this computer, so two runs never take
 * the same port or write into the same output directory.
 *
 * A claim is a file created with O_EXCL (`wx`): creating it is atomic, so only one
 * process wins. The file holds the owner's pid. A claim whose owner is no longer
 * running is taken over (the owner crashed). Every claim this process holds is
 * released when it exits, however it exits short of SIGKILL; a SIGKILLed owner's
 * claims are taken over the next time someone asks.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** Where port claims live. Disk-backed; one file per port. */
export const PORT_CLAIMS = process.env.SCENE_PORT_CLAIMS ?? join(homedir(), ".tmp/dc-scenes-ports")

const held = new Set<string>()
let hooked = false

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function ownerOf(file: string): number | null {
  try {
    const pid = Number(JSON.parse(readFileSync(file, "utf8")).pid)
    return Number.isInteger(pid) ? pid : null
  } catch {
    return null
  }
}

function hookExit() {
  if (hooked) return
  hooked = true
  process.on("exit", () => {
    for (const file of held) releaseClaim(file)
  })
}

/** Take the claim at `file`; false when a running process holds it. */
export function claim(file: string, what: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600)
      writeSync(fd, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, what }))
      closeSync(fd)
      held.add(file)
      hookExit()
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const owner = ownerOf(file)
      // A claim being written right now has no pid yet: treat it as held.
      if (owner === null || alive(owner)) return false
      // The owner is gone: take its claim over. Two takers race on the unlink; the `wx` create decides.
      try {
        unlinkSync(file)
      } catch {
        // Someone else removed it first.
      }
    }
  }
  return false
}

export function releaseClaim(file: string): void {
  if (!held.has(file)) return
  held.delete(file)
  try {
    if (ownerOf(file) === process.pid) unlinkSync(file)
  } catch {
    // Already gone.
  }
}

export function claimPort(port: number): boolean {
  mkdirSync(PORT_CLAIMS, { recursive: true })
  return claim(join(PORT_CLAIMS, String(port)), `port ${port}`)
}

export function releasePort(port: number): void {
  releaseClaim(join(PORT_CLAIMS, String(port)))
}

/** Claim an output directory for this run; throws a readable error when another live run writes there. */
export function claimDirectory(dir: string): () => void {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, ".scenes-run.lock")
  if (!claim(file, `output ${dir}`)) {
    const owner = existsSync(file) ? ownerOf(file) : null
    throw new Error(`Another scenes run (pid ${owner ?? "?"}) is writing to ${dir}`)
  }
  return () => releaseClaim(file)
}
