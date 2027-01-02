// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ORDINARY_REQUEST_MAX_BYTES } from "pdpp-reference-implementation/hosted-ingest-limits";
import {
  CONNECTION_UPLOAD_CHUNK_BYTES as CHUNK_BYTES, CONNECTION_UPLOAD_INLINE_DIGEST_BYTES, CONNECTION_UPLOAD_MANIFEST_FILES, CONNECTION_UPLOAD_MAX_FILES, LEGACY_CONNECTION_UPLOAD_MAX_FILES,
  connectionUploadPathKey,
} from "pdpp-reference-implementation/manual-upload-limits";
import { useEffect, useRef, useState } from "react";
import { formatCount } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../../../history/day-cut.ts";
import type { SpineEvent } from "../../../lib/ref-client.ts";
import { getArrivedSoFar } from "../../../lib/run-progress.ts";
import { formatBytes } from "../../../sources/add/connect-copy.ts";
import { sha256OfStream } from "@/lib/ask/engine/sha256.ts";
import { continueAfterLostConnection, keepScreenOn, retryBusyUpload } from "./continue-upload.ts";
import { fileUploadCopy, oversizedFolderWords } from "./file-upload-copy.ts";
import { FOLDER_ACCESS_LOST, FOLDER_READ_FAILURE_LIMIT, unreadableFolderMember } from "./import-folder.ts";
import { fileUploadSyncStartError, otherSyncInTheWay } from "./file-upload-sync-copy.ts";

const START_REQUEST_MS = 20_000;
const START_STATUS_MS = 8000;
const ADDED_READ_MS = 30_000;
const ADDED_READ_FAILURES = 3;
const STREAM_TYPE = "application/vnd.pdpp.manual-upload";

interface FileProgress {
  readonly path: string;
  readonly size: number;
  readonly offset: number;
  readonly sha256: string;
  readonly archive?: true;
}

export interface UploadChoice { readonly file: File; readonly archive?: true; readonly path?: string }

export interface Upload {
  readonly files: readonly FileProgress[];
  readonly folder?: {
    readonly file_count: number;
    readonly total_bytes: number;
    readonly manifest_index: number;
    readonly manifest_digest: string;
    readonly index: number;
    readonly offset: number;
    readonly received_bytes: number;
    readonly verify_large_files: boolean;
    readonly omitted?: readonly number[];
    readonly omitted_bytes?: number;
  };
  readonly id: string;
  readonly run_id: string | null;
  readonly waiting_for_sign_in?: true;
  readonly checking_for_sign_in?: boolean;
  readonly reused_primary?: true;
  readonly backup_id?: string;
  readonly records_copied?: number;
  readonly skipped_files?: number;
  readonly oversized_files?: number;
  readonly saved_at: number;
  readonly finished_at?: number;
  readonly stored_bytes?: number;
  readonly primary_name?: string;
  readonly state: "uploading" | "complete" | "ready" | "opened" | "wrong_key" | "retry_needed" | "invalid";
}

interface Snapshot {
  readonly upload: Upload | null;
  readonly current: Upload | null;
  readonly run_upload?: Upload | null;
  readonly unfinished?: Upload | null;
  readonly earlier: readonly Upload[];
  readonly stored_bytes: number;
  readonly status: string;
  readonly folder_reuse?: boolean;
}

class UploadRequestError extends Error {
  readonly code: string | undefined;
  readonly detail: string | undefined;
  readonly bytesNeeded: number | undefined;
  constructor(code: string | undefined, detail?: string, bytesNeeded?: number) {
    super(detail ?? fileUploadCopy.stopped);
    this.code = code;
    this.detail = detail;
    this.bytesNeeded = bytesNeeded;
  }
}

function endpoint(connection: string) {
  return `/_ref/connections/${encodeURIComponent(connection)}/file-upload`;
}

function snapshotEndpoint(connection: string) {
  const run = new URL(window.location.href).searchParams.get("import_run");
  return run ? endpoint(connection) + "?" + new URLSearchParams({ run_id: run }) : endpoint(connection);
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const value = await response.json().catch(() => null);
  init?.signal?.throwIfAborted();
  if (!response.ok || value === null) throw new UploadRequestError(value?.error?.code ?? (response.status >= 502 ? "server_away" : undefined), value?.error?.message,
    typeof value?.error?.bytes_needed === "number" ? value.error.bytes_needed : undefined);
  return value as T;
}

function post<T>(url: string, value: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value), signal: signal ?? null });
}

function filesMatch(files: readonly Omit<FileProgress, "offset">[], progress: readonly FileProgress[]) {
  return files.length === progress.length && files.every((file, index) => {
    const previous = progress[index];
    return previous?.path === file.path && previous.size === file.size && previous.sha256 === file.sha256 && previous.archive === file.archive;
  });
}

function uploadPath({ file, path }: UploadChoice) {
  return path ?? (file.webkitRelativePath || file.name);
}

const encoder = new TextEncoder();

const BACKUP_CHANGED = "The backup file changed or couldn’t be read. Choose the same backup file again, or delete this upload to use a different one.";

type IdentifiedMember = Awaited<ReturnType<typeof identifyFile>>;

interface FolderResume {
  readonly id: string;
  readonly digest: string;
  readonly manifest: readonly IdentifiedMember[];
  readonly settledPaths: ReadonlySet<string>;
}

async function readFolderResume(conn: string, receipt: Upload, signal: AbortSignal): Promise<FolderResume | undefined> {
  const progress = receipt.folder;
  if (!progress || progress.manifest_index !== progress.file_count) return;
  const url = `${endpoint(conn)}/${encodeURIComponent(receipt.id)}`;
  const manifest: IdentifiedMember[] = [];
  for (let page = 0; page < progress.file_count; page += CONNECTION_UPLOAD_MANIFEST_FILES) {
    manifest.push(...await request<IdentifiedMember[]>(url + "?" + new URLSearchParams({ manifest_index: String(page) }), { signal }));
  }
  const omitted = new Set(progress.omitted);
  return { id: receipt.id, digest: progress.manifest_digest, manifest,
    settledPaths: new Set(manifest.flatMap((file, index) => index < progress.index || omitted.has(index) ? [file.path] : [])) };
}

async function readMember<T>(path: string, read: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  try {
    signal.throwIfAborted();
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    const name = (error as { name?: string } | null)?.name;
    if (name === "NotAllowedError" || name === "SecurityError") throw new UploadRequestError("upload_folder_unreadable", FOLDER_ACCESS_LOST);
    if (!(unreadableFolderMember(error) || error instanceof UploadRequestError && error.code === "upload_content_mismatch")) throw error;
    if (!path.includes("/")) throw new UploadRequestError("upload_primary_changed", BACKUP_CHANGED);
    return undefined;
  }
}

async function checkFolder(choices: readonly UploadChoice[], signal: AbortSignal, onChecked: (count: number) => void) {
  const candidates = choices.map(choice => ({ choice, path: uploadPath(choice) })).sort((a, b) => {
    const left = connectionUploadPathKey(a.path), right = connectionUploadPathKey(b.path);
    return left < right ? -1 : Number(left > right);
  });
  const members = new Map<string, { spec: IdentifiedMember; file: File }>();
  let consecutive = 0;
  let unreadable = 0;
  for (let start = 0; start < candidates.length; start += 16) {
    const group = candidates.slice(start, start + 16);
    const results = await Promise.all(group.map(({ path, choice }) => readMember(path, () => identifyFile(choice, signal), signal)));
    for (const [index, result] of results.entries()) {
      if (result) {
        consecutive = 0;
        if (members.has(result.path)) throw new UploadRequestError("upload_path_invalid", "The folder has conflicting file names. Select it again.");
        members.set(result.path, { spec: result, file: group[index]!.choice.file });
      } else {
        unreadable++;
        if (++consecutive >= FOLDER_READ_FAILURE_LIMIT) throw new UploadRequestError("upload_folder_unreadable", FOLDER_ACCESS_LOST);
      }
    }
    onChecked(start + group.length);
  }
  return { members, unreadable };
}


async function identifyFile(entry: UploadChoice, signal?: AbortSignal) {
  const { file } = entry;
  const path = uploadPath(entry);
  signal?.throwIfAborted();
  let hash: string;
  let bytes: number;
  if (file.size <= 64 * 1024) {
    const data = new Uint8Array(await file.arrayBuffer());
    bytes = data.byteLength;
    hash = bytesToHex(sha256(data));
  } else {
    ({ sha256: hash, bytes } = await sha256OfStream(file.stream(), undefined, signal));
  }
  if (bytes !== file.size) throw new UploadRequestError("upload_content_mismatch", `“${path}” changed. Choose it again to start a new transfer.`);
  return { path, size: file.size, sha256: hash };
}

export async function identifyFiles(files: readonly UploadChoice[], signal?: AbortSignal): Promise<Omit<FileProgress, "offset">[]> {
  const entries = files.map((entry) => ({
    path: uploadPath(entry), size: entry.file.size, sha256: "0".repeat(64), ...(entry.archive && { archive: entry.archive }),
  }));
  if (entries.length > LEGACY_CONNECTION_UPLOAD_MAX_FILES || encoder.encode(JSON.stringify({ files: entries })).byteLength > ORDINARY_REQUEST_MAX_BYTES) {
    throw new UploadRequestError("upload_file_list_too_large");
  }

  const identified = [];
  for (const entry of files) {
    identified.push({ ...await identifyFile(entry, signal), ...(entry.archive && { archive: entry.archive }) });
  }
  return identified;
}

function chunk(url: string, query: string, body: BodyInit, signal: AbortSignal) {
  return continueAfterLostConnection({
    send: () => request<Upload>(`${url}/chunk?${query}`, { body, headers: { "content-type": STREAM_TYPE }, method: "POST", signal }),
    read: () => request<Upload>(url, { signal }),
    signal,
  });
}

export function useConnectionFileUpload({ connectionId, connectorId, displayName, maxFileBytes, sourceName }: {
  connectionId?: string | undefined;
  connectorId: string;
  displayName?: string | undefined;
  maxFileBytes: number | null;
  sourceName?: string | undefined;
}) {
  const [connection, setConnection] = useState(connectionId);
  const [upload, setUpload] = useState<Upload | null>(null);
  const [otherSync, setOtherSync] = useState(false);
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<Upload | null>(null);
  const [earlier, setEarlier] = useState<readonly Upload[]>([]);
  const [storedBytes, setStoredBytes] = useState(0);
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [folderReuse, setFolderReuse] = useState(false);
  const [needsPrimary, setNeedsPrimary] = useState(false);
  const [checkedFiles, setCheckedFiles] = useState(0);
  const transfer = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const [loading, setLoading] = useState(Boolean(connectionId));
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => transfer.current?.abort(), []);

  useEffect(() => {
    const id = connectionId ?? (loadAttempt > 0 ? connection : undefined);
    if (!id) return;
    const abort = new AbortController();
    async function restore(id: string) {
      try {
        const result = await request<Snapshot>(snapshotEndpoint(id), { signal: abort.signal });
        if (abort.signal.aborted) return;
        setLoadFailed(false);
        applySnapshot(result);
      } catch {
        if (!abort.signal.aborted) setLoadFailed(true);
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    }
    void restore(id);
    return () => abort.abort();
  }, [connection, connectionId, loadAttempt]);

  function retryLoad() {
    setLoadFailed(false);
    setLoading(true);
    setLoadAttempt((attempt) => attempt + 1);
  }

  // A phone that goes to sleep stops the upload, and a large folder takes longer than its screen stays on.
  const working = checking || sending || saving;
  useEffect(() => (working ? keepScreenOn() : undefined), [working]);

  const uploadId = upload?.id;
  const ready = [upload, current].find((receipt) => receipt?.state === "ready");
  const readyId = ready?.id;
  const runId = ready?.run_id;
  useEffect(() => {
    if (!connection || !readyId || !runId || paused) return;
    const abort = new AbortController();
    async function refresh(url: string) {
      try {
        const snapshot = await request<Snapshot>(url, { signal: abort.signal });
        if (!abort.signal.aborted) applySnapshot(snapshot);
      } catch {
        // Leave the current receipt visible while the sync is still reachable through its link.
      }
    }
    const url = snapshotEndpoint(connection);
    const timer = window.setInterval(() => { void refresh(url); }, 2000);
    return () => { abort.abort(); window.clearInterval(timer); };
  }, [connection, paused, runId, readyId]);

  // What the run has stored so far. A run too long to read whole shows no count rather than a low one.
  const [added, setAdded] = useState<{ runId: string; count: number | null } | null>(null);
  useEffect(() => {
    if (!runId || paused) return;
    const abort = new AbortController();
    let timer: number | undefined;
    let failures = 0;
    async function read(id: string) {
      try {
        const timeline = await request<{ data?: SpineEvent[]; truncated?: boolean; next_cursor?: string | null }>(
          `/_ref/runs/${encodeURIComponent(id)}/timeline?limit=5000`, { signal: abort.signal });
        const whole = !(timeline.truncated || timeline.next_cursor);
        const kinds = Array.isArray(timeline.data) ? getArrivedSoFar(timeline.data, whole) : null;
        if (!abort.signal.aborted) setAdded({ runId: id, count: kinds?.reduce((sum, kind) => sum + kind.count, 0) ?? null });
        // A run only grows, so a run too long to read now stays too long.
        if (!whole) return;
        failures = 0;
      } catch {
        // Keep the last count; the next read may succeed, unless they keep failing.
        failures += 1;
        if (failures >= ADDED_READ_FAILURES) return;
      }
      if (!abort.signal.aborted) timer = window.setTimeout(() => { void read(id); }, ADDED_READ_MS);
    }
    void read(runId);
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [paused, runId]);
  const addedSoFar = added && added.runId === runId ? added.count : null;

  function applySnapshot(result: Snapshot) {
    const selected = result.unfinished ?? result.run_upload ?? result.upload;
    setUpload(selected);
    setCurrent(result.current);
    setEarlier(result.earlier);
    setStoredBytes(result.stored_bytes);
    setPaused(result.status === "paused");
    setFolderReuse(result.folder_reuse === true);
  }

  function showStartError(caught: unknown) {
    const code = caught instanceof UploadRequestError ? caught.code : undefined;
    setOtherSync(otherSyncInTheWay(code));
    setError(fileUploadSyncStartError(code, sourceName));
  }

  async function startSync(id: string, sourceUploadId: string) {
    setStarting(true);
    try {
      const deadline = AbortSignal.timeout(START_REQUEST_MS);
      const run = await post<{ run_id: string }>(`/_ref/connections/${encodeURIComponent(id)}/run`, {
        run_admission: "setup", source_file_upload_id: sourceUploadId,
      }, deadline);
      function markClaimed(receipt: Upload | null) {
        return receipt?.id === sourceUploadId && receipt.state === "ready" && !receipt.run_id
          ? { ...receipt, run_id: run.run_id } : receipt;
      }
      setUpload(markClaimed);
      setCurrent(markClaimed);
    } catch (caught) {
      const snapshot = await request<Snapshot>(snapshotEndpoint(id), { signal: AbortSignal.timeout(START_STATUS_MS) }).catch(() => null);
      if (snapshot) applySnapshot(snapshot);
      else if (!(caught instanceof UploadRequestError) || caught.code === "server_away") {
        setLoadFailed(true);
        return;
      }
      const claimed = [snapshot?.run_upload, snapshot?.upload, snapshot?.current].some(
        (receipt) => receipt?.id === sourceUploadId && receipt.run_id,
      );
      if (!claimed) showStartError(caught);
    } finally {
      setStarting(false);
    }
  }

  async function ensureDraft() {
    if (connection) return connection;
    const { connection_id: id } = await post<{ connection_id: string }>(`/_ref/connectors/${encodeURIComponent(connectorId)}/draft-connection`, {
      setup_fields: {}, ...(displayName ? { display_name: displayName } : {}),
    });
    setConnection(id);
    const url = new URL(window.location.href);
    url.searchParams.set("connection_id", id);
    url.searchParams.set("draft_retry", "1");
    window.history.replaceState(window.history.state, "", url);
    return id;
  }

  async function sendFiles(path: string, files: readonly File[], initial: Upload, signal: AbortSignal, firstIndex = 0) {
    let current = initial;
    for (const [position, file] of files.entries()) {
      const index = firstIndex + position;
      let offset = current.files[index]?.offset ?? 0;
      while (offset < file.size) {
        const next = await chunk(`${path}/${encodeURIComponent(current.id)}`, `index=${index}&offset=${offset}`, file.slice(offset, offset + CHUNK_BYTES), signal);
        const written = next.files[index]?.offset ?? offset;
        if (written <= offset) throw new UploadRequestError(undefined);
        offset = written;
        current = next;
        setUpload(current);
      }
    }
    return current;
  }

  function prepareFolderResume(signal: AbortSignal) {
    return connection && upload?.state === "uploading" ? readFolderResume(connection, upload, signal) : undefined;
  }

  async function sendFolder(connectionId: string, members: Awaited<ReturnType<typeof checkFolder>>["members"], initial: Upload,
    signal: AbortSignal, resume: FolderResume | undefined, pickedRoot: string | undefined) {
    let work = initial;
    const progress = initial.folder!;
    const url = `${endpoint(connectionId)}/${encodeURIComponent(initial.id)}`;
    const chosen = [...members.values()];
    const files: Array<File | undefined> = [];
    const original: IdentifiedMember[] = [];
    const omissions = new Map<number, number[]>();
    const alreadyOmitted = new Set(progress.omitted);

    function leaveOut(page: number, index: number) {
      const indexes = omissions.get(page) ?? [];
      indexes.push(index);
      omissions.set(page, indexes);
    }

    for (let index = 0; index < progress.file_count; index += CONNECTION_UPLOAD_MANIFEST_FILES) {
      if (index >= progress.manifest_index) {
        const group = chosen.slice(index, index + CONNECTION_UPLOAD_MANIFEST_FILES);
        work = await chunk(url, `part=manifest&index=${index}`, JSON.stringify(group.map(entry => entry.spec)), signal);
        original.push(...group.map(entry => entry.spec));
        files.push(...group.map(entry => entry.file));
        setUpload(work);
        continue;
      }
      if (!resume) throw new UploadRequestError("upload_selection_changed", "Choose the same folder again to go on.");
      const page = resume.manifest.slice(index, index + CONNECTION_UPLOAD_MANIFEST_FILES);
      for (const [offset, spec] of page.entries()) {
        const position = index + offset;
        const member = members.get(spec.path);
        original.push(spec);
        if (position < progress.index || alreadyOmitted.has(position)) {
          files.push(undefined);
        } else if (member?.spec.sha256 === spec.sha256 && member.spec.size === spec.size) {
          files.push(member.file);
        } else {
          if (!spec.path.includes("/")) throw new UploadRequestError("upload_primary_changed", BACKUP_CHANGED);
          files.push(undefined);
          leaveOut(index, position);
        }
      }
    }

    async function omit(page: number, indexes: number[]) {
      const next = await continueAfterLostConnection({
        send: () => post<Upload>(`/_ref/connections/${encodeURIComponent(connectionId)}/file-upload/${encodeURIComponent(initial.id)}/omit`,
          { page, indexes }, signal),
        read: () => request<Upload>(url, { signal }), signal,
      });
      setUpload(next);
      return next;
    }

    if (pickedRoot && !original.some(entry => entry.path.startsWith(pickedRoot + "/"))) {
      throw new UploadRequestError("upload_selection_changed", "Choose the same folder again to go on.");
    }
    // Another folder can have the same name. When not one remaining file is in it, nothing is left out for good.
    const missing = [...omissions.values()].reduce((sum, indexes) => sum + indexes.length, 0);
    if (missing >= FOLDER_READ_FAILURE_LIMIT && !files.some(Boolean)) {
      throw new UploadRequestError("upload_selection_changed", "Choose the same folder again to go on.");
    }
    for (const [page, indexes] of omissions) work = await omit(page, indexes);

    setChecking(false);
    setSending(true);
    try {
      let place = work.folder!;
      let consecutive = 0;
      while (place.index < original.length) {
        signal.throwIfAborted();
        const page = Math.floor(place.index / CONNECTION_UPLOAD_MANIFEST_FILES) * CONNECTION_UPLOAD_MANIFEST_FILES;
        const end = Math.min(original.length, page + CONNECTION_UPLOAD_MANIFEST_FILES);
        const omitted = new Set(place.omitted);
        let remaining = CHUNK_BYTES;
        let offset = place.offset;
        const slices: ArrayBuffer[] = [];
        const unreadable: number[] = [];
        for (let index = place.index; index < end && remaining > 0; index++) {
          if (omitted.has(index)) continue;
          const { path: name, size } = original[index]!;
          const length = Math.min(size - offset, remaining);
          const file = files[index]!;
          const data = await readMember(name, () => file.slice(offset, offset + length).arrayBuffer(), signal);
          if (data?.byteLength === length) {
            consecutive = 0;
            slices.push(data);
            remaining -= length;
          } else {
            if (!name.includes("/")) throw new UploadRequestError("upload_primary_changed", BACKUP_CHANGED);
            unreadable.push(index);
            if (++consecutive >= FOLDER_READ_FAILURE_LIMIT) throw new UploadRequestError("upload_folder_unreadable", FOLDER_ACCESS_LOST);
          }
          offset = 0;
        }
        if (unreadable.length) {
          work = await omit(page, unreadable);
          place = work.folder!;
          continue;
        }
        work = await chunk(url, `part=folder&index=${place.index}&offset=${place.offset}`, new Blob(slices), signal);
        place = work.folder!;
        setUpload(work);
      }
      return work;
    } finally {
      setSending(false);
    }
  }

  async function submit(choices: readonly UploadChoice[], fields: FormData | null, target = upload, reuseFrom?: string, unreadableAtSelection = 0,
    selectedFolder?: { root: string; resume?: FolderResume | undefined }) {
    if (busy || transfer.current) return;
    setBusy(true);
    const abort = new AbortController();
    transfer.current = abort;
    let receiptConnection = connection;
    setError(null);
    setCheckedFiles(0);
    try {
      const primary = choices.find((entry) => !entry.archive && !uploadPath(entry).includes("/"));
      const reuse = (choices.length > 0 || Boolean(selectedFolder)) && !primary;
      const folderCount = choices.length - Number(Boolean(primary));
      if (folderCount > CONNECTION_UPLOAD_MAX_FILES) {
        throw new UploadRequestError("upload_too_many_files", "This folder has " + formatCount(folderCount, DEFAULT_LANGUAGE) +
          " files. The most is 100,000. Choose a smaller folder.");
      }
      const fixedManifest = target?.state === "uploading" && target.folder &&
        target.folder.manifest_index === target.folder.file_count;
      const tooLarge = maxFileBytes === null || fixedManifest ? [] : choices.filter(choice => !choice.archive && !uploadPath(choice).includes("/") && choice.file.size > maxFileBytes);
      if (tooLarge.length > 0 && maxFileBytes !== null) {
        const more = tooLarge.length - 1;
        const first = "“" + uploadPath(tooLarge[0]!) + "”";
        const limit = "Your server accepts up to " + formatBytes(maxFileBytes) + " for one file.";
        const message = more ? first + " and " + formatCount(more, DEFAULT_LANGUAGE) + " more are too big. " + limit : first + " is too big. " + limit;
        throw new UploadRequestError("upload_file_too_large", message);
      }

      setChecking(choices.length > 0);
      let work = target;
      const isFolder = Boolean(work?.folder && !choices.some(entry => entry.archive)) ||
        choices.some((entry) => uploadPath(entry).includes("/"));
      const staging = work?.state === "uploading" ? work : null;
      const byPath = (left: { key: string }, right: { key: string }) => left.key < right.key ? -1 : Number(left.key > right.key);
      const legacy = staging && !staging.folder ? staging : null;
      const firstIndex = reuse ? 1 : 0;
      const savedFiles = legacy?.files.slice(firstIndex) ?? [];
      const sameCount = legacy !== null && savedFiles.length === choices.length;
      const ordered = (!isFolder || sameCount) ? choices.map((entry) => ({ ...entry, key: uploadPath(entry) })).sort(byPath) : [];
      const legacyMatch = legacy && sameCount && ordered.every((entry, index) => {
        const saved = savedFiles[index];
        return saved?.path === uploadPath(entry) && saved.size === entry.file.size && saved.archive === entry.archive;
      });
      const id = await ensureDraft();
      abort.signal.throwIfAborted();
      receiptConnection = id;
      const path = endpoint(id);
      const filesChanged = () => new UploadRequestError("upload_selection_changed",
        "These aren’t the files you started with. Choose the same ones, or delete the unfinished upload and start again.");

      if ((choices.length > 0 || selectedFolder) && isFolder && !legacyMatch) {
        if (staging && (!staging.folder || Boolean(staging.reused_primary) !== reuse ||
          (primary && staging.primary_name !== primary.file.name))) throw filesChanged();
        let resume: FolderResume | undefined;
        if (staging) {
          work = await request<Upload>(path + "/" + encodeURIComponent(staging.id), { signal: abort.signal });
          const prepared = selectedFolder?.resume;
          resume = prepared?.id === work.id && prepared.digest === work.folder?.manifest_digest
            ? prepared : await readFolderResume(id, work, abort.signal);
        }
        const cursor = work?.folder?.index ?? 0;
        const omitted = new Set(work?.folder?.omitted);
        const pendingPaths = resume && new Set(resume.manifest.flatMap((file, index) => index >= cursor && !omitted.has(index) ? [file.path] : []));
        const candidates = pendingPaths ? choices.filter(choice => pendingPaths.has(uploadPath(choice))) : choices;
        const withinLimit = maxFileBytes === null || resume ? candidates
          : candidates.filter(choice => !uploadPath(choice).includes("/") || choice.file.size <= maxFileBytes);
        const oversized = candidates.length - withinLimit.length;
        const { members, unreadable } = await checkFolder(withinLimit, abort.signal, setCheckedFiles);
        const total = [...members.values()].reduce((sum, { spec }) => sum + spec.size, 0);
        const unreadableCount = unreadable + unreadableAtSelection;
        if (!resume && ![...members.keys()].some(name => name.includes("/"))) {
          throw new UploadRequestError("upload_folder_empty", oversized ? oversizedFolderWords(oversized, maxFileBytes) : fileUploadCopy.emptyFolder);
        }
        if (staging && work) {
          if (!resume) {
            work = await post<Upload>(`/_ref/connections/${encodeURIComponent(id)}/file-upload/${encodeURIComponent(staging.id)}/relist`,
              { file_count: members.size, total_bytes: total, unreadable_count: unreadableCount, oversized_count: oversized }, abort.signal);
          }
        } else {
          work = await retryBusyUpload(() => post<Upload>(path, { layout: "folder", ...(reuse ? { reuse_primary: true, reuse_from: reuseFrom } : { primary_name: primary?.file.name }),
            file_count: members.size, total_bytes: total, ...(unreadableCount && { unreadable_count: unreadableCount }), ...(oversized && { oversized_count: oversized }) }), abort.signal);
          setUpload(work);
        }
        const root = selectedFolder?.root ?? choices.map(uploadPath).find(name => name.includes("/"))?.split("/")[0];
        work = await sendFolder(id, members, work!, abort.signal, resume, root);
      } else if (ordered.length) {
        const identified = await identifyFiles(ordered, abort.signal);
        setChecking(false);
        if (staging) {
          if (!legacyMatch || !filesMatch(identified, savedFiles)) throw filesChanged();
          work = await request<Upload>(path + "/" + encodeURIComponent(staging.id), { signal: abort.signal });
        } else {
          work = await retryBusyUpload(() => post<Upload>(path, { files: identified, ...(reuse && { reuse_primary: true, reuse_from: reuseFrom }) }), abort.signal);
          setUpload(work);
        }
        setSending(true);
        try { work = await sendFiles(path, ordered.map(({ file }) => file), work, abort.signal, firstIndex); }
        finally { setSending(false); }
      }
      if (!work || (choices.length === 0 && !selectedFolder && !["complete", "wrong_key", "retry_needed"].includes(work.state))) {
        setError(fileUploadCopy.chooseFile);
        return;
      }
      const textFields = fields ? Object.fromEntries([...fields].filter((entry): entry is [string, string] => typeof entry[1] === "string")) : undefined;
      abort.signal.throwIfAborted();
      setSaving(true);
      const defer = work.state === "uploading" && (work.folder?.verify_large_files ||
        work.files.some((file) => file.archive || file.size > CONNECTION_UPLOAD_INLINE_DIGEST_BYTES));
      const url = `${path}/${encodeURIComponent(work.id)}/submit${defer ? "?defer=true" : ""}`;
      type Submission = { status: string; upload: Upload } | { pending: true };
      // The server can check or unpack for minutes. Asking twice is safe: it gives the same receipt again.
      const sendReceipt = () => post<Submission>(url, { fields: textFields }, abort.signal);
      const submitReceipt = () => continueAfterLostConnection({ send: sendReceipt, read: sendReceipt, signal: abort.signal });
      let result = await submitReceipt();
      for (let delay = 750; "pending" in result; delay = Math.min(delay * 2, 5000)) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, delay));
        abort.signal.throwIfAborted();
        result = await submitReceipt();
      }
      if (work.id === current?.id) setCurrent(result.upload);
      if (work.id !== current?.id || work.id === upload?.id) setUpload(result.upload);
      setPaused(result.status === "paused");
      const snapshot = await request<Snapshot>(path).catch(() => null);
      if (snapshot) applySnapshot(snapshot);
      if (result.status !== "paused") {
        await startSync(id, result.upload.id);
      }
      setNeedsPrimary(false);
      return true;
    } catch (caught) {
      if (abort.signal.aborted) return false;
      const problem = caught instanceof UploadRequestError ? caught : undefined;
      const code = problem?.code;
      if (code === "upload_no_reusable_primary") {
        setNeedsPrimary(true);
        if (problem?.detail) setError(problem.detail);
        return false;
      }
      if (code === "upload_selection_conflict" && receiptConnection) {
        const latest = await request<Snapshot>(endpoint(receiptConnection)).catch(() => null);
        if (latest) applySnapshot(latest);
        setError("The import changed. Check the saved files before continuing.");
        return false;
      }
      const snapshot = receiptConnection ? await request<Snapshot>(endpoint(receiptConnection)).catch(() => null) : null;
      if (snapshot) applySnapshot(snapshot);
      setError(code === "upload_disk_full"
        ? "Your server doesn’t have enough free space for these files." +
          (problem?.bytesNeeded ? " This step needs " + formatBytes(problem.bytesNeeded) + " free." : "")
        : code === "upload_busy" ? "Your server is getting another upload ready. Try again in a moment."
        : code === "upload_file_list_too_large" ? "This folder has too many files for this page. Choose a ZIP of it instead."
        : code === "upload_fields_invalid" ? "Enter the required details first."
        : code === "upload_in_use" ? "These files are being imported. Try again when that is done."
        : code === "upload_content_mismatch" ? problem?.detail ?? "One of these files changed during the upload. Choose it again."
        : code && (code.startsWith("upload_zip_") || ["upload_files_invalid", "upload_file_too_large", "upload_too_many_files",
          "upload_total_too_large", "upload_path_invalid", "upload_selection_changed", "upload_folder_empty", "upload_primary_changed", "upload_folder_unreadable"].includes(code)) ? problem?.detail ?? "Choose the files again."
        : fileUploadCopy.stopped);
      return false;
    } finally {
      if (receiptConnection && abort.signal.aborted) {
        const snapshot = await request<Snapshot>(endpoint(receiptConnection)).catch(() => null);
        if (snapshot) applySnapshot(snapshot);
      }
      transfer.current = null;
      setChecking(false);
      setSaving(false);
      setBusy(false);
    }
  }

  async function syncSaved(target = upload) {
    if (!connection || !target || busy) return;
    setError(null);
    setOtherSync(false);
    setBusy(true);
    try {
      if (target.state === "retry_needed") {
        const updated = await post<Upload>(`${endpoint(connection)}/${encodeURIComponent(target.id)}/retry`, {});
        if (target.id === current?.id) setCurrent(updated);
        if (target.id === upload?.id) setUpload(updated);
      }
      await startSync(connection, target.id);
    }
    catch (caught) { showStartError(caught); }
    finally { setBusy(false); }
  }

  function stopForNow() {
    transfer.current?.abort();
  }

  async function updateReceipt(action: "activate" | "discard", targetId = uploadId) {
    if (!connection || !targetId || busy) return false;
    setError(null);
    setBusy(true);
    try {
      await post(endpoint(connection) + "/" + encodeURIComponent(targetId) + "/" + action, {});
      applySnapshot(await request<Snapshot>(endpoint(connection)));
      return true;
    } catch (error) {
      const code = error instanceof UploadRequestError ? error.code : undefined;
      if (code === "upload_selection_conflict") {
        const latest = await request<Snapshot>(endpoint(connection)).catch(() => null);
        if (latest) applySnapshot(latest);
        setError("The import changed. Check the saved files before continuing.");
        return false;
      }
      setError(code === "upload_in_use" ? "These files are being imported. Try again when that is done." : "That didn’t work. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  return { addedSoFar, busy: busy || loading, sending, saving, starting, checking, checkedFiles, current, earlier, folderReuse, needsPrimary, storedBytes,
    connection, error, loading, loadFailed, otherSync, paused, prepareFolderResume, ready, retryLoad, stopForNow, submit, syncSaved, updateReceipt, upload };
}
