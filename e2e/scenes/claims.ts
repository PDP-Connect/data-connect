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
 * (The file is created whole by linking a written temp file, and carries the owner's
 * start time so a reused pid is not mistaken for it; take-overs are serialized.)
 */

import { existsSync, linkSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** Where port claims live. Disk-backed; one file per port. */
export const PORT_CLAIMS = process.env.SCENE_PORT_CLAIMS ?? join(homedir(), ".tmp/dc-scenes-ports")

const held = new Set<string>()
let hooked = false

/** The kernel's start time of a process (Linux /proc), so a reused pid is not taken for the owner. */
export function startTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null
  } catch {
    return null
  }
}

interface Owner {
  readonly pid: number
  readonly start: string | null
}

function alive(owner: Owner): boolean {
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false
  }
  // Same pid, different process: the owner is gone and its pid was reused.
  return owner.start === null || startTime(owner.pid) === null || startTime(owner.pid) === owner.start
}

function ownerOf(file: string): Owner | null {
  try {
    const record = JSON.parse(readFileSync(file, "utf8"))
    const pid = Number(record.pid)
    return Number.isInteger(pid) ? { pid, start: typeof record.start === "string" ? record.start : null } : null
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

/** Create the claim file whole or not at all: write a private file, then hard-link it into place. */
function create(file: string, what: string): boolean {
  const temp = `${file}.${process.pid}.${Date.now()}.new`
  writeFileSync(temp, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, start: startTime(process.pid), what }), { mode: 0o600 })
  try {
    linkSync(temp, file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  } finally {
    unlinkSync(temp)
  }
}

/**
 * Take over a claim whose owner is gone. Reclaims are serialized by a mutex directory, and the
 * owner is read again inside it, so two reclaimers can never both remove a claim: the second sees
 * the first one's live claim. A mutex records its owner and is cleared only when that owner is
 * dead (a mutex with no owner file yet is cleared after 10 s).
 */
function reclaim(file: string, what: string): boolean {
  const mutex = `${file}.reclaim`
  try {
    mkdirSync(mutex)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    try {
      // Cleared only when its owner is gone: a live reclaimer, even a slow or suspended one, keeps it.
      const holder = ownerOf(join(mutex, "owner"))
      const gone = holder ? !alive(holder) : Date.now() - statSync(mutex).mtimeMs > 10_000
      if (gone) rmSync(mutex, { force: true, recursive: true })
    } catch {
      // Someone else cleared it.
    }
    return false
  }
  writeFileSync(join(mutex, "owner"), JSON.stringify({ pid: process.pid, start: startTime(process.pid) }))
  try {
    const owner = ownerOf(file)
    // A file with no readable owner is a claim being created; only an old one is abandoned.
    const abandoned = owner === null ? existsSync(file) && Date.now() - statSync(file).mtimeMs > 5_000 : !alive(owner)
    if (existsSync(file) && !abandoned) return false
    rmSync(file, { force: true })
    return create(file, what)
  } finally {
    rmSync(mutex, { force: true, recursive: true })
  }
}

/** Take the claim at `file`; false when a running process holds it. */
export function claim(file: string, what: string): boolean {
  if (create(file, what) || reclaim(file, what)) {
    held.add(file)
    hookExit()
    return true
  }
  return false
}

export function releaseClaim(file: string): void {
  if (!held.has(file)) return
  held.delete(file)
  try {
    if (ownerOf(file)?.pid === process.pid) unlinkSync(file)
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
    throw new Error(`Another scenes run (pid ${owner?.pid ?? "?"}) is writing to ${dir}`)
  }
  return () => releaseClaim(file)
}
