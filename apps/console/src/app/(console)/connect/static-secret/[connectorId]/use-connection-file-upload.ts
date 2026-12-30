// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { ORDINARY_REQUEST_MAX_BYTES } from "pdpp-reference-implementation/hosted-ingest-limits";
import { CONNECTION_UPLOAD_MAX_FILES } from "pdpp-reference-implementation/manual-upload-limits";
import { useEffect, useRef, useState } from "react";
import { sha256OfStream } from "@/lib/ask/engine/sha256.ts";

const CHUNK_BYTES = 8 * 1024 * 1024;
const STREAM_TYPE = "application/vnd.pdpp.manual-upload";

interface FileProgress {
  readonly path: string;
  readonly size: number;
  readonly offset: number;
  readonly sha256: string;
  readonly archive?: true;
}

export interface UploadChoice { readonly file: File; readonly archive?: true }

interface Upload {
  readonly files: readonly FileProgress[];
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
  constructor(code: string | undefined) {
    super("The upload could not continue.");
    this.code = code;
  }
}

function endpoint(connection: string) {
  return `/_ref/connections/${encodeURIComponent(connection)}/file-upload`;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const value = await response.json().catch(() => null);
  if (!response.ok || value === null) throw new UploadRequestError(value?.error?.code);
  return value as T;
}

function post<T>(url: string, value: unknown): Promise<T> {
  return request<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
}

function filesMatch(files: readonly Omit<FileProgress, "offset">[], progress: readonly FileProgress[]) {
  return files.length === progress.length && files.every((file, index) => {
    const previous = progress[index];
    return previous?.path === file.path && previous.size === file.size && previous.sha256 === file.sha256 && previous.archive === file.archive;
  });
}

export async function identifyFiles(files: readonly UploadChoice[]): Promise<Omit<FileProgress, "offset">[]> {
  const entries = files.map(({ file, archive }) => ({
    path: file.webkitRelativePath || file.name, size: file.size, sha256: "0".repeat(64), ...(archive && { archive }),
  }));
  if (entries.length > CONNECTION_UPLOAD_MAX_FILES || new TextEncoder().encode(JSON.stringify({ files: entries })).byteLength > ORDINARY_REQUEST_MAX_BYTES) {
    throw new UploadRequestError("upload_file_list_too_large");
  }

  const identified = [];
  for (const [index, { file, archive }] of files.entries()) {
    const { sha256, bytes } = await sha256OfStream(file.stream());
    if (bytes !== file.size) throw new UploadRequestError("upload_content_mismatch");
    identified.push({ ...entries[index]!, sha256, ...(archive && { archive }) });
  }
  return identified;
}

export function useConnectionFileUpload({ connectionId, connectorId, displayName }: {
  connectionId?: string | undefined;
  connectorId: string;
  displayName?: string | undefined;
}) {
  const [connection, setConnection] = useState(connectionId);
  const [upload, setUpload] = useState<Upload | null>(null);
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
        const next = await request<Upload>(`${path}/${encodeURIComponent(current.id)}/chunk?index=${index}&offset=${offset}`, {
          body: file.slice(offset, offset + CHUNK_BYTES), headers: { "content-type": STREAM_TYPE }, method: "POST", signal,
        });
        const written = next.files[index]?.offset ?? offset;
        if (written <= offset) throw new UploadRequestError(undefined);
        offset = written;
        current = next;
        setUpload(current);
      }
    }
    return current;
  }

  async function submit(choices: readonly UploadChoice[], fields: FormData, target = upload) {
    const files = [...choices].sort(({ file: left }, { file: right }) => {
      const a = left.webkitRelativePath || left.name;
      const b = right.webkitRelativePath || right.name;
      return a < b ? -1 : Number(a > b);
    });
    if (busy) return;
    setBusy(true);
    const abort = new AbortController();
    transfer.current = abort;
    let receiptConnection = connection;
    setError(null);
    try {
      setChecking(files.length > 0);
      const identified = await identifyFiles(files);
      setChecking(false);
      const id = await ensureDraft();
      receiptConnection = id;
      const path = endpoint(id);
      let work = target;
      if (files.length > 0) {
        if (work?.state === "uploading" && filesMatch(identified, work.files)) {
          work = await request<Upload>(`${path}/${encodeURIComponent(work.id)}`);
        } else {
          work = await post<Upload>(path, { files: identified });
          setRunId(null);
          setUpload(work);
        }
        setSending(true);
        try { work = await sendFiles(path, files.map(({ file }) => file), work, abort.signal); }
        finally { setSending(false); }
      }
      if (!work || (files.length === 0 && !["complete", "wrong_key", "retry_needed"].includes(work.state))) {
        setError("Choose the file or folder to continue.");
        return;
      }
      const textFields = Object.fromEntries([...fields].filter((entry): entry is [string, string] => typeof entry[1] === "string"));
      const result = await post<{ status: string; upload: Upload }>(`${path}/${encodeURIComponent(work.id)}/submit`, { fields: textFields });
      if (work.id === current?.id) setCurrent(result.upload);
      if (work.id !== current?.id || work.id === upload?.id) setUpload(result.upload);
      setPaused(result.status === "paused");
      setRunId(result.upload.run_id);
      const snapshot = await request<Snapshot>(path).catch(() => null);
      if (snapshot) applySnapshot(snapshot);
      if (result.status !== "paused") {
        try { await startSync(id, result.upload.id); }
        catch { setError("The files were saved. The sync couldn’t start. Try again."); }
      }
      return true;
    } catch (caught) {
      if (abort.signal.aborted) return false;
      const code = caught instanceof UploadRequestError ? caught.code : undefined;
      const snapshot = receiptConnection ? await request<Snapshot>(endpoint(receiptConnection)).catch(() => null) : null;
      if (snapshot) applySnapshot(snapshot);
      const names = (snapshot?.earlier ?? earlier).flatMap((receipt) => receipt.primary_name ? [receipt.primary_name] : []);
      setError(code === "upload_disk_full" ? names.length > 0
        ? `The server doesn’t have enough free space. You can remove earlier files to make room: ${names.join(", ")}.`
        : "The server doesn’t have enough free space for these files."
        : code === "upload_file_list_too_large" ? "This folder has too many file names to send at once. Use a ZIP instead."
        : code === "upload_fields_invalid" ? "Fill in the required fields for these files."
        : code === "upload_in_use" ? "Wait for the sync using these files to finish, then try again."
        : code === "upload_content_mismatch" ? "One of the files changed during upload. Choose it again to start a new transfer."
        : code === "upload_zip_invalid" ? "Choose a ZIP containing one folder and no links."
        : code === "upload_files_invalid" || code === "upload_file_too_large" ? "Check the selected file type and size."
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
    catch { setError("The files were saved. The sync couldn’t start. Try again."); }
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

  return { busy: busy || loading || cancelling, sending, showResult, checking, current, earlier, storedBytes, connection, error, loading, loadFailed, paused, ready, runId, retryLoad, submit, syncSaved, updateReceipt, upload };
}
