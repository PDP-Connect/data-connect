// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tryAcquireDirectoryLock } from "./connector-install/directory-lock.ts";
import { validConnectionUploadTree } from "./connection-upload-path.ts";
import { CONNECTION_UPLOAD_MAX_FILES, unpackConnectionUploadZip } from "./connection-upload-zip.ts";
import { manualUploadMaxBytes } from "./manual-upload-limits.ts";
import { createCredentialCipherFromEnv } from "./stores/credential-encryption.ts";

export const CONNECTION_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const STAGING_RETENTION_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export class ConnectionFileUploadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ConnectionUploadOwner {
  readonly connectionId: string;
  readonly connectorId: string;
  readonly ownerSubjectId: string;
}

export interface ConnectionUploadFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly archive?: true;
}

type UploadState = "uploading" | "complete" | "ready" | "opened" | "wrong_key" | "retry_needed" | "unconfirmed" | "invalid";
export type ConnectionUploadOutcome =
  | { readonly state: "running" | "wrong_key" | "retry_needed" | "unconfirmed" }
  | { readonly state: "opened"; readonly recordsCopied?: number };

interface UploadSet extends ConnectionUploadOwner {
  readonly id: string;
  readonly files: readonly ConnectionUploadFile[];
  readonly offsets: readonly number[];
  readonly updatedAt: number;
  readonly selectedAt?: number;
  readonly state: UploadState;
  readonly sealed?: string;
  readonly runId?: string | undefined;
  readonly submittedAt?: number;
  readonly recordsCopied?: number;
  readonly readers?: readonly string[];
  readonly hasUntrackedReader?: true;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sameSource(upload: ConnectionUploadOwner, source: ConnectionUploadOwner): boolean {
  return upload.ownerSubjectId === source.ownerSubjectId && upload.connectionId === source.connectionId &&
    upload.connectorId === source.connectorId;
}

function project(upload: UploadSet) {
  return { id: upload.id, state: upload.state, run_id: upload.runId ?? null, records_copied: upload.recordsCopied,
    files: upload.files.map((file, index) => ({ ...file, offset: upload.offsets[index] ?? 0 })) };
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

async function syncPublishedTree(path: string): Promise<void> {
  if (process.platform === "win32") return;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await syncPublishedTree(join(path, entry.name));
  }
  await syncDirectory(path);
}

async function digestFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes as Buffer);
  return hash.digest("hex");
}

export function createConnectionFileUploads(baseDir: string, {
  now = Date.now,
  runOutcome = async (): Promise<ConnectionUploadOutcome> => ({ state: "running" }),
  freeBytes = async (path: string) => {
    const volume = await statfs(path, { bigint: true });
    return volume.bavail * volume.bsize;
  },
}: { now?: () => number; runOutcome?: (source: ConnectionUploadOwner, runId: string) => Promise<ConnectionUploadOutcome>;
  freeBytes?: (path: string) => Promise<bigint> } = {}) {
  const root = join(baseDir, "_connection_uploads");
  const folder = (id: string) => join(root, id);
  const filesDir = (id: string) => join(folder(id), "files");
  const publishedDir = (id: string) => join(folder(id), "published");
  const metadata = (id: string) => join(folder(id), "upload.json");
  const fileOnDisk = (id: string, file: ConnectionUploadFile) => file.archive ? join(folder(id), "folder.zip") : join(filesDir(id), file.path);

  async function locked<T>(work: () => Promise<T>): Promise<T> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const lock = tryAcquireDirectoryLock(root, "transfers");
    if (!lock) throw new ConnectionFileUploadError(409, "upload_busy", "Another upload is writing. Try again.");
    try {
      return await work();
    } finally {
      lock.release();
    }
  }

  async function read(id: string): Promise<UploadSet | null> {
    if (!UPLOAD_ID.test(id)) return null;
    try {
      return JSON.parse(await readFile(metadata(id), "utf8")) as UploadSet;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async function requireOwned(source: ConnectionUploadOwner, id: string) {
    const upload = await read(id);
    if (!upload || !sameSource(upload, source)) {
      throw new ConnectionFileUploadError(404, "upload_not_found", "This upload was not found for this source.");
    }
    return upload;
  }

  async function checkStillOwned(upload: UploadSet, stillOwned: () => Promise<boolean>) {
    if (await stillOwned()) return;
    await rm(folder(upload.id), { force: true, recursive: true });
    throw new ConnectionFileUploadError(404, "upload_source_not_found", "This source is unavailable for uploads.");
  }

  async function save(upload: UploadSet) {
    const temp = join(folder(upload.id), "upload.next.json");
    await writeFile(temp, JSON.stringify(upload), { mode: 0o600, flush: true });
    await rename(temp, metadata(upload.id));
    await syncDirectory(folder(upload.id));
  }

  async function ids(): Promise<string[]> {
    try {
      return (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && UPLOAD_ID.test(entry.name)).map((entry) => entry.name);
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  }

  async function reserve(bytes: number) {
    let reserved = 0n;
    for (const id of await ids()) {
      const other = await read(id);
      if (!other || other.state !== "uploading") continue;
      reserved += other.files.reduce((sum, file, index) => sum + BigInt(file.size - (other.offsets[index] ?? 0)), 0n);
    }
    if (await freeBytes(root) < reserved + BigInt(bytes)) {
      throw new ConnectionFileUploadError(507, "upload_disk_full", "There is not enough free space to save these files.");
    }
  }

  async function sourceUploads(source: ConnectionUploadOwner): Promise<UploadSet[]> {
    const uploads: UploadSet[] = [];
    for (const id of await ids()) {
      const upload = await read(id);
      if (upload && sameSource(upload, source)) uploads.push(upload);
    }
    return uploads.sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0) || b.id.localeCompare(a.id));
  }

  async function observe(upload: UploadSet): Promise<UploadSet> {
    if (upload.state !== "ready" || !upload.runId) return upload;
    const result = await runOutcome(upload, upload.runId);
    if (result.state === "running") return upload;
    const settled = { ...upload, state: result.state, updatedAt: now(),
      ...(result.state === "opened" && result.recordsCopied !== undefined && { recordsCopied: result.recordsCopied }) };
    await save(settled);
    return settled;
  }

  return {
    async begin(source: ConnectionUploadOwner, files: readonly ConnectionUploadFile[]) {
      const total = files.reduce((bytes, file) => bytes + file.size, 0);
      if (files.length === 0 || files.length > CONNECTION_UPLOAD_MAX_FILES || !validConnectionUploadTree(files.map((file) => file.path)) ||
        files.filter((file) => file.archive).length > 1 || !Number.isSafeInteger(total) || total > manualUploadMaxBytes() ||
        files.some((file) => !SHA256.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0)) {
        throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose files that fit the upload limits and have distinct paths.");
      }
      return locked(async () => {
        await reserve(total);
        const uploads = await sourceUploads(source);
        const selectedAt = uploads.reduce((order, entry) => Math.max(order, (entry.selectedAt ?? entry.updatedAt) + 1), now());
        const upload: UploadSet = { ...source, files, id: randomUUID(), offsets: files.map(() => 0), selectedAt, state: "uploading", updatedAt: now() };
        await mkdir(filesDir(upload.id), { recursive: true, mode: 0o700 });
        await save(upload);
        await syncDirectory(root);
        return project(upload);
      });
    },

    async status(source: ConnectionUploadOwner, id: string) {
      const upload = await requireOwned(source, id);
      if (upload.state !== "ready" || !upload.runId) return project(upload);
      return locked(async () => project(await observe(await requireOwned(source, id))));
    },

    async append(source: ConnectionUploadOwner, id: string, index: number, offset: number, body: AsyncIterable<Uint8Array>,
      stillOwned: () => Promise<boolean> = async () => true) {
      return locked(async () => {
        const upload = await requireOwned(source, id);
        const file = upload.files[index];
        if (!Number.isSafeInteger(index) || index < 0 || !file || upload.state !== "uploading") {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "This file is no longer accepting uploads.");
        }
        if (offset !== upload.offsets[index]) {
          throw new ConnectionFileUploadError(409, "upload_offset_mismatch", "The upload has moved on. Read its current progress and continue.");
        }
        if (await freeBytes(root) === 0n) throw new ConnectionFileUploadError(507, "upload_disk_full", "The server has no space left for this upload.");
        const path = fileOnDisk(id, file);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const handle = await open(path, offset === 0 ? "w" : "r+", 0o600);
        let received = 0;
        try {
          const currentSize = (await handle.stat()).size;
          if (currentSize < offset) throw new ConnectionFileUploadError(409, "upload_file_missing", "Part of this upload is missing. Start a new upload.");
          if (currentSize > offset) await handle.truncate(offset);
          const maximum = Math.min(CONNECTION_UPLOAD_CHUNK_BYTES, file.size - offset);
          for await (const bytes of body) {
            if (!(bytes instanceof Uint8Array) || received + bytes.byteLength > maximum) {
              throw new ConnectionFileUploadError(413, "upload_chunk_too_large", "This part is larger than the remaining file or chunk limit.");
            }
            let written = 0;
            while (written < bytes.byteLength) {
              const result = await handle.write(bytes, written, bytes.byteLength - written, offset + received + written);
              if (!result.bytesWritten) throw new Error("The upload file stopped accepting writes.");
              written += result.bytesWritten;
            }
            received += written;
          }
          await handle.sync();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new ConnectionFileUploadError(507, "upload_disk_full", "The server ran out of space while saving the files.");
          throw error;
        } finally {
          await handle.close();
        }
        await checkStillOwned(upload, stillOwned);
        const offsets = upload.offsets.with(index, offset + received);
        const updated = { ...upload, offsets, updatedAt: now() };
        await save(updated);
        return project(updated);
      });
    },

    async complete(source: ConnectionUploadOwner, id: string, stillOwned: () => Promise<boolean> = async () => true, maxFileBytes?: number) {
      return locked(async () => {
        const upload = await requireOwned(source, id);
        if (upload.state === "invalid") throw new ConnectionFileUploadError(422, "upload_content_mismatch", "Select the files again to start a new transfer.");
        if (upload.state !== "uploading") return project(upload);
        const preparation = join(folder(id), "publishing");
        // An interruption before the metadata switch leaves no reader with this path.
        await rm(preparation, { force: true, recursive: true });
        await rm(publishedDir(id), { force: true, recursive: true });
        await mkdir(preparation, { mode: 0o700 });
        let archive: ConnectionUploadFile | undefined;
        for (const [index, file] of upload.files.entries()) {
          if (upload.offsets[index] !== file.size) {
            throw new ConnectionFileUploadError(409, "upload_incomplete", "Finish uploading every file before saving the set.");
          }
          const path = fileOnDisk(id, file);
          if (file.size === 0) {
            await mkdir(dirname(path), { recursive: true, mode: 0o700 });
            await writeFile(path, "", { flag: "a", mode: 0o600 });
          }
          if ((await stat(path)).size !== file.size || await digestFile(path) !== file.sha256) {
            await save({ ...upload, state: "invalid", updatedAt: now() });
            throw new ConnectionFileUploadError(422, "upload_content_mismatch", "The uploaded content does not match the selected file.");
          }
          if (file.archive) { archive = file; continue; }
          const target = join(preparation, file.path);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await link(path, target);
        }
        if (archive) {
          try {
            await unpackConnectionUploadZip({ archive: fileOnDisk(id, archive), destination: preparation,
              maxBytes: manualUploadMaxBytes() - upload.files.filter((file) => !file.archive).reduce((total, file) => total + file.size, 0), maxFileBytes, reserve });
          } catch (error) {
            await rm(preparation, { recursive: true, force: true });
            if (error instanceof ConnectionFileUploadError) throw error;
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOSPC") throw new ConnectionFileUploadError(507, "upload_disk_full", "The server ran out of space while opening the ZIP.");
            if (code === "EIO" || code === "EACCES") throw error;
            await save({ ...upload, state: "invalid", updatedAt: now() });
            throw new ConnectionFileUploadError(422, "upload_zip_invalid", "Choose a ZIP containing one folder and no links.");
          }
        }
        await syncPublishedTree(preparation);
        await checkStillOwned(upload, stillOwned);
        await rename(preparation, publishedDir(id));
        const complete: UploadSet = { ...upload, state: "complete", updatedAt: now() };
        await save(complete);
        await rm(filesDir(id), { force: true, recursive: true });
        if (archive) await rm(fileOnDisk(id, archive), { force: true });
        return project(complete);
      });
    },

    async submit(source: ConnectionUploadOwner, id: string, buildBundle: (directory: string) => string,
      stillOwned: () => Promise<boolean> = async () => true) {
      return locked(async () => {
        const upload = await observe(await requireOwned(source, id));
        if (upload.state === "ready" || upload.state === "opened") return project(upload);
        if (upload.state === "uploading" || upload.state === "invalid") {
          throw new ConnectionFileUploadError(409, "upload_incomplete", "Finish uploading every file before saving the set.");
        }
        await checkStillOwned(upload, stillOwned);
        const uploads = await sourceUploads(source);
        const order = uploads.reduce((next, entry) => Math.max(next, (entry.selectedAt ?? entry.updatedAt) + 1), now());
        const updated: UploadSet = {
          ...upload, runId: undefined, sealed: createCredentialCipherFromEnv().seal(buildBundle(publishedDir(id))),
          selectedAt: order, state: "ready", submittedAt: order, updatedAt: now(),
        };
        await save(updated);
        return project(updated);
      });
    },

    async newest(source: ConnectionUploadOwner) {
      const uploads = await sourceUploads(source);
      const latest = uploads.sort((a, b) => (b.selectedAt ?? b.updatedAt) - (a.selectedAt ?? a.updatedAt))[0];
      if (!latest) return null;
      if (latest.state !== "ready" || !latest.runId) return project(latest);
      return locked(async () => project(await observe(await requireOwned(source, latest.id))));
    },

    async pendingForSource(source: ConnectionUploadOwner): Promise<string | null> {
      const [latest] = await sourceUploads(source);
      return latest?.state === "ready" && !latest.runId ? latest.id : null;
    },

    async bundleForRun(source: ConnectionUploadOwner, runId?: string, selectedId?: string): Promise<string | null> {
      if (selectedId && runId) {
        return locked(async () => {
          const selected = await observe(await requireOwned(source, selectedId));
          if (selected.state !== "ready" || (selected.runId && selected.runId !== runId) || !selected.sealed) {
            throw new ConnectionFileUploadError(409, "upload_not_ready", "This file set is no longer waiting to be read.");
          }
          const bundle = createCredentialCipherFromEnv().open(selected.sealed);
          if (!selected.runId) await save({ ...selected, runId, updatedAt: now() });
          return bundle;
        });
      }
      const uploads = await sourceUploads(source);
      if (uploads.every((upload) => !upload.sealed)) return null;
      return locked(async () => {
        const current = await sourceUploads(source);
        const pinned = runId && current.find((upload) => upload.sealed && (upload.runId === runId || upload.readers?.includes(runId)));
        if (pinned && pinned.sealed) return createCredentialCipherFromEnv().open(pinned.sealed);
        const latest = current[0];
        const settled = latest && await observe(latest);
        if (settled && runId && settled.state === "ready" && (!settled.runId || settled.runId === runId) && settled.sealed) {
          const bundle = createCredentialCipherFromEnv().open(settled.sealed);
          if (!settled.runId) await save({ ...settled, runId, updatedAt: now() });
          return bundle;
        }
        let opened: UploadSet | undefined;
        for (const upload of current) {
          const result = upload.id === settled?.id ? settled : await observe(upload);
          if (result.state !== "opened") continue;
          opened = result;
          break;
        }
        if (opened?.sealed && runId && !opened.readers?.includes(runId)) {
          const live: string[] = [];
          for (const reader of opened.readers ?? []) {
            if ((await runOutcome(source, reader)).state === "running") live.push(reader);
          }
          await save({ ...opened, readers: [...live, runId] });
        } else if (opened?.sealed && !runId && !opened.hasUntrackedReader) {
          await save({ ...opened, hasUntrackedReader: true });
        }
        return opened?.sealed ? createCredentialCipherFromEnv().open(opened.sealed) : null;
      });
    },

    async releaseRun(source: ConnectionUploadOwner, id: string, runId: string) {
      await locked(async () => {
        const upload = await requireOwned(source, id);
        if (upload.state === "ready" && upload.runId === runId) await save({ ...upload, runId: undefined, updatedAt: now() });
      });
    },

    async sweep(sourceExists: (source: ConnectionUploadOwner) => Promise<boolean>, canRemoveReplaced: (source: ConnectionUploadOwner) => Promise<boolean> = async () => false) {
      if ((await ids()).length === 0) return;
      try {
        await locked(async () => {
          for (const id of await ids()) {
            const upload = await read(id);
            const touched = upload?.updatedAt ?? (await stat(folder(id))).mtimeMs;
            const expired = now() - touched > STAGING_RETENTION_MS;
            const abandoned = !upload || upload.state === "uploading" || upload.state === "complete" || upload.state === "invalid";
            const removed = upload && !(await sourceExists(upload));
            const replaced = upload && !upload.hasUntrackedReader && expired && (await sourceUploads(upload)).some((other) =>
              other.state === "opened" && (other.submittedAt ?? 0) > (upload.submittedAt ?? 0)
            ) && await canRemoveReplaced(upload) && (await Promise.all((upload.readers ?? []).map((runId) => runOutcome(upload, runId))))
              .every(({ state }) => state !== "running");
            if (removed || replaced || (abandoned && expired)) {
              await rm(folder(id), { force: true, recursive: true });
            }
          }
        });
      } catch (error) {
        if (!(error instanceof ConnectionFileUploadError && error.code === "upload_busy")) throw error;
      }
    },
  };
}
