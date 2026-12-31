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
import { formatBytes } from "../../../sources/add/connect-copy.ts";
import { sha256OfStream } from "@/lib/ask/engine/sha256.ts";
import { continueAfterLostConnection, keepScreenOn } from "./continue-upload.ts";
import { fileUploadCopy } from "./file-upload-copy.ts";
import { fileUploadSyncStartError, otherSyncInTheWay } from "./file-upload-sync-copy.ts";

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
  };
  readonly id: string;
  readonly run_id: string | null;
  readonly waiting_for_sign_in?: true;
  readonly reused_primary?: true;
  readonly backup_id?: string;
  readonly records_copied?: number;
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
  readonly earlier: readonly Upload[];
  readonly stored_bytes: number;
  readonly status: string;
  readonly folder_reuse?: boolean;
}

class UploadRequestError extends Error {
  readonly code: string | undefined;
  readonly detail: string | undefined;
  constructor(code: string | undefined, detail?: string) {
    super(detail ?? fileUploadCopy.stopped);
    this.code = code;
    this.detail = detail;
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
  if (!response.ok || value === null) throw new UploadRequestError(value?.error?.code ?? (response.status >= 502 ? "server_away" : undefined), value?.error?.message);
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
    if (!connectionId) return;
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
    void restore(connectionId);
    return () => abort.abort();
  }, [connectionId, loadAttempt]);

  function retryLoad() {
    setLoadFailed(false);
    setLoading(true);
    setLoadAttempt((attempt) => attempt + 1);
  }

  // A phone that goes to sleep stops the upload, and a large folder takes longer than its screen stays on.
  const working = checking || sending;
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

  function applySnapshot(result: Snapshot) {
    const selected = result.run_upload ?? result.upload;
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
      const run = await post<{ run_id: string }>(`/_ref/connections/${encodeURIComponent(id)}/run`, {
        run_admission: "setup", source_file_upload_id: sourceUploadId,
      });
      function markClaimed(receipt: Upload | null) {
        return receipt?.id === sourceUploadId && receipt.state === "ready" && !receipt.run_id
          ? { ...receipt, run_id: run.run_id } : receipt;
      }
      setUpload(markClaimed);
      setCurrent(markClaimed);
    } catch (caught) {
      const snapshot = await request<Snapshot>(snapshotEndpoint(id)).catch(() => null);
      if (snapshot) applySnapshot(snapshot);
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

  async function sendFolder(path: string, files: readonly UploadChoice[], initial: Upload, signal: AbortSignal) {
    let work = initial;
    const progress = initial.folder!;
    const url = `${path}/${encodeURIComponent(initial.id)}`;
    let digest = "";
    for (let index = 0; index < files.length; index += CONNECTION_UPLOAD_MANIFEST_FILES) {
      const end = Math.min(files.length, index + CONNECTION_UPLOAD_MANIFEST_FILES);
      const page = [];
      for (let start = index; start < end; start += 16) {
        const group = files.slice(start, Math.min(end, start + 16));
        page.push(...await Promise.all(group.map((file) => identifyFile(file, signal))));
      }
      setCheckedFiles(end);
      const body = JSON.stringify(page);
      digest = bytesToHex(sha256(encoder.encode(digest + body)));
      if (end === progress.manifest_index && digest !== progress.manifest_digest) {
        throw new UploadRequestError("upload_selection_changed", "These aren’t the files you started with. Choose the same ones, or delete the unfinished upload and start again.");
      }
      if (index < progress.manifest_index) continue;
      work = await chunk(url, `part=manifest&index=${index}`, body, signal);
      setUpload(work);
    }

    setChecking(false);
    setSending(true);
    try {
      let place = work.folder!;
      while (place.index < files.length) {
        const end = Math.min(files.length, (Math.floor(place.index / CONNECTION_UPLOAD_MANIFEST_FILES) + 1) * CONNECTION_UPLOAD_MANIFEST_FILES);
        let remaining = CHUNK_BYTES;
        let offset = place.offset;
        const slices = [];
        for (let index = place.index; index < end && remaining > 0; index++) {
          const file = files[index]!.file;
          const bytes = Math.min(file.size - offset, remaining);
          if (bytes) slices.push(file.slice(offset, offset + bytes));
          remaining -= bytes;
          offset = 0;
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

  async function submit(choices: readonly UploadChoice[], fields: FormData | null, target = upload, reuseFrom?: string) {
    if (busy || transfer.current) return;
    setBusy(true);
    const abort = new AbortController();
    transfer.current = abort;
    let receiptConnection = connection;
    setError(null);
    setCheckedFiles(0);
    try {
      const primary = choices.find((entry) => !entry.archive && !uploadPath(entry).includes("/"));
      const reuse = choices.length > 0 && !primary;
      const folderCount = choices.length - Number(Boolean(primary));
      if (folderCount > CONNECTION_UPLOAD_MAX_FILES) {
        throw new UploadRequestError("upload_too_many_files", "This folder has " + formatCount(folderCount, DEFAULT_LANGUAGE) +
          " files. The most is 100,000. Choose a smaller folder.");
      }
      const tooLarge = maxFileBytes === null ? [] : choices.filter(({ file, archive }) => !archive && file.size > maxFileBytes);
      if (tooLarge.length > 0 && maxFileBytes !== null) {
        const more = tooLarge.length - 1;
        const first = "“" + uploadPath(tooLarge[0]!) + "”";
        const limit = "Your server accepts up to " + formatBytes(maxFileBytes) + " for one file.";
        const message = more ? first + " and " + formatCount(more, DEFAULT_LANGUAGE) + " more are too big. " + limit : first + " is too big. " + limit;
        throw new UploadRequestError("upload_file_too_large", message);
      }

      setChecking(choices.length > 0);
      let work = target;
      const isFolder = choices.some((entry) => uploadPath(entry).includes("/"));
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

      if (isFolder && !legacyMatch) {
        const total = choices.reduce((sum, { file }) => sum + file.size, 0);
        if (staging) {
          if (!staging.folder || Boolean(staging.reused_primary) !== reuse || staging.folder.file_count !== choices.length ||
            staging.folder.total_bytes !== total || (primary && staging.primary_name !== primary.file.name)) throw filesChanged();
          work = await request<Upload>(path + "/" + encodeURIComponent(staging.id), { signal: abort.signal });
        } else {
          work = await post<Upload>(path, { layout: "folder", ...(reuse ? { reuse_primary: true, reuse_from: reuseFrom } : { primary_name: primary?.file.name }),
            file_count: choices.length, total_bytes: total });
          setUpload(work);
        }
        const files = choices.map((entry) => ({ ...entry, key: connectionUploadPathKey(uploadPath(entry)) })).sort(byPath);
        work = await sendFolder(path, files, work, abort.signal);
      } else if (ordered.length) {
        const identified = await identifyFiles(ordered, abort.signal);
        setChecking(false);
        if (staging) {
          if (!legacyMatch || !filesMatch(identified, savedFiles)) throw filesChanged();
          work = await request<Upload>(path + "/" + encodeURIComponent(staging.id), { signal: abort.signal });
        } else {
          work = await post<Upload>(path, { files: identified, ...(reuse && { reuse_primary: true, reuse_from: reuseFrom }) });
          setUpload(work);
        }
        setSending(true);
        try { work = await sendFiles(path, ordered.map(({ file }) => file), work, abort.signal, firstIndex); }
        finally { setSending(false); }
      }
      if (!work || (choices.length === 0 && !["complete", "wrong_key", "retry_needed"].includes(work.state))) {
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
      const submitReceipt = () => post<Submission>(url, { fields: textFields }, abort.signal);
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
      const names = (snapshot?.earlier ?? earlier).flatMap((receipt) => receipt.primary_name ? [receipt.primary_name] : []);
      setError(code === "upload_disk_full" ? names.length > 0
        ? "Your server is full. Remove earlier files to make room: " + names.join(", ") + "."
        : "Your server doesn’t have enough space for these files."
        : code === "upload_file_list_too_large" ? "This folder has too many files for this page. Choose a ZIP of it instead."
        : code === "upload_fields_invalid" ? "Enter the required details first."
        : code === "upload_in_use" ? "These files are being imported. Try again when that is done."
        : code === "upload_content_mismatch" ? problem?.detail ?? "One of these files changed during the upload. Choose it again."
        : code && (code.startsWith("upload_zip_") || ["upload_files_invalid", "upload_file_too_large", "upload_too_many_files",
          "upload_total_too_large", "upload_path_invalid", "upload_selection_changed"].includes(code)) ? problem?.detail ?? "Choose the files again."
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
      setError(code === "upload_in_use" ? "These files are being imported. Try again when that is done." : "That didn’t work. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  return { busy: busy || loading, sending, saving, starting, checking, checkedFiles, current, earlier, folderReuse, needsPrimary, storedBytes,
    connection, error, loading, loadFailed, otherSync, paused, ready, retryLoad, stopForNow, submit, syncSaved, updateReceipt, upload };
}
