// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { type Entry, openPromise } from "yauzl";
import { ConnectionFileUploadError } from "./connection-upload-error.ts";
import { safeConnectionUploadPath, sameConnectionUploadParents } from "./connection-upload-path.ts";
import { CONNECTION_UPLOAD_MAX_FILES, connectionUploadFileCountMessage, connectionUploadFileSizeMessage, connectionUploadPathKey } from "./manual-upload-limits.ts";

function damagedZip(cause?: unknown) {
  const error = new ConnectionFileUploadError(422, "upload_zip_damaged", "This ZIP is damaged or incomplete. Create it again or choose the folder directly.");
  error.cause = cause;
  return error;
}

function zipDirectoryError() {
  return new ConnectionFileUploadError(422, "upload_zip_folder_required", "Put the files inside one folder, then ZIP that folder or choose it directly.");
}

function zipPathError() {
  return new ConnectionFileUploadError(422, "upload_path_invalid", "The ZIP has conflicting or unsupported file names. Rename those files and create the ZIP again.");
}

function checkEntry(entry: Entry, path: string, isDirectory: boolean): void {
  const unixKind = (entry.externalFileAttributes >>> 16) & 0o170000;
  const ordinary = unixKind === 0 || unixKind === (isDirectory ? 0o040000 : 0o100000);
  if (!ordinary || (entry.externalFileAttributes & 0x400) !== 0) {
    throw new ConnectionFileUploadError(422, "upload_zip_special_entry", "The ZIP contains a link or special file. Remove it and create the ZIP again.");
  }
  if (!safeConnectionUploadPath(path)) throw zipPathError();
  if ((entry.generalPurposeBitFlag & 1) !== 0) {
    throw new ConnectionFileUploadError(422, "upload_zip_encrypted", "The ZIP is encrypted. Create a ZIP without a password or choose the folder directly.");
  }
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
    throw new ConnectionFileUploadError(422, "upload_zip_compression", "This ZIP uses unsupported compression. Create a standard ZIP or choose the folder directly.");
  }
  if ((isDirectory && entry.uncompressedSize !== 0) || !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
    throw damagedZip();
  }
}

function translateZipError(error: unknown): never {
  if (error instanceof ConnectionFileUploadError) throw error;
  const { code, message } = error as NodeJS.ErrnoException;
  if (code === "SQLITE_FULL" || (code === "ERR_SQLITE_ERROR" && (error as { errcode?: number }).errcode === 13)) {
    throw new ConnectionFileUploadError(507, "upload_disk_full", "The server ran out of space while checking the ZIP.");
  }
  if (code && code !== "Z_DATA_ERROR" && code !== "Z_BUF_ERROR") throw error;
  if (message && /fileName:|invalid relative path/.test(message)) throw zipPathError();
  throw damagedZip(error);
}

async function* entries(archive: string) {
  const zip = await openPromise(archive, { autoClose: false, lazyEntries: true, strictFileNames: true }).catch(translateZipError);
  try {
    for await (const entry of zip.eachEntry()) yield { zip, entry };
  } catch (error) {
    translateZipError(error);
  } finally {
    zip.close();
  }
}

async function inspectZip(archive: string, indexPath: string, maxBytes: number, maxFileBytes?: number) {
  // Retried inspection can replace an index left by an interrupted unpack.
  await rm(indexPath, { force: true });
  await rm(indexPath + "-journal", { force: true });
  const index = new DatabaseSync(indexPath);
  try {
    // The index is disposable. Keep its cache bounded and spill to disk.
    index.exec("PRAGMA cache_size=-2048; PRAGMA journal_mode=OFF; CREATE TABLE paths (key BLOB PRIMARY KEY, path TEXT NOT NULL, directory INTEGER NOT NULL) WITHOUT ROWID; BEGIN");
    const insert = index.prepare("INSERT OR IGNORE INTO paths VALUES (?, ?, ?)");
    let root = "";
    let count = 0;
    let bytes = 0;
    for await (const { entry } of entries(archive)) {
      const isDirectory = entry.fileName.endsWith("/");
      const path = isDirectory ? entry.fileName.slice(0, -1) : entry.fileName;
      checkEntry(entry, path, isDirectory);
      root ||= path.split("/", 1)[0]!;
      if ((!isDirectory || path !== root) && !path.startsWith(root + "/")) throw zipDirectoryError();
      if (!isDirectory) {
        if (++count > CONNECTION_UPLOAD_MAX_FILES) {
          throw new ConnectionFileUploadError(413, "upload_too_many_files", connectionUploadFileCountMessage());
        }
        if (maxFileBytes !== undefined && entry.uncompressedSize > maxFileBytes) {
          throw new ConnectionFileUploadError(413, "upload_file_too_large", connectionUploadFileSizeMessage(path));
        }
        bytes += entry.uncompressedSize;
        if (bytes > maxBytes) {
          throw new ConnectionFileUploadError(413, "upload_zip_expansion_too_large", "The ZIP exceeds the upload size limit when unpacked. Remove some files and create a smaller ZIP.");
        }
      }
      if (!insert.run(Buffer.from(connectionUploadPathKey(path)), path, Number(isDirectory)).changes) throw zipPathError();
    }
    if (!count) throw zipDirectoryError();
    index.exec("COMMIT");
    let previous: { path: string; directory: number } | undefined;
    for (const row of index.prepare("SELECT path, directory FROM paths ORDER BY key").iterate()) {
      const current = row as { path: string; directory: number };
      if (previous && !sameConnectionUploadParents(previous.path, current.path, Boolean(previous.directory))) throw zipPathError();
      previous = current;
    }
    return { root, bytes };
  } catch (error) {
    translateZipError(error);
  } finally {
    index.close();
    await rm(indexPath, { force: true });
  }
}

async function extractZip(archive: string, destination: string) {
  const zip = await openPromise(archive, { autoClose: false, lazyEntries: true, strictFileNames: true }).catch(translateZipError);
  let pending: Promise<void>[] = [];
  async function drain() {
    const results = await Promise.allSettled(pending);
    pending = [];
    for (const result of results) {
      if (result.status === "rejected") translateZipError(result.reason);
    }
  }
  try {
    for await (const entry of zip.eachEntry()) {
      const target = join(destination, entry.fileName);
      if (entry.fileName.endsWith("/")) {
        await mkdir(target, { recursive: true, mode: 0o700 });
        continue;
      }
      const task = (async () => {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        let crc = 0;
        const crcCheck = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            crc = crc32(chunk, crc);
            callback(null, chunk);
          },
          flush(callback) {
            callback(crc === entry.crc32 ? null : damagedZip());
          },
        });
        await pipeline(await zip.openReadStreamPromise(entry), crcCheck, createWriteStream(target, { flags: "wx", mode: 0o600, flush: true }));
      })();
      // A stream can fail before enumeration has filled the batch.
      void task.catch(() => {});
      pending.push(task);
      if (pending.length === 8) await drain();
    }
  } catch (error) {
    translateZipError(error);
  } finally {
    try { await drain(); }
    finally { zip.close(); }
  }
}

export async function unpackConnectionUploadZip({
  archive, destination, maxBytes, maxFileBytes, reservedName, reserve,
}: {
  archive: string;
  destination: string;
  maxBytes: number;
  maxFileBytes?: number | undefined;
  reservedName: string;
  reserve: (bytes: number) => Promise<void>;
}): Promise<void> {
  const { root, bytes } = await inspectZip(archive, join(dirname(destination), "zip-paths.sqlite"), maxBytes, maxFileBytes);
  if (connectionUploadPathKey(root) === connectionUploadPathKey(reservedName)) throw zipPathError();
  await reserve(bytes);
  await extractZip(archive, destination);
}
