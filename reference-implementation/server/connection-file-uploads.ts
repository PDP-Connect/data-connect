// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { copyFile, link, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { tryAcquireDirectoryLock } from "./connector-install/directory-lock.ts";
import { ConnectionFileUploadError } from "./connection-upload-error.ts";
import { digestUploadFile, measureUploadTree, removeUploadTree, syncUploadDirectory, syncUploadParents, uploadPathMissing } from "./connection-upload-filesystem.ts";
import { FOLDER_MANIFEST_BYTES, type FolderFile, type FolderProgress, changedLargeFolderFiles, omitFolderMembers, readManifestPage, readUploadPart, removeOmittedFolderFiles, saveFolderManifestPage, writeFolderPart } from "./connection-upload-folder.ts";
import { safeConnectionUploadPath, validConnectionUploadTree } from "./connection-upload-path.ts";
import { unpackConnectionUploadZip } from "./connection-upload-zip.ts";
import { clearZipPathIndex } from "./connection-upload-zip-index.ts";
import { CONNECTION_UPLOAD_CHUNK_BYTES, CONNECTION_UPLOAD_MANIFEST_FILES, CONNECTION_UPLOAD_MAX_FILES, LEGACY_CONNECTION_UPLOAD_MAX_FILES, connectionUploadFileCountMessage, connectionUploadFileSizeMessage, manualUploadMaxBytes } from "./manual-upload-limits.ts";
import { createCredentialCipherFromEnv } from "./stores/credential-encryption.ts";

export { CONNECTION_UPLOAD_CHUNK_BYTES, ConnectionFileUploadError };
const DATABASE_HEADROOM = 1024n * 1024n * 1024n;
const STAGING_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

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
  | { readonly state: "accepted"; readonly recordsCopied?: number; readonly completedAt?: number };

interface UploadSet extends ConnectionUploadOwner {
  readonly id: string;
  readonly files: readonly ConnectionUploadFile[];
  readonly offsets: readonly number[];
  readonly folder?: FolderProgress;
  readonly updatedAt: number;
  readonly selectedSequence?: number;
  readonly claimSequence?: number;
  readonly useSequence?: number;
  readonly idleEpoch?: string;
  readonly touchedTick?: number;
  readonly state: UploadState;
  readonly sealed?: string;
  readonly backupId?: string;
  readonly runId?: string | undefined;
  readonly submittedAt?: number;
  readonly publishedBytes?: number;
  readonly finishedAt?: number | undefined;
  readonly runEpoch?: string | undefined;
  readonly expansionBytes?: number | undefined;
  readonly oversizedArchiveFiles?: number;
  readonly preparingCopy?: true;
  readonly refusal?: { readonly status: number; readonly code: string; readonly message: string };
  readonly recordsCopied?: number;
  readonly readers?: readonly string[];
  readonly hasUntrackedReader?: true;
  readonly readerEpochs?: Readonly<Record<string, string>>;
}

function sameSource(upload: ConnectionUploadOwner, source: ConnectionUploadOwner): boolean {
  return upload.ownerSubjectId === source.ownerSubjectId && upload.connectionId === source.connectionId &&
    upload.connectorId === source.connectorId;
}

function project(upload: UploadSet) {
  const folder = upload.folder;
  const oversized = folder?.oversized_at_selection ?? upload.oversizedArchiveFiles ?? 0;
  const skipped = (folder?.omitted?.length ?? 0) + (folder?.unreadable_at_selection ?? 0) + oversized;
  return { id: upload.id, state: upload.state, run_id: upload.runId ?? null, records_copied: upload.recordsCopied, finished_at: upload.finishedAt,
    saved_at: upload.submittedAt ?? upload.updatedAt,
    primary_name: folder?.primary_name ?? upload.files.find((file) => !file.archive && !file.path.includes("/"))?.path,
    ...(upload.backupId && { backup_id: upload.backupId }),
    ...(skipped > 0 && { skipped_files: skipped }),
    ...(oversized > 0 && { oversized_files: oversized }),
    files: upload.files.map((file, index) => ({ ...file, offset: upload.offsets[index] ?? 0 })),
    ...((folder && upload.files.length > 0 || upload.sealed && upload.submittedAt === undefined) && { reused_primary: true }),
    ...(folder && { folder: { file_count: folder.file_count, total_bytes: folder.total_bytes, manifest_index: folder.manifest_index,
      manifest_digest: folder.manifest_digest, index: folder.index, offset: folder.offset, received_bytes: folder.received_bytes,
      verify_large_files: folder.verify_large_files, omitted: folder.omitted, omitted_bytes: folder.omitted_bytes } }) };
}

export function createConnectionFileUploads(baseDir: string, {
  now = Date.now,
  elapsed = () => Number(process.hrtime.bigint() / 1_000_000n),
  bootEpoch = () => "test",
  headroom = DATABASE_HEADROOM,
  linkUploadFile = link,
  copyUploadFile = copyFile,
  runOutcome = async (): Promise<ConnectionUploadOutcome> => ({ state: "running" }),
  runIsLive = async (source, id, epoch) => (await runOutcome(source, id, epoch)).state === "running",
  freeBytes = async (path: string) => {
    const volume = await statfs(path, { bigint: true });
    return volume.bavail * volume.bsize;
  },
}: { now?: () => number; runOutcome?: (source: ConnectionUploadOwner, runId: string, epoch?: string) => Promise<ConnectionUploadOutcome>;
  bootEpoch?: () => string; elapsed?: () => number; headroom?: bigint;
  runIsLive?: (source: ConnectionUploadOwner, runId: string, epoch?: string) => Promise<boolean>;
  linkUploadFile?: typeof link;
  copyUploadFile?: typeof copyFile;
  freeBytes?: (path: string) => Promise<bigint> } = {}) {
  const root = join(baseDir, "_connection_uploads");
  const sequenceFile = join(root, "sequence");
  const folder = (id: string) => join(root, id);
  const filesDir = (id: string) => join(folder(id), "files");
  const manifestDir = (id: string) => join(folder(id), "manifest");
  const publishedDir = (id: string) => join(folder(id), "published");
  const metadata = (id: string) => join(folder(id), "upload.json");
  const releasedClaim = (id: string, runId: string) => join(folder(id), `released-${createHash("sha256").update(runId).digest("hex")}`);
  const fileOnDisk = (id: string, file: ConnectionUploadFile) => file.archive ? join(folder(id), "folder.zip") : join(filesDir(id), file.path);

  async function locked<T>(name: string, work: () => Promise<T>, waitForLock = false): Promise<T> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    for (let attempts = 0; ; attempts++) {
      const lock = tryAcquireDirectoryLock(root, name);
      if (lock) {
        try { return await work(); }
        finally { lock.release(); }
      }
      if (!waitForLock || attempts >= 8) throw new ConnectionFileUploadError(409, "upload_busy", "Another upload is writing. Try again.");
      await pause(15 * (attempts + 1));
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
            if (uploadPathMissing(error)) return "0";
            throw error;
          });
          const sequence = Number(raw) + 1;
          if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Invalid file receipt sequence");
          const next = `${sequenceFile}.next`;
          await writeFile(next, String(sequence), { flush: true, mode: 0o600 });
          await rename(next, sequenceFile);
          await syncUploadDirectory(root);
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
      if (uploadPathMissing(error)) return null;
      throw error;
    }
  }

  async function lockUpload<T>(id: string, work: () => Promise<T>, waitForReceipt = false): Promise<T> {
    if (!UPLOAD_ID.test(id)) throw new ConnectionFileUploadError(404, "upload_not_found", "This upload was not found for this source.");
    return locked(`set-${id}`, work, waitForReceipt);
  }

  async function lockOwned<T>(source: ConnectionUploadOwner, id: string, work: () => Promise<T>): Promise<T> {
    await requireOwned(source, id);
    return lockUpload(id, work);
  }

  async function clearStaging(id: string) {
    await removeUploadTree(filesDir(id));
    await removeUploadTree(manifestDir(id));
    await rm(join(folder(id), "folder.zip"), { force: true });
    await clearZipPathIndex(folder(id));
    await removeUploadTree(join(folder(id), "publishing"));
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
    await removeUploadTree(folder(upload.id));
    throw new ConnectionFileUploadError(404, "upload_source_not_found", "This source is unavailable for uploads.");
  }

  async function save(upload: UploadSet) {
    const temp = join(folder(upload.id), "upload.next.json");
    await writeFile(temp, JSON.stringify(upload), { mode: 0o600, flush: true });
    await rename(temp, metadata(upload.id));
    await syncUploadDirectory(folder(upload.id));
  }

  async function ids(): Promise<string[]> {
    try {
      return (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && UPLOAD_ID.test(entry.name)).map((entry) => entry.name);
    } catch (error) {
      if (uploadPathMissing(error)) return [];
      throw error;
    }
  }

  function diskFull(bytes: number) {
    return new ConnectionFileUploadError(507, "upload_disk_full",
      "Your server doesn’t have enough free space for these files.", { bytes_needed: bytes });
  }

  async function reserve(bytes: number, except?: string) {
    let reserved = 0n;
    for (const id of await ids()) {
      if (id === except) continue;
      const other = await read(id);
      if (!other || other.state !== "uploading") continue;
      reserved += BigInt(other.expansionBytes ?? 0);
      reserved += other.folder
        ? BigInt(other.folder.total_bytes - (other.folder.omitted_bytes ?? 0) - other.folder.received_bytes)
        : other.files.reduce((sum, file, index) => sum + BigInt(file.size - (other.offsets[index] ?? 0)), 0n);
    }
    if (await freeBytes(root) < headroom + reserved + BigInt(bytes)) {
      throw diskFull(bytes);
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
      if (!uploadPathMissing(error)) throw error;
      return false;
    });
    if (result.state === "running" && !released) return upload;
    let settled: UploadSet;
    if (result.state === "running" || result.state === "unclaimed") {
      settled = { ...upload, runId: undefined, runEpoch: undefined, ...touch() };
    } else if (result.state === "accepted") {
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

  function unfinishedUpload(uploads: readonly UploadSet[]) {
    return uploads.find(({ state }) => state === "uploading" || state === "complete" || state === "invalid");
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
    if (upload.folder) return upload.folder.received_bytes + (upload.files[0]?.size ?? 0);
    if (upload.state === "uploading" || upload.state === "invalid") {
      // Include partially written bytes after an interrupted part.
      const sizes = await Promise.all(upload.files.map((file) => stat(fileOnDisk(upload.id, file)).then(
        (entry) => entry.size,
        (error: unknown) => { if (uploadPathMissing(error)) return 0; throw error; }
      )));
      return sizes.reduce((total, size) => total + size, 0);
    }
    return measureUploadTree(publishedDir(upload.id));
  }

  async function sharedPrimaryBytes(uploads: readonly UploadSet[]) {
    if (uploads.length < 2 || !uploads.some((upload) => upload.folder ? upload.files.length > 0 : upload.files.some((file) => file.archive))) return 0;
    const entries = await Promise.all(uploads.map(async (upload) => {
      const name = project(upload).primary_name;
      if (!name) return null;
      const staged = upload.state === "uploading" || upload.state === "invalid";
      // Paged receipts without a linked primary account only for acknowledged
      // bytes. A partially staged primary is never shared with another set.
      if (staged && upload.folder && upload.files.length === 0) return null;
      const directory = staged ? filesDir(upload.id) : publishedDir(upload.id);
      return stat(join(directory, name), { bigint: true }).catch((error: unknown) => {
        if (uploadPathMissing(error)) return null;
        throw error;
      });
    }));
    const seen = new Set<string>();
    let shared = 0;
    for (const entry of entries) {
      if (!entry || entry.nlink < 2n) continue;
      const identity = String(entry.dev) + "/" + String(entry.ino);
      if (seen.has(identity)) shared += Number(entry.size);
      seen.add(identity);
    }
    return shared;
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

  type ReusedPrimary = { file: ConnectionUploadFile; path: string; seal: (directory: string) => string; baseId: string; backupId: string };

  async function tryLink(from: string, to: string): Promise<boolean> {
    try {
      await linkUploadFile(from, to);
      return true;
    } catch (error) {
      if (["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  }

  async function copyAndFlush(from: string, to: string, bytes: number) {
    try {
      await copyUploadFile(from, to);
      const handle = await open(to, "r+");
      try { await handle.sync(); }
      finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw diskFull(bytes);
      throw error;
    }
  }

  function selectionConflict() {
    return new ConnectionFileUploadError(409, "upload_selection_conflict", "The import changed. Check the saved files before continuing.");
  }

  async function create(source: ConnectionUploadOwner, total: number, files: readonly ConnectionUploadFile[], progress?: FolderProgress,
    reused?: ReusedPrimary) {
    const id = randomUUID();
    return lockUpload(id, async () => {
      const target = reused ? join(filesDir(id), reused.file.path) : undefined;
      try {
        const { upload, copy } = await locked("disk-reservation", async () => {
          const uploads = await sourceUploads(source);
          if (unfinishedUpload(uploads) || (reused && history(uploads)[0]?.id !== reused.baseId)) throw selectionConflict();
          await reserve(total);
          const selectedSequence = await nextSequence();
          const upload: UploadSet = { ...source, files, id, offsets: files.map((file) => file === reused?.file ? file.size : 0),
            selectedSequence, state: "uploading", ...(progress && { folder: progress }),
            ...(reused && { sealed: reused.seal(publishedDir(id)), backupId: reused.backupId }), ...touch() };
          await mkdir(filesDir(id), { recursive: true, mode: 0o700 });
          if (progress) await mkdir(manifestDir(id), { mode: 0o700 });
          const copy = reused && target ? !await tryLink(reused.path, target) : false;
          if (copy && reused) {
            await reserve(total + reused.file.size);
            // The reserved bytes and source selection survive releasing the shared lock.
            await save({ ...upload, expansionBytes: reused.file.size, preparingCopy: true });
          } else {
            if (target) await syncUploadDirectory(filesDir(id));
            await save(upload);
          }
          await syncUploadDirectory(root);
          return { upload, copy };
        }, true);
        if (copy && reused && target) {
          await copyAndFlush(reused.path, target, total + reused.file.size);
          await syncUploadDirectory(filesDir(id));
          await save(upload);
        }
        return project(upload);
      } catch (error) {
        await removeUploadTree(folder(id));
        throw error;
      }
    });
  }

  function validateTotal(total: number) {
    if (!Number.isSafeInteger(total) || total < 0 || total > manualUploadMaxBytes()) {
      throw new ConnectionFileUploadError(413, "upload_total_too_large", "These files exceed the total upload size limit. Choose fewer or smaller files.");
    }
  }

  function folderProgress(count: number, total: number, primary: string): FolderProgress {
    return { file_count: count, total_bytes: total, primary_name: primary, manifest_index: 0,
      manifest_digest: "", manifest_bytes: 0, last_path: "", has_primary: false, verify_large_files: false,
      index: 0, offset: 0, received_bytes: 0 };
  }

  function noReusablePrimary(message = "Choose the file again before adding its folder.") {
    return new ConnectionFileUploadError(409, "upload_no_reusable_primary", message);
  }

  async function withReusablePrimary<T>(source: ConnectionUploadOwner, directoryField: string,
    accepts: (file: ConnectionUploadFile) => boolean, buildBundle: (fields: unknown, directory: string) => string,
    stillOwned: () => Promise<boolean>, expectedBase: string | undefined, work: (primary: ReusedPrimary) => Promise<T>) {
    const uploads = await observeClaims(source);
    if (unfinishedUpload(uploads)) throw selectionConflict();
    const [candidate] = history(uploads);
    if (!candidate) throw noReusablePrimary();
    if (!expectedBase) throw noReusablePrimary();
    if (expectedBase !== candidate.id) throw selectionConflict();
    return lockUpload(candidate.id, async () => {
      const [latest] = history(await sourceUploads(source));
      if (!latest || latest.id !== candidate.id) throw selectionConflict();
      if (latest.state !== "opened" || !latest.sealed) throw noReusablePrimary();
      const name = project(latest).primary_name;
      if (!name || !safeConnectionUploadPath(name) || name.includes("/")) throw noReusablePrimary();
      const path = join(publishedDir(latest.id), name);
      const entry = await stat(path).catch((error: unknown) => {
        if (uploadPathMissing(error)) throw noReusablePrimary();
        throw error;
      });
      if (!entry.isFile() || entry.size === 0) throw noReusablePrimary();
      const saved = latest.files.find((file) => !file.archive && file.path === name);
      // Older folders cleared their checksum pages after publishing. The
      // published file is immutable, so its checksum is stable here.
      const file = saved ?? { path: name, size: entry.size, sha256: await digestUploadFile(path) };
      if (file.size !== entry.size || !accepts(file)) throw noReusablePrimary();
      const cipher = createCredentialCipherFromEnv();
      let original: unknown;
      try { original = JSON.parse(cipher.open(latest.sealed)); }
      catch { throw noReusablePrimary(); }
      if (!original || typeof original !== "object" || !(directoryField in original) ||
        (original as Record<string, unknown>)[directoryField] !== publishedDir(latest.id)) throw noReusablePrimary();
      const seal = (directory: string) => {
        try { return cipher.seal(buildBundle(original, directory)); }
        catch (error) {
          if (error instanceof ConnectionFileUploadError && error.code === "upload_fields_invalid") throw noReusablePrimary();
          throw error;
        }
      };
      if (!await stillOwned()) throw new ConnectionFileUploadError(404, "upload_source_not_found", "This source is unavailable for uploads.");
      return work({ file, path, seal, baseId: latest.id, backupId: latest.backupId ?? latest.id });
    }, true);
  }

  async function completeFolder(upload: UploadSet, progress: FolderProgress, stillOwned: () => Promise<boolean>) {
    const id = upload.id;
    if (progress.manifest_index !== progress.file_count || progress.index !== progress.file_count ||
      progress.total_bytes - (progress.omitted_bytes ?? 0) !== progress.received_bytes) {
      throw new ConnectionFileUploadError(409, "upload_incomplete", "Finish uploading every file before saving the set.");
    }
    await checkStillOwned(upload, stillOwned);
    const stillStaged = await stat(filesDir(id)).then(() => true, (error: unknown) => {
      if (uploadPathMissing(error)) return false;
      throw error;
    });
    if (stillStaged) {
      if (progress.verify_large_files) {
        try {
          const changed = await changedLargeFolderFiles(manifestDir(id), filesDir(id), progress);
          if (changed.length) {
            progress = omitFolderMembers(progress, changed);
            await save({ ...upload, folder: progress, ...touch() });
          }
        } catch (error) {
          if (error instanceof ConnectionFileUploadError && error.code === "upload_content_mismatch") {
            const { status, code, message } = error;
            await save({ ...upload, state: "invalid", refusal: { status, code, message }, ...touch() });
          }
          throw error;
        }
      }
      await removeOmittedFolderFiles(manifestDir(id), filesDir(id), progress.omitted ?? []);
      await checkStillOwned(upload, stillOwned);
    }
    if (progress.file_count - (progress.omitted?.length ?? 0) <= Number(upload.files.length === 0)) {
      throw new ConnectionFileUploadError(409, "upload_folder_empty", "There are no unchanged files left to add from this folder.");
    }
    // Once all parts are acknowledged no writer can change the tree. If a
    // restart lands between the rename and saving the receipt, publish it again
    // by advancing the receipt over the already renamed, verified directory.
    try {
      await rename(filesDir(id), publishedDir(id));
    } catch (error) {
      if (!uploadPathMissing(error) || !(await stat(publishedDir(id))).isDirectory()) throw error;
    }
    const complete: UploadSet = { ...upload, state: "complete",
      folder: progress, publishedBytes: progress.received_bytes + (upload.files[0]?.size ?? 0), ...touch() };
    await save(complete);
    await clearStaging(id);
    return project(complete);
  }

  return {
    async begin(source: ConnectionUploadOwner, files: readonly ConnectionUploadFile[]) {
      const total = files.reduce((bytes, file) => bytes + file.size, 0);
      if (files.length > LEGACY_CONNECTION_UPLOAD_MAX_FILES) {
        throw new ConnectionFileUploadError(413, "upload_file_list_too_large", "This file list cannot be sent at once. Update the app or send it in smaller uploads.");
      }
      if (files.length === 0 || !validConnectionUploadTree(files.map((file) => file.path)) ||
        files.filter((file) => file.archive).length > 1 ||
        files.some((file) => !SHA256.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0)) {
        throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose files that fit the upload limits and have distinct paths.");
      }
      validateTotal(total);
      return create(source, total, files);
    },

    async beginFolder(source: ConnectionUploadOwner, count: number, total: number, primary: string, unreadable = 0, oversized = 0) {
      // The required primary file is counted separately from the chosen folder.
      if (count + unreadable + oversized > CONNECTION_UPLOAD_MAX_FILES + 1) {
        throw new ConnectionFileUploadError(413, "upload_too_many_files", connectionUploadFileCountMessage());
      }
      if (!Number.isSafeInteger(count) || count < 2 || !safeConnectionUploadPath(primary) || primary.includes("/")) {
        throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose the file this source needs and its folder.");
      }
      validateTotal(total);
      return create(source, total, [], { ...folderProgress(count, total, primary), unreadable_at_selection: unreadable, ...(oversized && { oversized_at_selection: oversized }) });
    },

    async beginWithSavedPrimary(source: ConnectionUploadOwner, selection: { count: number; total: number } | { archive: ConnectionUploadFile },
      directoryField: string, accepts: (file: ConnectionUploadFile) => boolean,
      buildBundle: (fields: unknown, directory: string) => string, stillOwned: () => Promise<boolean>, expectedBase?: string, unreadable = 0, oversized = 0) {
      if ("count" in selection) {
        if (selection.count + unreadable + oversized > CONNECTION_UPLOAD_MAX_FILES) {
          throw new ConnectionFileUploadError(413, "upload_too_many_files", connectionUploadFileCountMessage());
        }
        if (!Number.isSafeInteger(selection.count) || selection.count < 1) {
          throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose the folder that goes with this file.");
        }
      }
      return withReusablePrimary(source, directoryField, accepts, buildBundle, stillOwned, expectedBase, (primary) => {
        const total = "count" in selection ? selection.total : selection.archive.size;
        validateTotal(total);
        validateTotal(total + primary.file.size);
        if ("count" in selection) {
          return create(source, total, [primary.file], { ...folderProgress(selection.count, total, primary.file.path),
            unreadable_at_selection: unreadable, ...(oversized && { oversized_at_selection: oversized }) }, primary);
        }
        if (!validConnectionUploadTree([primary.file.path, selection.archive.path])) {
          throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose a ZIP with a distinct file name.");
        }
        return create(source, total, [primary.file, selection.archive], undefined, primary);
      });
    },

    async appendFolderManifest(source: ConnectionUploadOwner, id: string, index: number, body: AsyncIterable<Uint8Array>,
      validate: (value: unknown) => FolderFile, stillOwned: () => Promise<boolean>) {
      return lockOwned(source, id, async () => {
        const upload = await requireOwned(source, id);
        if (!upload.folder || upload.state !== "uploading") {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "This file list is no longer accepting uploads.");
        }
        const raw = await readUploadPart(body, FOLDER_MANIFEST_BYTES);
        let data: unknown;
        try { data = JSON.parse(raw.toString("utf8")); }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new ConnectionFileUploadError(400, "upload_files_invalid", "This file list could not be read. Select the folder again.");
        }
        const progress = await saveFolderManifestPage(manifestDir(id), upload.folder, index, data, validate, upload.files.length > 0);
        await checkStillOwned(upload, stillOwned);
        const updated = { ...upload, folder: progress, ...touch() };
        await save(updated);
        return project(updated);
      });
    },

    async appendFolderPart(source: ConnectionUploadOwner, id: string, index: number, offset: number, body: AsyncIterable<Uint8Array>,
      stillOwned: () => Promise<boolean>) {
      return lockOwned(source, id, async () => {
        const upload = await requireOwned(source, id);
        const progress = upload.folder;
        if (!progress || upload.state !== "uploading" || progress.manifest_index !== progress.file_count) {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "This folder is no longer accepting uploads.");
        }
        // Before the check below: the last part can arrive twice when its answer was lost.
        if (index !== progress.index || offset !== progress.offset) {
          throw new ConnectionFileUploadError(409, "upload_offset_mismatch", "The upload has moved on. Read its current progress and continue.");
        }
        if (progress.index === progress.file_count) {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "This folder is no longer accepting uploads.");
        }
        const remaining = Math.min(CONNECTION_UPLOAD_CHUNK_BYTES, progress.total_bytes - (progress.omitted_bytes ?? 0) - progress.received_bytes);
        if (await freeBytes(root) < headroom + BigInt(remaining)) {
          throw diskFull(remaining);
        }
        const part = await writeFolderPart(folder(id), manifestDir(id), filesDir(id), progress, body).catch(async (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw diskFull(remaining);
          throw error;
        });
        await checkStillOwned(upload, stillOwned);
        const next = omitFolderMembers(part.progress, part.changed);
        const updated = { ...upload, folder: next, ...touch() };
        await save(updated);
        await removeOmittedFolderFiles(manifestDir(id), filesDir(id), part.changed.map(file => file.index));
        return project(updated);
      });
    },

    async relistFolder(source: ConnectionUploadOwner, id: string, count: number, total: number, unreadable: number, stillOwned: () => Promise<boolean>, oversized = 0) {
      return lockOwned(source, id, async () => {
        const upload = await requireOwned(source, id);
        const progress = upload.folder;
        if (upload.state !== "uploading" || !progress || progress.manifest_index === progress.file_count || progress.index !== 0) {
          throw selectionConflict();
        }
        if (count <= Number(upload.files.length === 0)) {
          throw new ConnectionFileUploadError(409, "upload_folder_empty", "There are no unchanged files left to add from this folder.");
        }
        if (count + unreadable + oversized > CONNECTION_UPLOAD_MAX_FILES + Number(upload.files.length === 0)) {
          throw new ConnectionFileUploadError(413, "upload_too_many_files", connectionUploadFileCountMessage());
        }
        validateTotal(total);
        validateTotal(total + (upload.files[0]?.size ?? 0));
        return locked("disk-reservation", async () => {
          await reserve(total, id);
          await checkStillOwned(upload, stillOwned);
          const updated = { ...upload, folder: { ...folderProgress(count, total, progress.primary_name),
            unreadable_at_selection: unreadable, ...(oversized && { oversized_at_selection: oversized }) }, ...touch() };
          await save(updated);
          return project(updated);
        });
      });
    },

    async folderManifest(source: ConnectionUploadOwner, id: string, index: number) {
      return lockOwned(source, id, async () => {
        const upload = await requireOwned(source, id);
        if (upload.state !== "uploading" || !upload.folder || index < 0 ||
            index % CONNECTION_UPLOAD_MANIFEST_FILES !== 0 || index >= upload.folder.manifest_index) {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "This file list is no longer available.");
        }
        return readManifestPage(manifestDir(id), index);
      });
    },

    async omitFolderFiles(source: ConnectionUploadOwner, id: string, page: number, indexes: readonly number[], stillOwned: () => Promise<boolean>) {
      return lockOwned(source, id, async () => {
        const upload = await requireOwned(source, id);
        const progress = upload.folder;
        if (upload.state !== "uploading" || !progress || progress.manifest_index !== progress.file_count ||
          page < 0 || page % CONNECTION_UPLOAD_MANIFEST_FILES !== 0 || page >= progress.file_count ||
          !indexes.length || indexes.length > CONNECTION_UPLOAD_MANIFEST_FILES ||
          indexes.some(index => !Number.isSafeInteger(index) || index < page ||
            index >= Math.min(page + CONNECTION_UPLOAD_MANIFEST_FILES, progress.file_count))) {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "These files cannot be left out of this upload.");
        }
        await checkStillOwned(upload, stillOwned);
        // A complete, acknowledged file is already saved. A resumed phone
        // selection cannot retract it, even when an older page asks to.
        const pending = indexes.filter(index => index >= progress.index);
        if (pending.length === 0) return project(upload);
        if (!await stat(filesDir(id)).then(entry => entry.isDirectory(), (error: unknown) => {
          if (uploadPathMissing(error)) return false;
          throw error;
        })) throw selectionConflict();
        const files = await readManifestPage(manifestDir(id), page);
        const next = omitFolderMembers(progress, pending.map(index => ({ ...files[index - page]!, index })));
        const updated = { ...upload, folder: next, ...touch() };
        // Publish the decision before removing data so a retry never treats a deleted member as kept.
        await save(updated);
        await removeOmittedFolderFiles(manifestDir(id), filesDir(id), pending);
        return project(updated);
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
        if (!Number.isSafeInteger(index) || index < 0 || !file || upload.state !== "uploading" ||
          (index === 0 && upload.sealed !== undefined)) {
          throw new ConnectionFileUploadError(409, "upload_not_writable", "This file is no longer accepting uploads.");
        }
        if (offset !== upload.offsets[index]) {
          throw new ConnectionFileUploadError(409, "upload_offset_mismatch", "The upload has moved on. Read its current progress and continue.");
        }
        const maximum = Math.min(CONNECTION_UPLOAD_CHUNK_BYTES, file.size - offset);
        if (await freeBytes(root) < headroom + BigInt(maximum)) throw diskFull(maximum);
        const path = fileOnDisk(id, file);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const handle = await open(path, offset === 0 ? "w" : "r+", 0o600);
        let received = 0;
        try {
          const currentSize = (await handle.stat()).size;
          if (currentSize < offset) throw new ConnectionFileUploadError(409, "upload_file_missing", "Part of this upload is missing. Start a new upload.");
          if (currentSize > offset) await handle.truncate(offset);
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
          if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw diskFull(maximum);
          // An interrupted part still touched the upload. Leave its offset
          // unchanged so the next request rewrites the unacknowledged bytes.
          if (received > 0) await save({ ...upload, ...touch() });
          throw error;
        } finally {
          await handle.close();
        }
        for (let parent = dirname(path); parent !== folder(id); parent = dirname(parent)) await syncUploadDirectory(parent);
        await syncUploadDirectory(folder(id));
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
        if (upload.state === "invalid") {
          const refusal = upload.refusal;
          if (refusal) throw new ConnectionFileUploadError(refusal.status, refusal.code, refusal.message);
          throw new ConnectionFileUploadError(422, "upload_content_mismatch", "Select the files again to start a new transfer.");
        }
        if (upload.state !== "uploading") {
          await clearStaging(id);
          return project(upload);
        }
        if (upload.folder) return completeFolder(upload, upload.folder, stillOwned);
        const oversizedFile = upload.files.find(file => !file.archive && file.size > (maxFileBytes ?? Infinity));
        if (oversizedFile) throw new ConnectionFileUploadError(413, "upload_file_too_large", connectionUploadFileSizeMessage(oversizedFile.path));
        const preparation = join(folder(id), "publishing");
        // An interruption before the metadata switch leaves no reader with this path.
        await removeUploadTree(preparation);
        await removeUploadTree(publishedDir(id));
        await mkdir(preparation, { mode: 0o700 });
        let archive: ConnectionUploadFile | undefined;
        let publishedBytes = 0;
        let expansion = 0;
        let oversizedArchiveFiles = 0;
        for (const [index, file] of upload.files.entries()) {
          if (upload.offsets[index] !== file.size) {
            throw new ConnectionFileUploadError(409, "upload_incomplete", "Finish uploading every file before saving the set.");
          }
          const path = fileOnDisk(id, file);
          if (file.size === 0) {
            await mkdir(dirname(path), { recursive: true, mode: 0o700 });
            await writeFile(path, "", { flag: "a", mode: 0o600 });
          }
          if ((await stat(path)).size !== file.size || await digestUploadFile(path) !== file.sha256) {
            await save({ ...upload, state: "invalid", ...touch() });
            throw new ConnectionFileUploadError(422, "upload_content_mismatch", file.archive
              ? "The ZIP changed during the upload. Choose the same ZIP again, or delete this upload and start again."
              : `“${file.path}” changed during the upload. Delete this upload before choosing the file again.`);
          }
          if (file.archive) { archive = file; continue; }
          publishedBytes += file.size;
          const target = join(preparation, file.path);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          if (!await tryLink(path, target)) {
            await locked("disk-reservation", async () => {
              await reserve(file.size, id);
              await save({ ...upload, expansionBytes: file.size });
            }, true);
            try { await copyAndFlush(path, target, file.size); }
            catch (error) {
              await removeUploadTree(preparation);
              await save({ ...upload, expansionBytes: undefined });
              throw error;
            }
            await save({ ...upload, expansionBytes: undefined });
          }
        }
        if (archive) {
          try {
            const oversized = await unpackConnectionUploadZip({ archive: fileOnDisk(id, archive), destination: preparation,
              reservedName: upload.files.find((file) => !file.archive && !file.path.includes("/"))?.path ?? "",
              maxBytes: manualUploadMaxBytes() - upload.files.filter((file) => !file.archive).reduce((total, file) => total + file.size, 0), maxFileBytes,
              reserve: (bytes) => locked("disk-reservation", async () => {
                expansion = bytes;
                await reserve(bytes, id);
                publishedBytes += bytes;
                await save({ ...upload, expansionBytes: bytes });
              }, true),
            });
            oversizedArchiveFiles = oversized.files;
            publishedBytes -= oversized.bytes;
          } catch (error) {
            await removeUploadTree(preparation);
            await save({ ...upload, expansionBytes: undefined });
            if (error instanceof ConnectionFileUploadError) {
              if (error.status === 413 || error.status === 422) {
                const { status, code, message } = error;
                await save({ ...upload, state: "invalid", expansionBytes: undefined, refusal: { status, code, message }, ...touch() });
              }
              throw error;
            }
            if ((error as NodeJS.ErrnoException).code === "ENOSPC") {
              throw diskFull(expansion || archive.size);
            }
            throw error;
          }
        }
        await syncUploadParents(preparation);
        await checkStillOwned(upload, stillOwned);
        await rename(preparation, publishedDir(id));
        const complete: UploadSet = { ...upload, expansionBytes: undefined, state: "complete", publishedBytes,
          ...(oversizedArchiveFiles > 0 && { oversizedArchiveFiles }), ...touch() };
        await save(complete);
        await clearStaging(id);
        return project(complete);
      });
    },

    async submit(source: ConnectionUploadOwner, id: string, buildBundle: (directory: string) => string,
      stillOwned: () => Promise<boolean> = async () => true, useSavedFields = false) {
      return lockOwned(source, id, async () => {
        const upload = await observe(await requireOwned(source, id));
        if (upload.state === "ready" || upload.state === "opened") return project(upload);
        if (upload.state === "uploading" || upload.state === "invalid") {
          throw new ConnectionFileUploadError(409, "upload_incomplete", "Finish uploading every file before saving the set.");
        }
        if (upload.readers?.length) throw new ConnectionFileUploadError(409, "upload_in_use", "Wait for the sync using these files to finish before changing their details.");
        await checkStillOwned(upload, stillOwned);
        const updated: UploadSet = {
          ...upload, runId: undefined, runEpoch: undefined,
          sealed: useSavedFields && upload.state === "complete" && upload.sealed
            ? upload.sealed : createCredentialCipherFromEnv().seal(buildBundle(publishedDir(id))),
          ...(!wasUsed(upload) && { selectedSequence: await nextSequence() }),
          state: "ready", submittedAt: upload.submittedAt ?? now(), ...touch(),
        };
        await save(updated);
        return project(updated);
      });
    },

    async snapshot(source: ConnectionUploadOwner, runId?: string) {
      const uploads = (await observeClaims(source)).filter((upload) => !upload.preparingCopy);
      const [newest] = uploads;
      const [current, ...earlier] = history(uploads);
      const unfinished = unfinishedUpload(uploads);
      const active = unfinished ?? (newest && wasUsed(newest) ? current : newest);
      const [projects, sharedBytes] = await Promise.all([
        Promise.all(uploads.map(async (upload) => ({ ...project(upload), stored_bytes: await storedBytes(upload) }))),
        sharedPrimaryBytes(uploads),
      ]);
      const byId = new Map(projects.map((receipt) => [receipt.id, receipt]));
      const runUpload = runId ? uploads.find((upload) => upload.runId === runId) : undefined;
      return {
        ...(runId && { run_upload: runUpload ? byId.get(runUpload.id) ?? null : null }),
        upload: active ? byId.get(active.id) ?? null : null,
        ...(unfinished && { unfinished: byId.get(unfinished.id) }),
        current: current ? byId.get(current.id) ?? null : null,
        earlier: earlier.map((entry) => byId.get(entry.id)!),
        stored_bytes: projects.reduce((total, receipt) => total + receipt.stored_bytes, 0) - sharedBytes,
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
        return locked("disk-reservation", async () => {
          if (unfinishedUpload(await sourceUploads(source))) throw selectionConflict();
          const useSequence = await nextSequence();
          const restored: UploadSet = { ...upload, useSequence, selectedSequence: useSequence, ...touch(), finishedAt: undefined };
          await save(restored);
          return project(restored);
        });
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
        await removeUploadTree(folder(id));
        await syncUploadDirectory(root);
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
      await syncUploadDirectory(folder(id));
    },

    async sweep(sourceExists: (source: ConnectionUploadOwner) => Promise<boolean>,
      sourceIdle: (source: ConnectionUploadOwner) => Promise<boolean> = async () => true,
      onFailure?: (error: unknown) => void) {
      for (const id of await ids()) {
        try {
          await lockUpload(id, async () => {
            const receipt = await read(id);
            if (!receipt || receipt.preparingCopy) {
              // Creation holds this same lock until it publishes the receipt and its backup.
              await removeUploadTree(folder(id));
              return;
            }
            const upload = await observe(receipt);
            const removed = !(await sourceExists(upload));
            const mayExpire = !wasUsed(upload);
            const resetIdle = mayExpire && (upload.idleEpoch !== bootEpoch() || upload.touchedTick === undefined || elapsed() < upload.touchedTick);
            const expired = mayExpire && !resetIdle && elapsed() - (upload.touchedTick ?? elapsed()) >= STAGING_RETENTION_MS;
            const live = upload.hasUntrackedReader || upload.readers?.length || (upload.state === "ready" && upload.runId);
            if ((removed || expired) && !live && await sourceIdle(upload)) {
              await removeUploadTree(folder(id));
              return;
            }
            const unfinished = upload.state === "uploading" || upload.state === "invalid";
            // The upload lock excludes a live unpacker. Unpublished ZIP work
            // can be rebuilt from the staged archive on the owner's next try.
            const interruptedZip = unfinished && upload.files.some((file) => file.archive);
            const releaseExpansion = unfinished && !upload.folder && upload.expansionBytes !== undefined;
            if (resetIdle || releaseExpansion) {
              await save({ ...upload, ...(resetIdle && { idleEpoch: bootEpoch(), touchedTick: elapsed() }),
                ...(releaseExpansion && { expansionBytes: undefined }) });
            }
            if (interruptedZip) await clearZipPathIndex(folder(id));
            if (unfinished && !upload.folder) {
              await removeUploadTree(join(folder(id), "publishing"));
              await removeUploadTree(publishedDir(id));
            }
            if (!unfinished) await clearStaging(id);
          });
        } catch (error) {
          if (busy(error)) continue;
          if (!onFailure) throw error;
          onFailure(error);
        }
      }
    },
  };
}
