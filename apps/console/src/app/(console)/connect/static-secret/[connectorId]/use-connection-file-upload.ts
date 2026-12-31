// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ORDINARY_REQUEST_MAX_BYTES } from "pdpp-reference-implementation/hosted-ingest-limits";
import {
  CONNECTION_UPLOAD_CHUNK_BYTES as CHUNK_BYTES, CONNECTION_UPLOAD_INLINE_DIGEST_BYTES, CONNECTION_UPLOAD_MANIFEST_FILES, CONNECTION_UPLOAD_MAX_FILES, LEGACY_CONNECTION_UPLOAD_MAX_FILES,
  connectionUploadFileCountMessage, connectionUploadFileSizeMessage, connectionUploadPathKey,
} from "pdpp-reference-implementation/manual-upload-limits";
import { useEffect, useRef, useState } from "react";
import { sha256OfStream } from "@/lib/ask/engine/sha256.ts";
import { continueAfterLostConnection, keepScreenOn } from "./continue-upload.ts";
import { fileUploadSyncStartError, otherSyncInTheWay } from "./file-upload-sync-copy.ts";

const STREAM_TYPE = "application/vnd.pdpp.manual-upload";

interface FileProgress {
  readonly path: string;
  readonly size: number;
  readonly offset: number;
  readonly sha256: string;
  readonly archive?: true;
}

export interface UploadChoice { readonly file: File; readonly archive?: true }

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
  readonly earlier: readonly Upload[];
  readonly stored_bytes: number;
  readonly status: string;
}

class UploadRequestError extends Error {
  readonly code: string | undefined;
  readonly detail: string | undefined;
  constructor(code: string | undefined, detail?: string) {
    super(detail ?? "The upload could not continue.");
    this.code = code;
    this.detail = detail;
  }
}

function endpoint(connection: string) {
  return `/_ref/connections/${encodeURIComponent(connection)}/file-upload`;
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

function uploadPath(file: File) {
  return file.webkitRelativePath || file.name;
}

const encoder = new TextEncoder();

async function identifyFile(file: File, signal?: AbortSignal) {
  const path = uploadPath(file);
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
  const entries = files.map(({ file, archive }) => ({
    path: uploadPath(file), size: file.size, sha256: "0".repeat(64), ...(archive && { archive }),
  }));
  if (entries.length > LEGACY_CONNECTION_UPLOAD_MAX_FILES || encoder.encode(JSON.stringify({ files: entries })).byteLength > ORDINARY_REQUEST_MAX_BYTES) {
    throw new UploadRequestError("upload_file_list_too_large");
  }

  const identified = [];
  for (const { file, archive } of files) {
    identified.push({ ...await identifyFile(file, signal), ...(archive && { archive }) });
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
  const [cancelling, setCancelling] = useState(false);
  const [showResult, setShowResult] = useState(false);
  const transfer = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const [loading, setLoading] = useState(Boolean(connectionId));
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);

  useEffect(() => () => transfer.current?.abort(), []);

  useEffect(() => {
    if (!connectionId) return;
    const abort = new AbortController();
    async function restore(id: string) {
      try {
        const result = await request<Snapshot>(endpoint(id), { signal: abort.signal });
        if (abort.signal.aborted) return;
        setLoadFailed(false);
        applySnapshot(result);
        if ([result.current, result.upload].some((receipt) => receipt?.state === "ready" && receipt.run_id)) setShowResult(true);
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
  const ready = [current, upload].find((receipt) => receipt?.state === "ready");
  const readyId = ready?.id;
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
    const url = endpoint(connection);
    const timer = window.setInterval(() => { void refresh(url); }, 2000);
    return () => { abort.abort(); window.clearInterval(timer); };
  }, [connection, paused, runId, readyId]);

  function applySnapshot(result: Snapshot) {
    setUpload(result.upload);
    setCurrent(result.current);
    setEarlier(result.earlier);
    setStoredBytes(result.stored_bytes);
    setRunId((result.current?.state === "ready" ? result.current.run_id : null) ?? result.upload?.run_id ?? null);
    setPaused(result.status === "paused");
  }

  function showStartError(caught: unknown) {
    const code = caught instanceof UploadRequestError ? caught.code : undefined;
    setOtherSync(otherSyncInTheWay(code));
    setError(fileUploadSyncStartError(code, sourceName));
  }

  async function startSync(id: string, sourceUploadId: string) {
    const run = await post<{ run_id: string }>(`/_ref/connections/${encodeURIComponent(id)}/run`, { run_admission: "setup", source_file_upload_id: sourceUploadId });
    setRunId(run.run_id);
    setShowResult(true);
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

  async function sendFiles(path: string, files: readonly File[], initial: Upload, signal: AbortSignal) {
    let current = initial;
    for (const [index, file] of files.entries()) {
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

  async function sendFolder(path: string, files: readonly File[], initial: Upload, signal: AbortSignal) {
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
      const body = JSON.stringify(page);
      digest = bytesToHex(sha256(encoder.encode(digest + body)));
      if (end === progress.manifest_index && digest !== progress.manifest_digest) {
        throw new UploadRequestError("upload_selection_changed", "These files differ from the unfinished upload. Choose the same files or discard that upload and start again.");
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
          const file = files[index]!;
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

  async function submit(choices: readonly UploadChoice[], fields: FormData, target = upload) {
    if (busy) return;
    setBusy(true);
    const abort = new AbortController();
    transfer.current = abort;
    let receiptConnection = connection;
    setError(null);
    try {
      if (choices.length > CONNECTION_UPLOAD_MAX_FILES + 1) {
        throw new UploadRequestError("upload_too_many_files", connectionUploadFileCountMessage());
      }
      for (const { file, archive } of choices) {
        if (!archive && maxFileBytes !== null && file.size > maxFileBytes) {
          throw new UploadRequestError("upload_file_too_large", connectionUploadFileSizeMessage(uploadPath(file)));
        }
      }
      setChecking(choices.length > 0);
      let work = target;
      const isFolder = choices.some(({ file }) => file.webkitRelativePath);
      const legacy = work?.state === "uploading" && !work.folder ? work : null;
      const byPath = (left: { key: string }, right: { key: string }) => left.key < right.key ? -1 : Number(left.key > right.key);
      const sameCount = legacy?.files.length === choices.length;
      const ordered = (!isFolder || sameCount) ? choices.map((entry) => ({ ...entry, key: uploadPath(entry.file) })).sort(byPath) : [];
      const legacyMatch = legacy && sameCount && ordered.every(({ file, archive }, index) => {
        const saved = legacy.files[index];
        return saved?.path === uploadPath(file) && saved.size === file.size && saved.archive === archive;
      });
      const id = await ensureDraft();
      receiptConnection = id;
      const path = endpoint(id);
      if (isFolder && !legacyMatch) {
        const primary = choices.find(({ file, archive }) => !archive && !file.webkitRelativePath)?.file.name ?? "";
        const total = choices.reduce((sum, { file }) => sum + file.size, 0);
        if (work?.state === "uploading" && work.folder?.file_count === choices.length &&
          work.primary_name === primary && work.folder.total_bytes === total) {
          work = await request<Upload>(`${path}/${encodeURIComponent(work.id)}`, { signal: abort.signal });
        } else {
          work = await post<Upload>(path, { layout: "folder", primary_name: primary, file_count: choices.length, total_bytes: total });
          setRunId(null);
          setUpload(work);
        }
        const files = choices.map(({ file }) => ({ file, key: connectionUploadPathKey(uploadPath(file)) })).sort(byPath).map(({ file }) => file);
        work = await sendFolder(path, files, work, abort.signal);
      } else if (ordered.length) {
        const identified = await identifyFiles(ordered, abort.signal);
        setChecking(false);
        if (legacy && filesMatch(identified, legacy.files)) {
          work = await request<Upload>(`${path}/${encodeURIComponent(legacy.id)}`, { signal: abort.signal });
        } else {
          work = await post<Upload>(path, { files: identified });
          setRunId(null);
          setUpload(work);
        }
        setSending(true);
        try { work = await sendFiles(path, ordered.map(({ file }) => file), work, abort.signal); }
        finally { setSending(false); }
      }
      if (!work || (choices.length === 0 && !["complete", "wrong_key", "retry_needed"].includes(work.state))) {
        setError("Choose the file or folder to continue.");
        return;
      }
      const textFields = Object.fromEntries([...fields].filter((entry): entry is [string, string] => typeof entry[1] === "string"));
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
      setRunId(result.upload.run_id);
      const snapshot = await request<Snapshot>(path).catch(() => null);
      if (snapshot) applySnapshot(snapshot);
      if (result.status !== "paused") {
        try { await startSync(id, result.upload.id); }
        catch (caught) { showStartError(caught); }
      }
      return true;
    } catch (caught) {
      if (abort.signal.aborted) return false;
      const problem = caught instanceof UploadRequestError ? caught : undefined;
      const code = problem?.code;
      const snapshot = receiptConnection ? await request<Snapshot>(endpoint(receiptConnection)).catch(() => null) : null;
      if (snapshot) applySnapshot(snapshot);
      const names = (snapshot?.earlier ?? earlier).flatMap((receipt) => receipt.primary_name ? [receipt.primary_name] : []);
      setError(code === "upload_disk_full" ? names.length > 0
        ? `The server doesn’t have enough free space. You can remove earlier files to make room: ${names.join(", ")}.`
        : "The server doesn’t have enough free space for these files."
        : code === "upload_file_list_too_large" ? "This folder has too many file names to send at once. Use a ZIP instead."
        : code === "upload_fields_invalid" ? "Fill in the required fields for these files."
        : code === "upload_in_use" ? "Wait for the sync using these files to finish, then try again."
        : code === "upload_content_mismatch" ? problem?.detail ?? "One of the files changed during upload. Choose it again to start a new transfer."
        : code && (code.startsWith("upload_zip_") || ["upload_files_invalid", "upload_file_too_large", "upload_too_many_files",
          "upload_total_too_large", "upload_path_invalid", "upload_selection_changed"].includes(code)) ? problem?.detail ?? "Choose the files again."
        : "The transfer or sync couldn’t continue. Try again to pick up where you left off.");
      return false;
    } finally {
      transfer.current = null;
      setChecking(false);
      setBusy(false);
    }
  }

  async function syncSaved(target = upload) {
    if (!connection || !target || busy) return;
    setError(null);
    setBusy(true);
    try {
      if (target.state === "retry_needed") {
        const updated = await post<Upload>(`${endpoint(connection)}/${encodeURIComponent(target.id)}/retry`, {});
        if (target.id === current?.id) setCurrent(updated);
        if (target.id === upload?.id) setUpload(updated);
        setRunId(null);
      }
      await startSync(connection, target.id);
    }
    catch (caught) { showStartError(caught); }
    finally { setBusy(false); }
  }

  async function updateReceipt(action: "activate" | "discard", targetId = uploadId, interrupt = false) {
    if (!connection || !targetId || (!interrupt && busy)) return false;
    setError(null);
    if (interrupt) {
      setCancelling(true);
      transfer.current?.abort();
    } else {
      setBusy(true);
    }
    try {
      const url = `${endpoint(connection)}/${encodeURIComponent(targetId)}/${action}`;
      // Aborting fetch lets the server release the writer. Its close can
      // arrive just after this request, so retry only lock contention.
      for (let attempt = 0; ; attempt++) {
        try { await post(url, {}); break; }
        catch (error) {
          if (!interrupt || !(error instanceof UploadRequestError) || error.code !== "upload_busy" || attempt >= 6) throw error;
          await new Promise<void>((resolve) => window.setTimeout(resolve, 100 * (attempt + 1)));
        }
      }
      applySnapshot(await request<Snapshot>(endpoint(connection)));
      setShowResult(false);
      return true;
    } catch (error) {
      const code = error instanceof UploadRequestError ? error.code : undefined;
      setError(code === "upload_in_use" ? "These files are in use. Try again after the sync ends." : "The saved files couldn’t be updated. Try again.");
      return false;
    } finally {
      setCancelling(false);
      if (!interrupt) setBusy(false);
    }
  }

  return { busy: busy || loading || cancelling, sending, showResult, checking, current, earlier, storedBytes, connection, error, loading, loadFailed, otherSync, paused, ready, runId, retryLoad, submit, syncSaved, updateReceipt, upload };
}
