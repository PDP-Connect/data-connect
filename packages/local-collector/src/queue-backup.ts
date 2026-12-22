// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  closeSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { syncDirectoryDurably, syncFileDurably } from "./durable-state.ts"

/** How many backups of one queue stay on disk, counting the one just made. */
export const QUEUE_BACKUPS_KEPT = 3

const CHUNK_BYTES = 16 * 1024 * 1024
/** What follows `<queue file>.pre-` in a backup's name. The time stamp sorts in time order. */
const BACKUP_NAME_TAIL =
  /^(?:retry-dead-letters|prune-sent|compact)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.bak(?:\.gz(?:\.partial)?)?$/

export type QueueBackupLabel = "compact" | "prune-sent" | "retry-dead-letters"

export interface QueueBackupOptions {
  gzip?: (chunk: Uint8Array) => Uint8Array
  now?: Date
}

/**
 * Back up a queue before a command changes it, as `<queue>.pre-<label>-<time>.bak.gz`, then remove all but the newest
 * few backups of that queue. If the copy cannot be compressed, the plain `.bak` stays and older backups are not removed.
 */
export function backupQueue(
  outbox: { backupTo(path: string): void },
  queuePath: string,
  label: QueueBackupLabel,
  options: QueueBackupOptions = {}
): string {
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, "-")
  const plainPath = `${queuePath}.pre-${label}-${stamp}.bak`
  outbox.backupTo(plainPath)
  const gzipPath = `${plainPath}.gz`
  const partialPath = `${gzipPath}.partial`
  try {
    gzipVerified(
      plainPath,
      partialPath,
      options.gzip ?? (chunk => gzipSync(chunk))
    )
    syncFileDurably(partialPath)
    renameSync(partialPath, gzipPath)
    syncDirectoryDurably(dirname(gzipPath))
  } catch {
    rmSync(partialPath, { force: true })
    return plainPath
  }
  removeQuietly(plainPath)
  removeOldBackups(queuePath, stamp)
  return gzipPath
}

/**
 * Compress in chunks, so a queue of many gigabytes needs little memory. Each chunk is its own gzip member; `gunzip`
 * reads the members as one file. Each member is read back from disk and compared before the next one is written.
 */
function gzipVerified(
  sourcePath: string,
  targetPath: string,
  gzip: (chunk: Uint8Array) => Uint8Array
): void {
  const source = openSync(sourcePath, "r")
  try {
    const target = openSync(targetPath, "wx+", 0o600)
    try {
      const buffer = Buffer.alloc(CHUNK_BYTES)
      let offset = 0
      for (
        let length = readSync(source, buffer);
        length > 0;
        length = readSync(source, buffer)
      ) {
        const chunk = buffer.subarray(0, length)
        const member = gzip(chunk)
        writeFully(target, member, offset)
        const written = Buffer.alloc(member.length)
        readFully(target, written, offset)
        if (!gunzipSync(written).equals(chunk)) {
          throw new Error("compressed backup does not match its source")
        }
        offset += member.length
      }
    } finally {
      closeSync(target)
    }
  } finally {
    closeSync(source)
  }
}

function writeFully(fd: number, bytes: Uint8Array, position: number): void {
  let done = 0
  while (done < bytes.length) {
    done += writeSync(fd, bytes, done, bytes.length - done, position + done)
  }
}

function readFully(fd: number, into: Uint8Array, position: number): void {
  let done = 0
  while (done < into.length) {
    const count = readSync(fd, into, done, into.length - done, position + done)
    if (count === 0) {
      throw new Error("compressed backup is shorter than what was written")
    }
    done += count
  }
}

function removeOldBackups(queuePath: string, currentStamp: string): void {
  const directory = dirname(queuePath)
  const prefix = `${basename(queuePath)}.pre-`
  const older: { name: string; stamp: string }[] = []
  for (const name of readdirSync(directory)) {
    const stamp = name.startsWith(prefix)
      ? BACKUP_NAME_TAIL.exec(name.slice(prefix.length))?.[1]
      : undefined
    if (stamp !== undefined && stamp !== currentStamp) {
      older.push({ name, stamp })
    }
  }
  const stamps = [...new Set(older.map(backup => backup.stamp))].sort((a, b) =>
    a < b ? 1 : -1
  )
  const kept = new Set(stamps.slice(0, QUEUE_BACKUPS_KEPT - 1))
  for (const backup of older) {
    if (!kept.has(backup.stamp)) {
      removeQuietly(join(directory, backup.name))
    }
  }
}

/** A file that cannot be removed only costs space. It must not stop the command that asked for the backup. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // The next backup tries again.
  }
}
