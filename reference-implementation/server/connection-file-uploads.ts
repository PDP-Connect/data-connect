// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { tryAcquireDirectoryLock } from "./connector-install/directory-lock.ts";
import { validConnectionUploadTree } from "./connection-upload-path.ts";
import { unpackConnectionUploadZip } from "./connection-upload-zip.ts";
import { CONNECTION_UPLOAD_MAX_FILES, manualUploadMaxBytes } from "./manual-upload-limits.ts";
import { createCredentialCipherFromEnv } from "./stores/credential-encryption.ts";

export const CONNECTION_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const DATABASE_HEADROOM = 1024n * 1024n * 1024n;
const STAGING_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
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

/**
 * Life of a file set
 *
 * The owner starts a transfer. A part advances its saved offset only after the
 * bytes and their directory entries are durable. After a restart the owner
 * continues at that offset; an expired or discarded transfer is swept.
 *
 * Completion verifies the content and publishes an immutable directory before
 * writing the receipt. A restart before that write rebuilds the directory.
 * A restart after it can clean the staging bytes without touching publication.
 * The owner can save corrected details against the same directory.
 *
 * An owner sync claims the ready set by run id. An abandoned claim from a
 * prior boot and a failed launch with a release receipt are free to retry.
 * A file refusal keeps the bytes for corrected details; another failed sync
 * keeps the same details for a retry. A successful sync without a refusal
 * puts the set in use. The claim's durable sequence orders delayed results.
 * A later refusal lets the owner correct the details on the same bytes.
 * Correction keeps the set's place in history and waits for its live readers.
 *
 * Syncs pin their files until they end. A set once in use stays available
 * until its owner removes it or disconnects the source. Sets never used
 * expire after seven days without a change. Expiry uses the boot's monotonic
 * clock. On restart, if elapsed time is uncertain, a fresh grace period
 * starts. No cleanup removes an active reader's directory.
 */
type UploadState = "uploading" | "complete" | "ready" | "opened" | "wrong_key" | "retry_needed" | "invalid";
export type ConnectionUploadOutcome =
  | { readonly state: "running" | "unclaimed" | "wrong_key" | "retry_needed" }
  | { readonly state: "succeeded"; readonly recordsCopied?: number; readonly completedAt?: number };

interface UploadSet extends ConnectionUploadOwner {
  readonly id: string;
  readonly files: readonly ConnectionUploadFile[];
  readonly offsets: readonly number[];
  readonly updatedAt: number;
  readonly selectedSequence?: number;
  readonly claimSequence?: number;
  readonly useSequence?: number;
  readonly idleEpoch?: string;
  readonly touchedTick?: number;
  readonly state: UploadState;
  readonly sealed?: string;
  readonly runId?: string | undefined;
  readonly submittedAt?: number;
  readonly publishedBytes?: number;
  readonly finishedAt?: number | undefined;
  readonly runEpoch?: string | undefined;
  readonly expansionBytes?: number | undefined;
  readonly recordsCopied?: number;
  readonly readers?: readonly string[];
  readonly hasUntrackedReader?: true;
  readonly readerEpochs?: Readonly<Record<string, string>>;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sameSource(upload: ConnectionUploadOwner, source: ConnectionUploadOwner): boolean {
  return upload.ownerSubjectId === source.ownerSubjectId && upload.connectionId === source.connectionId &&
    upload.connectorId === source.connectorId;
}

function project(upload: UploadSet) {
  return { id: upload.id, state: upload.state, run_id: upload.runId ?? null, records_copied: upload.recordsCopied, finished_at: upload.finishedAt,
    saved_at: upload.submittedAt ?? upload.updatedAt,
    primary_name: upload.files.find((file) => !file.archive && !file.path.includes("/"))?.path,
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
  elapsed = () => Number(process.hrtime.bigint() / 1_000_000n),
  bootEpoch = () => "test",
  headroom = DATABASE_HEADROOM,
  runOutcome = async (): Promise<ConnectionUploadOutcome> => ({ state: "running" }),
  runIsLive = async (source, id, epoch) => (await runOutcome(source, id, epoch)).state === "running",
  freeBytes = async (path: string) => {
    const volume = await statfs(path, { bigint: true });
    return volume.bavail * volume.bsize;
  },
}: { now?: () => number; runOutcome?: (source: ConnectionUploadOwner, runId: string, epoch?: string) => Promise<ConnectionUploadOutcome>;
  bootEpoch?: () => string; elapsed?: () => number; headroom?: bigint;
  runIsLive?: (source: ConnectionUploadOwner, runId: string, epoch?: string) => Promise<boolean>;
  freeBytes?: (path: string) => Promise<bigint> } = {}) {
  const root = join(baseDir, "_connection_uploads");
  const sequenceFile = join(root, "sequence");
  const folder = (id: string) => join(root, id);
  const filesDir = (id: string) => join(folder(id), "files");
  const publishedDir = (id: string) => join(folder(id), "published");
  const metadata = (id: string) => join(folder(id), "upload.json");
  const releasedClaim = (id: string, runId: string) => join(folder(id), `released-${createHash("sha256").update(runId).digest("hex")}`);
  const fileOnDisk = (id: string, file: ConnectionUploadFile) => file.archive ? join(folder(id), "folder.zip") : join(filesDir(id), file.path);

  async function locked<T>(name: string, work: () => Promise<T>): Promise<T> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const lock = tryAcquireDirectoryLock(root, name);
    if (!lock) throw new ConnectionFileUploadError(409, "upload_busy", "Another upload is writing. Try again.");
    try {
      return await work();
    } finally {
      lock.release();
    }
  }

  function touch() {
    return { updatedAt: now(), idleEpoch: bootEpoch(), touchedTick: elapsed() };
  }

  async function nextSequence() {
    for (let attempts = 0; ; attempts++) {
      try {
        return await locked("receipt-order", async () => {
          const raw = await readFile(sequenceFile, "utf8").catch((error: unknown) => {
            if (missing(error)) return "0";
            throw error;
          });
          const sequence = Number(raw) + 1;
          if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Invalid file receipt sequence");
          const next = `${sequenceFile}.next`;
          await writeFile(next, String(sequence), { flush: true, mode: 0o600 });
          await rename(next, sequenceFile);
          await syncDirectory(root);
          return sequence;
        });
      } catch (error) {
        if (!busy(error) || attempts >= 8) throw error;
        await pause(15 * (attempts + 1));
      }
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

  async function lockUpload<T>(id: string, work: () => Promise<T>, waitForReceipt = false): Promise<T> {
    if (!UPLOAD_ID.test(id)) throw new ConnectionFileUploadError(404, "upload_not_found", "This upload was not found for this source.");
    for (let attempts = 0; ; attempts++) {
      try { return await locked(`set-${id}`, work); }
      catch (error) {
        if (!waitForReceipt || !busy(error) || attempts >= 8) throw error;
        await pause(15 * (attempts + 1));
      }
    }
  }

  async function lockOwned<T>(source: ConnectionUploadOwner, id: string, work: () => Promise<T>): Promise<T> {
    await requireOwned(source, id);
    return lockUpload(id, work);
  }

  async function clearStaging(id: string) {
    await rm(filesDir(id), { force: true, recursive: true });
    await rm(join(folder(id), "folder.zip"), { force: true });
    await rm(join(folder(id), "publishing"), { force: true, recursive: true });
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

  async function reserve(bytes: number, except?: string) {
    let reserved = 0n;
    for (const id of await ids()) {
      if (id === except) continue;
      const other = await read(id);
      if (!other || other.state !== "uploading") continue;
      reserved += BigInt(other.expansionBytes ?? 0);
      reserved += other.files.reduce((sum, file, index) => sum + BigInt(file.size - (other.offsets[index] ?? 0)), 0n);
    }
    if (await freeBytes(root) < headroom + reserved + BigInt(bytes)) {
      throw new ConnectionFileUploadError(507, "upload_disk_full", "There is not enough free space to save these files.");
    }
  }

  async function sourceUploads(source: ConnectionUploadOwner): Promise<UploadSet[]> {
    const uploads: UploadSet[] = [];
    for (const id of await ids()) {
      const upload = await read(id);
      if (upload && sameSource(upload, source)) uploads.push(upload);
    }
    return uploads.sort((a, b) => (b.selectedSequence ?? 0) - (a.selectedSequence ?? 0) || b.id.localeCompare(a.id));
  }

  async function observe(upload: UploadSet): Promise<UploadSet> {
    if (upload.readers?.length) {
      const observed = await reconcileReaders(upload);
      if (observed.readers.length !== upload.readers.length) await save(observed);
      upload = observed;
    }
    if (upload.state !== "ready" || !upload.runId) return upload;
    const result = await runOutcome(upload, upload.runId, upload.runEpoch);
    const marker = releasedClaim(upload.id, upload.runId);
    const released = await stat(marker).then(() => true, (error: unknown) => {
      if (!missing(error)) throw error;
      return false;
    });
    if (result.state === "running" && !released) return upload;
    let settled: UploadSet;
    if (result.state === "running" || result.state === "unclaimed") {
      settled = { ...upload, runId: undefined, runEpoch: undefined, ...touch() };
    } else if (result.state === "succeeded") {
      const finishedAt = result.completedAt ?? now();
      settled = { ...upload, state: "opened", useSequence: upload.useSequence ?? upload.claimSequence ?? await nextSequence(), finishedAt,
        ...touch(), ...(result.recordsCopied !== undefined && { recordsCopied: result.recordsCopied }) };
    } else {
      settled = { ...upload, state: result.state, ...touch() };
    }
    await save(settled);
    if (released) await rm(marker, { force: true });
    return settled;
  }

  function wasUsed(upload: UploadSet) {
    return upload.useSequence !== undefined || upload.state === "opened";
  }

  function history(uploads: readonly UploadSet[]) {
    return uploads.filter(wasUsed)
      .sort((a, b) => (b.useSequence ?? 0) - (a.useSequence ?? 0) || b.id.localeCompare(a.id));
  }

  function busy(error: unknown) {
    return error instanceof ConnectionFileUploadError && error.code === "upload_busy";
  }

  async function observeClaims(source: ConnectionUploadOwner) {
    const uploads = await sourceUploads(source);
    return Promise.all(uploads.map(async (upload) => {
      if (!upload.readers?.length && (upload.state !== "ready" || !upload.runId)) return upload;
      try { return await lockUpload(upload.id, async () => observe(await requireOwned(source, upload.id))); }
      catch (error) {
        if (busy(error)) return upload;
        if (error instanceof ConnectionFileUploadError && error.code === "upload_not_found") return null;
        throw error;
      }
    })).then((observed) => observed.filter((upload) => upload !== null));
  }

  async function storedBytes(upload: UploadSet): Promise<number> {
    if (upload.publishedBytes !== undefined) return upload.publishedBytes;
    if (upload.state === "uploading" || upload.state === "invalid") {
      // Include partially written bytes after an interrupted part.
      const sizes = await Promise.all(upload.files.map((file) => stat(fileOnDisk(upload.id, file)).then(
        (entry) => entry.size,
        (error: unknown) => { if (missing(error)) return 0; throw error; }
      )));
      return sizes.reduce((total, size) => total + size, 0);
    }
    async function measure(path: string): Promise<number> {
      try {
        const entries = await readdir(path, { withFileTypes: true });
        let bytes = 0;
        for (const entry of entries) {
          const full = join(path, entry.name);
          bytes += entry.isDirectory() ? await measure(full) : (await stat(full)).size;
        }
        return bytes;
      } catch (error) {
        if (missing(error)) return 0;
        throw error;
      }
    }
    return measure(publishedDir(upload.id));
  }

  async function reconcileReaders(upload: UploadSet) {
    const readers: string[] = [];
    let refused = false;
    for (const reader of upload.readers ?? []) {
      const epoch = upload.readerEpochs?.[reader];
      if (await runIsLive(upload, reader, epoch)) {
        readers.push(reader);
      } else if (upload.state === "opened" && !refused) {
        refused = (await runOutcome(upload, reader, epoch)).state === "wrong_key";
      }
    }
    const readerEpochs = Object.fromEntries(readers.map((reader) => [reader, upload.readerEpochs?.[reader] ?? ""]));
    return { ...upload, readers, readerEpochs,
      ...(refused && { state: "wrong_key" as const, useSequence: upload.useSequence ?? 0, finishedAt: undefined }) };
  }

  return {
    async begin(source: ConnectionUploadOwner, files: readonly ConnectionUploadFile[]) {
      const total = files.reduce((bytes, file) => bytes + file.size, 0);
      if (files.length === 0 || files.length > CONNECTION_UPLOAD_MAX_FILES || !validConnectionUploadTree(files.map((file) => file.path)) ||
        files.filter((file) => file.archive).length > 1 || !Number.isSafeInteger(total) || total > manualUploadMaxBytes() ||
        files.some((file) => !SHA256.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0)) {
        throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose files that fit the upload limits and have distinct paths.");
      }
      return locked("disk-reservation", async () => {
        await reserve(total);
        const selectedSequence = await nextSequence();
        const upload: UploadSet = { ...source, files, id: randomUUID(), offsets: files.map(() => 0), selectedSequence, state: "uploading", ...touch() };
        return lockUpload(upload.id, async () => {
          await mkdir(filesDir(upload.id), { recursive: true, mode: 0o700 });
          await save(upload);
          await syncDirectory(root);
          return project(upload);
        });
      });
    },

    async status(source: ConnectionUploadOwner, id: string) {
      const upload = await requireOwned(source, id);
      if (!upload.readers?.length && (upload.state !== "ready" || !upload.runId)) return project(upload);
      try { return await lockUpload(id, async () => project(await observe(await requireOwned(source, id)))); }
      catch (error) {
        if (busy(error)) return project(upload);
        throw error;
      }
    },

    async append(source: ConnectionUploadOwner, id: string, index: number, offset: number, body: AsyncIterable<Uint8Array>,
      stillOwned: () => Promise<boolean> = async () => true) {
      return lockOwned(source, id, async () => {
        const upload = await requireOwned(source, id);
        const file = upload.files[index];
        if (!Number.isSafeInteger(index) || index < 0 || !file || upload.state !== "uploading") {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "This file is no longer accepting uploads.");
        }
        if (offset !== upload.offsets[index]) {
          throw new ConnectionFileUploadError(409, "upload_offset_mismatch", "The upload has moved on. Read its current progress and continue.");
        }
        if (await freeBytes(root) < headroom + BigInt(Math.min(CONNECTION_UPLOAD_CHUNK_BYTES, file.size - offset))) throw new ConnectionFileUploadError(507, "upload_disk_full", "The server has no space left for this upload.");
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
          // An interrupted part still touched the upload. Leave its offset
          // unchanged so the next request rewrites the unacknowledged bytes.
          if (received > 0) await save({ ...upload, ...touch() });
          throw error;
        } finally {
          await handle.close();
        }
        for (let parent = dirname(path); parent !== folder(id); parent = dirname(parent)) await syncDirectory(parent);
        await syncDirectory(folder(id));
        await checkStillOwned(upload, stillOwned);
        const offsets = upload.offsets.with(index, offset + received);
        const updated = { ...upload, offsets, ...touch() };
        await save(updated);
        return project(updated);
      });
    },

    async complete(source: ConnectionUploadOwner, id: string, stillOwned: () => Promise<boolean> = async () => true, maxFileBytes?: number) {
      return lockOwned(source, id, async () => {
        const upload = await requireOwned(source, id);
        if (upload.state === "invalid") throw new ConnectionFileUploadError(422, "upload_content_mismatch", "Select the files again to start a new transfer.");
        if (upload.state !== "uploading") {
          await clearStaging(id);
          return project(upload);
        }
        const preparation = join(folder(id), "publishing");
        // An interruption before the metadata switch leaves no reader with this path.
        await rm(preparation, { force: true, recursive: true });
        await rm(publishedDir(id), { force: true, recursive: true });
        await mkdir(preparation, { mode: 0o700 });
        let archive: ConnectionUploadFile | undefined;
        let publishedBytes = 0;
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
            await save({ ...upload, state: "invalid", ...touch() });
            throw new ConnectionFileUploadError(422, "upload_content_mismatch", "The uploaded content does not match the selected file.");
          }
          if (file.archive) { archive = file; continue; }
          publishedBytes += file.size;
          const target = join(preparation, file.path);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await link(path, target);
        }
        if (archive) {
          try {
            await unpackConnectionUploadZip({ archive: fileOnDisk(id, archive), destination: preparation,
              maxBytes: manualUploadMaxBytes() - upload.files.filter((file) => !file.archive).reduce((total, file) => total + file.size, 0), maxFileBytes,
              reserve: (bytes) => locked("disk-reservation", async () => {
                await reserve(bytes, id);
                publishedBytes += bytes;
                await save({ ...upload, expansionBytes: bytes });
              }),
            });
          } catch (error) {
            await rm(preparation, { recursive: true, force: true });
            await save({ ...upload, expansionBytes: undefined });
            if (error instanceof ConnectionFileUploadError) throw error;
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOSPC") throw new ConnectionFileUploadError(507, "upload_disk_full", "The server ran out of space while opening the ZIP.");
            if (code === "EIO" || code === "EACCES") throw error;
            await save({ ...upload, state: "invalid", ...touch() });
            throw new ConnectionFileUploadError(422, "upload_zip_invalid", "Choose a ZIP containing one folder and no links.");
          }
        }
        await syncPublishedTree(preparation);
        await checkStillOwned(upload, stillOwned);
        await rename(preparation, publishedDir(id));
        const complete: UploadSet = { ...upload, expansionBytes: undefined, state: "complete", publishedBytes, ...touch() };
        await save(complete);
        await clearStaging(id);
        return project(complete);
      });
    },

    async submit(source: ConnectionUploadOwner, id: string, buildBundle: (directory: string) => string,
      stillOwned: () => Promise<boolean> = async () => true) {
      return lockOwned(source, id, async () => {
        const upload = await observe(await requireOwned(source, id));
        if (upload.state === "ready" || upload.state === "opened") return project(upload);
        if (upload.state === "uploading" || upload.state === "invalid") {
          throw new ConnectionFileUploadError(409, "upload_incomplete", "Finish uploading every file before saving the set.");
        }
        if (upload.readers?.length) throw new ConnectionFileUploadError(409, "upload_in_use", "Wait for the sync using these files to finish before changing their details.");
        await checkStillOwned(upload, stillOwned);
        const updated: UploadSet = {
          ...upload, runId: undefined, runEpoch: undefined, sealed: createCredentialCipherFromEnv().seal(buildBundle(publishedDir(id))),
          ...(!wasUsed(upload) && { selectedSequence: await nextSequence() }),
          state: "ready", submittedAt: upload.submittedAt ?? now(), ...touch(),
        };
        await save(updated);
        return project(updated);
      });
    },

    async snapshot(source: ConnectionUploadOwner) {
      const uploads = await observeClaims(source);
      const [newest] = uploads;
      const [current, ...earlier] = history(uploads);
      const active = newest && wasUsed(newest) ? current : newest;
      const projects = await Promise.all(uploads.map(async (upload) => ({ ...project(upload), stored_bytes: await storedBytes(upload) })));
      const byId = new Map(projects.map((receipt) => [receipt.id, receipt]));
      return {
        upload: active ? byId.get(active.id) ?? null : null,
        current: current ? byId.get(current.id) ?? null : null,
        earlier: earlier.map((entry) => byId.get(entry.id)!),
        stored_bytes: projects.reduce((total, receipt) => total + receipt.stored_bytes, 0),
      };
    },

    async pendingForSource(source: ConnectionUploadOwner): Promise<string | null> {
      const uploads = await observeClaims(source);
      const pending = uploads.find((upload) => upload.submittedAt !== undefined);
      return pending?.state === "ready" && !pending.runId ? pending.id : null;
    },

    async activate(source: ConnectionUploadOwner, id: string) {
      await observeClaims(source);
      return lockOwned(source, id, async () => {
        const upload = await requireOwned(source, id);
        if (!wasUsed(upload)) throw new ConnectionFileUploadError(409, "upload_not_earlier", "These files have not been in use.");
        const useSequence = await nextSequence();
        const restored: UploadSet = { ...upload, useSequence, selectedSequence: useSequence, ...touch(), finishedAt: undefined };
        await save(restored);
        return project(restored);
      });
    },

    async retry(source: ConnectionUploadOwner, id: string) {
      return lockOwned(source, id, async () => {
        const upload = await observe(await requireOwned(source, id));
        if (upload.state !== "retry_needed" || !upload.sealed) {
          throw new ConnectionFileUploadError(409, "upload_not_retryable", "These files are no longer waiting for a retry.");
        }
        const ready: UploadSet = { ...upload, state: "ready", runId: undefined, runEpoch: undefined, ...touch() };
        await save(ready);
        return project(ready);
      });
    },

    async discard(source: ConnectionUploadOwner, id: string) {
      await observeClaims(source);
      return lockOwned(source, id, async () => {
        const upload = await observe(await requireOwned(source, id));
        const [current] = history(await sourceUploads(source));
        if (current?.id === id || upload.readers?.length || upload.hasUntrackedReader || (upload.state === "ready" && upload.runId)) {
          throw new ConnectionFileUploadError(409, "upload_in_use", "These files are in use.");
        }
        await rm(folder(id), { force: true, recursive: true });
        await syncDirectory(root);
        return { discarded: true };
      });
    },

    async bundleForRun(source: ConnectionUploadOwner, runId?: string, selectedId?: string): Promise<string | null> {
      if (selectedId && runId) {
        return lockUpload(selectedId, async () => {
          const selected = await observe(await requireOwned(source, selectedId));
          if (selected.state !== "ready" || (selected.runId && selected.runId !== runId) || !selected.sealed) {
            throw new ConnectionFileUploadError(409, "upload_not_ready", "This file set is no longer waiting to be read.");
          }
          const bundle = createCredentialCipherFromEnv().open(selected.sealed);
          if (!selected.runId) await save({ ...selected, runId, runEpoch: bootEpoch(), claimSequence: await nextSequence(), ...touch() });
          return bundle;
        }, true);
      }

      const uploads = await observeClaims(source);
      const pinned = runId && uploads.find((upload) => upload.sealed && (upload.runId === runId || upload.readers?.includes(runId)));
      if (pinned && pinned.sealed) return createCredentialCipherFromEnv().open(pinned.sealed);
      const [current] = history(uploads);
      if (!current?.sealed) return null;
      if (!runId) return createCredentialCipherFromEnv().open(current.sealed);

      return lockUpload(current.id, async () => {
        const opened = await observe(await requireOwned(source, current.id));
        if (!opened.sealed) return null;
        if (opened.state === "ready" && !opened.runId) {
          await save({ ...opened, runId, runEpoch: bootEpoch(), ...touch() });
        } else {
          await save({ ...opened, readers: [...(opened.readers ?? []), runId], readerEpochs: { ...opened.readerEpochs, [runId]: bootEpoch() } });
        }
        return createCredentialCipherFromEnv().open(opened.sealed);
      }, true);
    },

    async releaseRun(source: ConnectionUploadOwner, id: string, runId: string) {
      const upload = await requireOwned(source, id);
      if (upload.state !== "ready" || upload.runId !== runId) return;
      // The receipt poll can hold the set lock. A run-specific release file
      // records the failed launch without waiting or touching a newer claim.
      await writeFile(releasedClaim(id, runId), "", { flush: true, mode: 0o600 });
      await syncDirectory(folder(id));
    },

    async sweep(sourceExists: (source: ConnectionUploadOwner) => Promise<boolean>, sourceIdle: (source: ConnectionUploadOwner) => Promise<boolean> = async () => true) {
      for (const id of await ids()) {
        try {
          await lockUpload(id, async () => {
            const receipt = await read(id);
            if (!receipt) {
              // Creation holds this same lock until it publishes its receipt.
              await rm(folder(id), { force: true, recursive: true });
              return;
            }
            const upload = await observe(receipt);
            const removed = !(await sourceExists(upload));
            const mayExpire = !wasUsed(upload);
            const resetIdle = mayExpire && (upload.idleEpoch !== bootEpoch() || upload.touchedTick === undefined || elapsed() < upload.touchedTick);
            const expired = mayExpire && !resetIdle && elapsed() - (upload.touchedTick ?? elapsed()) >= STAGING_RETENTION_MS;
            const live = upload.hasUntrackedReader || upload.readers?.length || (upload.state === "ready" && upload.runId);
            if ((removed || expired) && !live && await sourceIdle(upload)) {
              await rm(folder(id), { force: true, recursive: true });
              return;
            }
            if (resetIdle) await save({ ...upload, idleEpoch: bootEpoch(), touchedTick: elapsed() });
            if (upload.state !== "uploading" && upload.state !== "invalid") await clearStaging(id);
          });
        } catch (error) {
          if (!busy(error)) throw error;
        }
      }
    },
  };
}
