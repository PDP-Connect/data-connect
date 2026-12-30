"use client";

import { useEffect, useState } from "react";

const CHUNK_BYTES = 8 * 1024 * 1024;
const STREAM_TYPE = "application/vnd.pdpp.manual-upload";

interface FileProgress {
  readonly path: string;
  readonly size: number;
  readonly offset: number;
  readonly modified?: number;
}

interface Upload {
  readonly files: readonly FileProgress[];
  readonly id: string;
  readonly run_id: string | null;
  readonly state: "uploading" | "complete" | "ready" | "opened" | "wrong_key" | "retry_needed";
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

function filesMatch(files: readonly File[], progress: readonly FileProgress[]) {
  return files.length === progress.length && files.every((file, index) => {
    const previous = progress[index];
    return previous?.path === (file.webkitRelativePath || file.name) && previous.size === file.size && previous.modified === file.lastModified;
  });
}

export function useConnectionFileUpload({ connectionId, connectorId, displayName }: {
  connectionId?: string | undefined;
  connectorId: string;
  displayName?: string | undefined;
}) {
  const [connection, setConnection] = useState(connectionId);
  const [upload, setUpload] = useState<Upload | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(Boolean(connectionId));
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);

  useEffect(() => {
    if (!connectionId) return;
    const abort = new AbortController();
    async function restore(id: string) {
      try {
        const result = await request<{ upload: Upload | null; status: string }>(endpoint(id), { signal: abort.signal });
        if (abort.signal.aborted) return;
        setUpload(result.upload);
        setRunId(result.upload?.run_id ?? null);
        setPaused(result.status === "paused");
      } catch {
        if (!abort.signal.aborted) setError("Saved upload progress couldn’t be loaded. Refresh this page to try again.");
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    }
    void restore(connectionId);
    return () => abort.abort();
  }, [connectionId]);

  const uploadId = upload?.id;
  const state = upload?.state;
  useEffect(() => {
    if (state !== "ready" || !connection || !uploadId || !runId || paused) return;
    const abort = new AbortController();
    async function refresh(url: string) {
      try {
        const current = await request<Upload>(url, { signal: abort.signal });
        if (!abort.signal.aborted) setUpload(current);
      } catch {
        // Leave the current receipt visible while the sync is still reachable through its link.
      }
    }
    const url = `${endpoint(connection)}/${encodeURIComponent(uploadId)}`;
    const timer = window.setInterval(() => { void refresh(url); }, 2000);
    return () => { abort.abort(); window.clearInterval(timer); };
  }, [connection, paused, runId, state, uploadId]);

  async function startSync(id: string) {
    const run = await post<{ run_id: string }>(`/_ref/connections/${encodeURIComponent(id)}/run`, {});
    setRunId(run.run_id);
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

  async function sendFiles(path: string, files: readonly File[], initial: Upload) {
    let current = initial;
    for (const [index, file] of files.entries()) {
      let offset = current.files[index]?.offset ?? 0;
      while (offset < file.size) {
        const next = await request<Upload>(`${path}/${encodeURIComponent(current.id)}/chunk?index=${index}&offset=${offset}`, {
          body: file.slice(offset, offset + CHUNK_BYTES), headers: { "content-type": STREAM_TYPE }, method: "POST",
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

  async function submit(files: readonly File[], fields: FormData) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const id = await ensureDraft();
      const path = endpoint(id);
      let work = upload;
      if (files.length > 0) {
        if (work?.state === "uploading" && filesMatch(files, work.files)) {
          work = await request<Upload>(`${path}/${encodeURIComponent(work.id)}`);
        } else {
          work = await post<Upload>(path, { files: files.map((file) => ({ path: file.webkitRelativePath || file.name, size: file.size, modified: file.lastModified })) });
          setRunId(null);
          setUpload(work);
        }
        work = await sendFiles(path, files, work);
      }
      if (!work || (files.length === 0 && !["complete", "wrong_key", "retry_needed"].includes(work.state))) {
        setError("Choose the file or folder to continue.");
        return;
      }
      const result = await post<{ status: string; upload: Upload }>(`${path}/${encodeURIComponent(work.id)}/submit`, { fields: Object.fromEntries(fields) });
      setUpload(result.upload);
      setPaused(result.status === "paused");
      if (result.status !== "paused") await startSync(id);
      return true;
    } catch (caught) {
      const code = caught instanceof UploadRequestError ? caught.code : undefined;
      setError(code === "upload_disk_full" ? "The server doesn’t have enough free space for these files."
        : code === "upload_fields_invalid" ? "Fill in the required fields for these files."
        : code === "upload_files_invalid" || code === "upload_file_too_large" ? "Check the selected file type and size."
        : "The transfer or sync couldn’t continue. Try again to pick up where you left off.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function syncSaved() {
    if (!connection || busy) return;
    setError(null);
    setBusy(true);
    try { await startSync(connection); }
    catch { setError("The files were saved. The sync couldn’t start. Try again."); }
    finally { setBusy(false); }
  }

  return { busy: busy || loading, connection, error, paused, runId, submit, syncSaved, upload };
}
