// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ConnectionFileUploadError } from "./connection-upload-error.ts";
import { digestUploadFile, syncUploadDirectory } from "./connection-upload-filesystem.ts";
import { safeConnectionUploadPath, sameConnectionUploadParents } from "./connection-upload-path.ts";
import { CONNECTION_UPLOAD_CHUNK_BYTES, CONNECTION_UPLOAD_INLINE_DIGEST_BYTES, CONNECTION_UPLOAD_MANIFEST_FILES, connectionUploadPathKey } from "./manual-upload-limits.ts";

export interface FolderFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface FolderProgress {
  readonly file_count: number;
  readonly total_bytes: number;
  readonly primary_name: string;
  readonly manifest_index: number;
  readonly manifest_digest: string;
  readonly manifest_bytes: number;
  readonly last_path: string;
  readonly has_primary: boolean;
  readonly verify_large_files: boolean;
  readonly index: number;
  readonly offset: number;
  readonly received_bytes: number;
}

export const FOLDER_MANIFEST_BYTES = 512 * 1024;

export async function readUploadPart(body: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  const part = Buffer.allocUnsafe(limit);
  let size = 0;
  for await (const chunk of body) {
    if (size + chunk.byteLength > limit) {
      throw new ConnectionFileUploadError(413, "upload_chunk_too_large", "This part exceeds the upload limit. Try again to continue.");
    }
    part.set(chunk, size);
    size += chunk.byteLength;
  }
  return part.subarray(0, size);
}

function manifestPage(directory: string, index: number) {
  return join(directory, `manifest-${Math.floor(index / CONNECTION_UPLOAD_MANIFEST_FILES)}.json`);
}

export async function saveFolderManifestPage(directory: string, progress: FolderProgress, index: number, raw: unknown,
  validate: (value: unknown) => FolderFile, hasSavedPrimary = false): Promise<FolderProgress> {
  if (index !== progress.manifest_index || index >= progress.file_count) {
    throw new ConnectionFileUploadError(409, "upload_offset_mismatch", "The upload has moved on. Read its current progress and continue.");
  }
  const pageSize = Math.min(CONNECTION_UPLOAD_MANIFEST_FILES, progress.file_count - index);
  if (!Array.isArray(raw) || raw.length !== pageSize) {
    throw new ConnectionFileUploadError(400, "upload_files_invalid", "This file list is incomplete. Select the folder again.");
  }
  const files: FolderFile[] = [];
  let { last_path: lastPath, manifest_bytes: total, has_primary: hasPrimary, verify_large_files: verifyLargeFiles } = progress;
  for (const value of raw) {
    const { path, size, sha256 } = validate(value);
    if (!safeConnectionUploadPath(path) || (lastPath && (connectionUploadPathKey(path) <= connectionUploadPathKey(lastPath) ||
      !sameConnectionUploadParents(lastPath, path, false)))) {
      throw new ConnectionFileUploadError(400, "upload_path_invalid", "The folder has conflicting or unsupported file names. Rename those files and select the folder again.");
    }
    if (hasSavedPrimary && connectionUploadPathKey(path.split("/", 1)[0]!) === connectionUploadPathKey(progress.primary_name)) {
      throw new ConnectionFileUploadError(400, "upload_path_invalid", "The folder name conflicts with the saved file.");
    }
    if (!path.includes("/")) {
      if (hasSavedPrimary || hasPrimary || path !== progress.primary_name || size === 0) {
        throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose the file in the format this source asks for and select its folder separately.");
      }
      hasPrimary = true;
    }
    total += size;
    verifyLargeFiles ||= size > CONNECTION_UPLOAD_INLINE_DIGEST_BYTES;
    lastPath = path;
    files.push({ path, size, sha256 });
  }
  const next = index + files.length;
  if (total > progress.total_bytes || (next === progress.file_count && (total !== progress.total_bytes || (!hasPrimary && !hasSavedPrimary)))) {
    throw new ConnectionFileUploadError(400, "upload_files_invalid", "The file list changed. Select the files again.");
  }
  const page = JSON.stringify(files);
  // The receipt commits the name only after this independent page is durable.
  // A retry at the same index may replace a page left before the receipt write.
  await writeFile(manifestPage(directory, index), page, { mode: 0o600, flush: true });
  await syncUploadDirectory(directory);
  const digest = createHash("sha256").update(progress.manifest_digest).update(page).digest("hex");
  return { ...progress, manifest_index: next, manifest_bytes: total, last_path: lastPath, has_primary: hasPrimary,
    manifest_digest: digest, verify_large_files: verifyLargeFiles };
}

export async function writeFolderPart(directory: string, manifestDir: string, filesDir: string, progress: FolderProgress, body: AsyncIterable<Uint8Array>): Promise<FolderProgress> {
  const page = await readManifestPage(manifestDir, progress.index);
  let available = CONNECTION_UPLOAD_CHUNK_BYTES;
  let index = progress.index;
  let offset = progress.offset;
  const writes: Array<{ file: FolderFile; from: number; length: number }> = [];
  for (const file of page.slice(index % CONNECTION_UPLOAD_MANIFEST_FILES)) {
    if (!available) break;
    const length = Math.min(available, file.size - offset);
    writes.push({ file, from: offset, length });
    available -= length;
    offset += length;
    if (offset < file.size) break;
    index++;
    offset = 0;
  }
  const expected = CONNECTION_UPLOAD_CHUNK_BYTES - available;
  const part = await readUploadPart(body, expected);
  if (part.byteLength !== expected) {
    throw new ConnectionFileUploadError(409, "upload_incomplete", "This part was interrupted. Try again to continue.");
  }
  const parents = new Set<string>();
  for (const { file } of writes) {
    const parent = dirname(join(filesDir, file.path));
    if (parents.has(parent)) continue;
    await mkdir(parent, { recursive: true, mode: 0o700 });
    for (let path = parent; path !== directory; path = dirname(path)) parents.add(path);
  }

  let cursor = 0;
  // Overlap independent writes and flushes, and settle every writer before
  // releasing the upload lock. The cursor commits the entire part together.
  const concurrency = 16;
  for (let start = 0; start < writes.length; start += concurrency) {
    const group = writes.slice(start, start + concurrency);
    const results = await Promise.allSettled(group.map(({ file, from, length }) => {
      const data = part.subarray(cursor, cursor + length);
      cursor += length;
      return writeFolderFile(filesDir, file, from, data);
    }));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }
  for (const parent of parents) await syncUploadDirectory(parent);
  return { ...progress, index, offset, received_bytes: progress.received_bytes + expected };
}

async function writeFolderFile(filesDir: string, file: FolderFile, offset: number, data: Buffer): Promise<void> {
  const target = join(filesDir, file.path);
  const complete = offset + data.byteLength === file.size;
  if (complete && offset === 0 && createHash("sha256").update(data).digest("hex") !== file.sha256) {
    throw changedFile(file.path);
  }
  const handle = await open(target, offset === 0 ? "w" : "r+", 0o600);
  try {
    if (offset !== 0) {
      const currentSize = (await handle.stat()).size;
      if (currentSize < offset) throw changedFile(file.path);
      if (currentSize > offset) await handle.truncate(offset);
    }
    let written = 0;
    while (written < data.byteLength) {
      const result = await handle.write(data, written, data.byteLength - written, offset + written);
      if (!result.bytesWritten) throw new Error("The upload file stopped accepting writes.");
      written += result.bytesWritten;
    }
    if (offset !== 0 && complete && file.size <= CONNECTION_UPLOAD_INLINE_DIGEST_BYTES &&
      await digestUploadFile(target) !== file.sha256) throw changedFile(file.path);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readManifestPage(directory: string, index: number): Promise<FolderFile[]> {
  return JSON.parse(await readFile(manifestPage(directory, index), "utf8"));
}

export async function verifyLargeFolderFiles(manifestDir: string, filesDir: string, count: number): Promise<void> {
  for (let index = 0; index < count; index += CONNECTION_UPLOAD_MANIFEST_FILES) {
    for (const file of await readManifestPage(manifestDir, index)) {
      if (file.size <= CONNECTION_UPLOAD_INLINE_DIGEST_BYTES) continue;
      const path = join(filesDir, file.path);
      if ((await stat(path)).size !== file.size || await digestUploadFile(path) !== file.sha256) throw changedFile(file.path);
    }
  }
}

function changedFile(path: string) {
  return new ConnectionFileUploadError(422, "upload_content_mismatch", `“${path}” changed during upload. Choose the files again to start a new transfer.`);
}
