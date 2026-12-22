// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { closeSync, openSync, readdirSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { syncDirectoryDurably, syncFileDurably } from "./durable-state.ts";

/** How many backups of one queue stay on disk, counting the one just made. */
export const QUEUE_BACKUPS_KEPT = 3;

const CHUNK_BYTES = 16 * 1024 * 1024;
/** What follows `<queue file>.pre-` in a backup's name. The time stamp sorts in time order. */
const BACKUP_NAME_TAIL =
  /^(?:retry-dead-letters|prune-sent|compact)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.bak(?:\.gz)?(\.partial)?$/;
/** An unfinished or plain file this recent may belong to a command that is still running, so it is left alone. */
const MAY_BE_IN_USE_MS = 24 * 60 * 60 * 1000;

export type QueueBackupLabel = "compact" | "prune-sent" | "retry-dead-letters";

export interface QueueBackupOptions {
  gzip?: (chunk: Uint8Array) => Uint8Array;
  now?: Date;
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
  const now = options.now ?? new Date();
  const plainPath = `${queuePath}.pre-${label}-${timeStamp(now)}.bak`;
  // A `.bak` or `.bak.gz` file is always complete: each is written under a `.partial` name, flushed, then renamed.
  outbox.backupTo(`${plainPath}.partial`);
  publish(`${plainPath}.partial`, plainPath);
  const gzipPath = `${plainPath}.gz`;
  const partialPath = `${gzipPath}.partial`;
  try {
    gzipVerified(plainPath, partialPath, options.gzip ?? ((chunk) => gzipSync(chunk)));
    publish(partialPath, gzipPath);
  } catch {
    rmSync(partialPath, { force: true });
    return plainPath;
  }
  removeQuietly(plainPath);
  removeOldBackups(queuePath, now);
  return gzipPath;
}

function timeStamp(time: Date): string {
  return time.toISOString().replace(/[:.]/g, "-");
}

function publish(partialPath: string, path: string): void {
  syncFileDurably(partialPath);
  renameSync(partialPath, path);
  syncDirectoryDurably(dirname(path));
}

/**
 * Compress in chunks, so a queue of many gigabytes needs little memory. Each chunk is its own gzip member; `gunzip`
 * reads the members as one file. Each member is read back from disk and compared before the next one is written.
 */
function gzipVerified(sourcePath: string, targetPath: string, gzip: (chunk: Uint8Array) => Uint8Array): void {
  const source = openSync(sourcePath, "r");
  try {
    const target = openSync(targetPath, "wx+", 0o600);
    try {
      const buffer = Buffer.alloc(CHUNK_BYTES);
      let offset = 0;
      for (let length = readSync(source, buffer); length > 0; length = readSync(source, buffer)) {
        const chunk = buffer.subarray(0, length);
        const member = gzip(chunk);
        writeFully(target, member, offset);
        const written = Buffer.alloc(member.length);
        readFully(target, written, offset);
        if (!gunzipSync(written).equals(chunk)) {
          throw new Error("compressed backup does not match its source");
        }
        offset += member.length;
      }
    } finally {
      closeSync(target);
    }
  } finally {
    closeSync(source);
  }
}

function writeFully(fd: number, bytes: Uint8Array, position: number): void {
  let done = 0;
  while (done < bytes.length) {
    done += writeSync(fd, bytes, done, bytes.length - done, position + done);
  }
}

function readFully(fd: number, into: Uint8Array, position: number): void {
  let done = 0;
  while (done < into.length) {
    const count = readSync(fd, into, done, into.length - done, position + done);
    if (count === 0) {
      throw new Error("compressed backup is shorter than what was written");
    }
    done += count;
  }
}

function removeOldBackups(queuePath: string, now: Date): void {
  const directory = dirname(queuePath);
  const prefix = `${basename(queuePath)}.pre-`;
  const currentStamp = timeStamp(now);
  const inUseSince = timeStamp(new Date(now.getTime() - MAY_BE_IN_USE_MS));
  const older: { name: string; partial: boolean; stamp: string }[] = [];
  for (const name of readdirSync(directory)) {
    const match = name.startsWith(prefix) ? BACKUP_NAME_TAIL.exec(name.slice(prefix.length)) : null;
    if (match?.[1] !== undefined && match[1] !== currentStamp) {
      older.push({ name, partial: match[2] !== undefined, stamp: match[1] });
    }
  }
  const complete = new Set(older.filter((file) => !file.partial).map((file) => file.stamp));
  const kept = new Set([...complete].sort((a, b) => (a < b ? 1 : -1)).slice(0, QUEUE_BACKUPS_KEPT - 1));
  for (const file of older) {
    const mayBeInUse = !file.name.endsWith(".gz") && file.stamp >= inUseSince;
    const isKept = !file.partial && kept.has(file.stamp);
    if (!(mayBeInUse || isKept)) {
      removeQuietly(join(directory, file.name));
    }
  }
}

/** A file that cannot be removed only costs space. It must not stop the command that asked for the backup. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // The next backup tries again.
  }
}
