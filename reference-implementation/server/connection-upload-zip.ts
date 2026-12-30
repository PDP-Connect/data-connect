// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { type Entry, openPromise } from "yauzl";
import { safeConnectionUploadPath, validConnectionUploadTree } from "./connection-upload-path.ts";

import { CONNECTION_UPLOAD_MAX_FILES } from "./manual-upload-limits.ts";

export class ConnectionUploadZipError extends Error {}

function checkEntry(entry: Entry, path: string, isDirectory: boolean): void {
  const unixKind = (entry.externalFileAttributes >>> 16) & 0o170000;
  const ordinary = unixKind === 0 || unixKind === (isDirectory ? 0o040000 : 0o100000);
  // Windows reparse points and Unix links/special files are never materialized.
  if (!ordinary || (entry.externalFileAttributes & 0x400) !== 0 || !safeConnectionUploadPath(path) ||
    (entry.generalPurposeBitFlag & 1) !== 0 || (isDirectory && entry.uncompressedSize !== 0) ||
    !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
    throw new ConnectionUploadZipError("This ZIP contains an unsupported entry.");
  }
}

/** Read the directory before touching the destination. Stream each accepted member once. */
export async function unpackConnectionUploadZip({
  archive, destination, maxBytes, maxFileBytes, reserve,
}: {
  archive: string;
  destination: string;
  maxBytes: number;
  maxFileBytes?: number | undefined;
  reserve: (bytes: number) => Promise<void>;
}): Promise<void> {
  const zip = await openPromise(archive, { autoClose: false, lazyEntries: true, strictFileNames: true }).catch((cause: unknown) => {
    throw new ConnectionUploadZipError("The ZIP could not be opened.", { cause });
  });
  const files: Array<{ path: string; entry: Entry }> = [];
  const directories: string[] = [];
  let bytes = 0;
  try {
    if (zip.entryCount >= CONNECTION_UPLOAD_MAX_FILES) throw new ConnectionUploadZipError("The ZIP contains too many entries.");
    for await (const entry of zip.eachEntry()) {
      const isDirectory = entry.fileName.endsWith("/");
      const path = isDirectory ? entry.fileName.slice(0, -1) : entry.fileName;
      checkEntry(entry, path, isDirectory);
      if (!isDirectory && maxFileBytes !== undefined && entry.uncompressedSize > maxFileBytes) {
        throw new ConnectionUploadZipError("A ZIP member is larger than this source accepts.");
      }
      bytes += entry.uncompressedSize;
      if (bytes > maxBytes) throw new ConnectionUploadZipError("The expanded ZIP is too large.");
      if (isDirectory) directories.push(path);
      else files.push({ path, entry });
    }
    const paths = files.map(({ path }) => path);
    const root = paths[0]?.split("/")[0];
    if (!root || paths.some((path) => !path.startsWith(`${root}/`)) ||
      directories.some((path) => path !== root && !path.startsWith(`${root}/`)) ||
      new Set(directories).size !== directories.length || !validConnectionUploadTree(paths, directories)) {
      throw new ConnectionUploadZipError("The ZIP must contain one folder with distinct paths.");
    }
    await reserve(bytes);
    // Exclusive creation also catches a collision with the primary file.
    await mkdir(join(destination, root), { mode: 0o700 });
    for (const path of directories) await mkdir(join(destination, path), { recursive: true, mode: 0o700 });
    for (const { path, entry } of files) {
      const target = join(destination, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      let crc = 0;
      const crcCheck = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          crc = crc32(chunk, crc);
          callback(null, chunk);
        },
        flush(callback) {
          callback(crc === entry.crc32 ? null : new ConnectionUploadZipError("The ZIP contains damaged data."));
        },
      });
      await pipeline(await zip.openReadStreamPromise(entry), crcCheck, createWriteStream(target, { flags: "wx", mode: 0o600, flush: true }));
    }
  } finally {
    zip.close();
  }
}
