// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tryAcquireDirectoryLock } from "./connector-install/directory-lock.ts";
import { manualUploadMaxBytes } from "./manual-upload-limits.ts";
import { createCredentialCipherFromEnv } from "./stores/credential-encryption.ts";

export const CONNECTION_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const STAGING_RETENTION_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID = /^[0-9a-f-]{36}$/;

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
  readonly modified?: number;
}

type UploadState = "uploading" | "complete" | "ready" | "opened" | "wrong_key" | "retry_needed";
export type ConnectionUploadOutcome = "running" | "opened" | "wrong_key" | "retry_needed";

interface UploadSet extends ConnectionUploadOwner {
  readonly id: string;
  readonly files: readonly ConnectionUploadFile[];
  readonly offsets: readonly number[];
  readonly updatedAt: number;
  readonly state: UploadState;
  readonly sealed?: string;
  readonly runId?: string | undefined;
  readonly submittedAt?: number;
}

export function safeConnectionUploadPath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && !/[\\:\p{Cc}]/u.test(path) &&
    path.split("/").every((part) => part.length > 0 && part !== "." && part !== ".." && !part.endsWith(" ") && !part.endsWith("."));
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sameSource(upload: ConnectionUploadOwner, source: ConnectionUploadOwner): boolean {
  return upload.ownerSubjectId === source.ownerSubjectId && upload.connectionId === source.connectionId &&
    upload.connectorId === source.connectorId;
}

function project(upload: UploadSet) {
  return { id: upload.id, state: upload.state, run_id: upload.runId ?? null, files: upload.files.map((file, index) => ({ ...file, offset: upload.offsets[index] ?? 0 })) };
}

export function createConnectionFileUploads(baseDir: string, {
  now = Date.now,
  runOutcome = async (): Promise<ConnectionUploadOutcome> => "running",
}: { now?: () => number; runOutcome?: (source: ConnectionUploadOwner, runId: string) => Promise<ConnectionUploadOutcome> } = {}) {
  const root = join(baseDir, "_connection_uploads");
  const folder = (id: string) => join(root, id);
  const filesDir = (id: string) => join(folder(id), "files");
  const metadata = (id: string) => join(folder(id), "upload.json");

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

  async function save(upload: UploadSet) {
    const temp = join(folder(upload.id), "upload.next.json");
    await writeFile(temp, JSON.stringify(upload), { mode: 0o600, flush: true });
    await rename(temp, metadata(upload.id));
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
    const volume = await statfs(root, { bigint: true });
    let reserved = 0n;
    for (const id of await ids()) {
      const other = await read(id);
      if (!other || other.state !== "uploading") continue;
      reserved += other.files.reduce((sum, file, index) => sum + BigInt(file.size - (other.offsets[index] ?? 0)), 0n);
    }
    if (volume.bavail * volume.bsize < reserved + BigInt(bytes)) {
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
    if (result === "running") return upload;
    const settled = { ...upload, state: result, updatedAt: now() };
    await save(settled);
    return settled;
  }

  return {
    async begin(source: ConnectionUploadOwner, files: readonly ConnectionUploadFile[]) {
      const total = files.reduce((bytes, file) => bytes + file.size, 0);
      const paths = new Set(files.map((file) => file.path.normalize("NFC").toLowerCase()));
      const aliasedDirectories = [...paths].some((path) => {
        const parts = path.split("/");
        return parts.slice(1).some((_, index) => paths.has(parts.slice(0, index + 1).join("/")));
      });
      if (files.length === 0 || paths.size !== files.length || aliasedDirectories || !Number.isSafeInteger(total) || total > manualUploadMaxBytes() ||
        files.some((file) => !safeConnectionUploadPath(file.path) || !Number.isSafeInteger(file.size) || file.size < 0)) {
        throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose files that fit the upload limits and have distinct paths.");
      }
      return locked(async () => {
        await reserve(total);
        const upload: UploadSet = { ...source, files, id: randomUUID(), offsets: files.map(() => 0), state: "uploading", updatedAt: now() };
        await mkdir(filesDir(upload.id), { recursive: true, mode: 0o700 });
        await save(upload);
        return project(upload);
      });
    },

    async status(source: ConnectionUploadOwner, id: string) {
      const upload = await requireOwned(source, id);
      if (upload.state !== "ready" || !upload.runId) return project(upload);
      return locked(async () => project(await observe(await requireOwned(source, id))));
    },

    async append(source: ConnectionUploadOwner, id: string, index: number, offset: number, body: AsyncIterable<Uint8Array>) {
      return locked(async () => {
        const upload = await requireOwned(source, id);
        const file = upload.files[index];
        if (!Number.isSafeInteger(index) || index < 0 || !file || upload.state !== "uploading") {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "This file is no longer accepting uploads.");
        }
        if (offset !== upload.offsets[index]) {
          throw new ConnectionFileUploadError(409, "upload_offset_mismatch", "The upload has moved on. Read its current progress and continue.");
        }
        const path = join(filesDir(id), file.path);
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
        } finally {
          await handle.close();
        }
        const offsets = upload.offsets.with(index, offset + received);
        const updated = { ...upload, offsets, updatedAt: now() };
        await save(updated);
        return project(updated);
      });
    },

    async complete(source: ConnectionUploadOwner, id: string) {
      return locked(async () => {
        const upload = await requireOwned(source, id);
        if (upload.state !== "uploading") return project(upload);
        for (const [index, file] of upload.files.entries()) {
          if (upload.offsets[index] !== file.size) {
            throw new ConnectionFileUploadError(409, "upload_incomplete", "Finish uploading every file before saving the set.");
          }
          const path = join(filesDir(id), file.path);
          if (file.size === 0) {
            await mkdir(dirname(path), { recursive: true, mode: 0o700 });
            await writeFile(path, "", { flag: "a", mode: 0o600 });
          }
          if ((await stat(path)).size !== file.size) {
            throw new ConnectionFileUploadError(409, "upload_file_missing", "Part of this upload is missing. Start a new upload.");
          }
        }
        const complete: UploadSet = { ...upload, state: "complete", updatedAt: now() };
        await save(complete);
        return project(complete);
      });
    },

    async submit(source: ConnectionUploadOwner, id: string, buildBundle: (directory: string) => string) {
      return locked(async () => {
        const upload = await observe(await requireOwned(source, id));
        if (upload.state === "ready" || upload.state === "opened") return project(upload);
        if (upload.state === "uploading") {
          throw new ConnectionFileUploadError(409, "upload_incomplete", "Finish uploading every file before saving the set.");
        }
        const updated: UploadSet = {
          ...upload, runId: undefined, sealed: createCredentialCipherFromEnv().seal(buildBundle(filesDir(id))),
          state: "ready", submittedAt: now(), updatedAt: now(),
        };
        await save(updated);
        return project(updated);
      });
    },

    async newest(source: ConnectionUploadOwner) {
      const uploads = await sourceUploads(source);
      const latest = uploads.sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (!latest) return null;
      if (latest.state !== "ready" || !latest.runId) return project(latest);
      return locked(async () => project(await observe(await requireOwned(source, latest.id))));
    },

    async bundleForRun(source: ConnectionUploadOwner, runId?: string): Promise<string | null> {
      const uploads = await sourceUploads(source);
      if (uploads.every((upload) => !upload.sealed)) return null;
      return locked(async () => {
        const current = await sourceUploads(source);
        const latest = current[0];
        const settled = latest && await observe(latest);
        if (settled && runId && settled.state === "ready" && (!settled.runId || settled.runId === runId) && settled.sealed) {
          const bundle = createCredentialCipherFromEnv().open(settled.sealed);
          if (!settled.runId) await save({ ...settled, runId, updatedAt: now() });
          return bundle;
        }
        const opened = settled?.state === "opened" ? settled : current.find(({ state }) => state === "opened");
        return opened?.sealed ? createCredentialCipherFromEnv().open(opened.sealed) : null;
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
            const abandoned = !upload || upload.state === "uploading" || upload.state === "complete";
            const removed = upload && !(await sourceExists(upload));
            const replaced = upload && expired && (await sourceUploads(upload)).some((other) =>
              other.state === "opened" && (other.submittedAt ?? 0) > (upload.submittedAt ?? 0)
            ) && await canRemoveReplaced(upload);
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
