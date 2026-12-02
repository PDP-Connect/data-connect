"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ReactNode, type SyntheticEvent, useState } from "react";
import { MAX_MANUAL_IMPORT_FILES } from "../../../../../../../../reference-implementation/server/manual-upload-limits.ts";
import { FilePicker } from "../../../components/file-picker.tsx";
import { accountCopy, acceptedFilesLine, fileCopy, fileFormatCopy, fileRejectionCopy, formatBytes } from "../../../sources/add/connect-copy.ts";
import { StartFailed } from "../../../sources/add/connect-parts.tsx";
import { Button } from "../../../components/button.tsx";
import { Field } from "../../../components/field.tsx";
import { recordCountLabel } from "../../../lib/record-count-label.ts";
import { firstSyncWords } from "../../../lib/source-status-words.ts";

interface ManualUploadSetupForForm {
  accepted_file_extensions: string[];
  accepted_file_names: string[];
  connector_id: string;
  display_name: string;
  help_text?: string | null;
  help_url?: string | null;
  large_file_fallback?: string | null;
  max_file_bytes?: number | null;
  validation_expectations: string[];
}

interface ExistingManualUploadSource {
  connection_id: string;
  detail: string;
  display_name: string;
}

interface ManualUploadPreview {
  detectedFormat: string | null;
  duplicateConnectionId: string | null;
  estimatedRecords: number | null;
  nextStep: "confirm_import" | "show_status";
  uploadedFileName: string;
}

interface UploadState {
  message?: string;
  ok: boolean | null;
  preview?: ManualUploadPreview;
  progress?: {
    currentFile: number;
    fileName: string;
    percent: number | null;
    phase: "importing" | "running" | "uploading" | "validating" | "waiting";
    totalFiles: number;
  };
}

interface ValidationWire {
  detected_format?: string | null;
  estimated_points?: number | null;
  estimated_records?: number | null;
  estimated_segments?: number | null;
}

interface ManualUploadValidationPreviewWire {
  connector_id: string;
  duplicate: { connection_id: string } | null;
  next_step: { kind: "confirm_import" | "show_status" };
  object: "manual_upload_validation_preview";
  uploaded_file_name: string;
  validation?: ValidationWire | null;
}

interface ManualUploadArtifactWire {
  artifact_id: string;
  batch_id?: string | null;
  connection_id?: string | null;
  connector_id: string;
  error?: { code?: string } | null;
  file_name: string;
  next_step: {
    kind: "choose_another_file" | "complete_set" | "poll_artifact" | "run_connection" | "show_status";
    url: string;
  };
  object: "manual_upload_artifact";
  status: "duplicate" | "failed" | "staged" | "uploaded" | "validating";
}

function PreviewCard({ name, preview }: { name: string; preview: ManualUploadPreview }) {
  const duplicate = preview.nextStep === "show_status";
  return (
    <div className="rounded-md border border-border/80 bg-background px-4 py-3" data-testid="manual-upload-preview">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="pdpp-eyebrow text-muted-foreground">File check</p>
          <p className="pdpp-body mt-1 font-medium text-foreground">{preview.uploadedFileName}</p>
        </div>
        <span className="pdpp-caption rounded-sm bg-muted px-2 py-1 text-muted-foreground">
          {duplicate ? "Already imported" : "Ready to import"}
        </span>
      </div>
      <p className="pdpp-caption mt-3 text-muted-foreground">
        {fileFormatCopy(preview.detectedFormat, name)}
        {preview.estimatedRecords === null ? null : ` · About ${recordCountLabel(preview.estimatedRecords)}`}
      </p>
      {duplicate && preview.duplicateConnectionId ? (
        <a
          className="pdpp-caption mt-3 inline-flex min-h-11 items-center underline decoration-dotted underline-offset-4"
          href={`/connect/status/${encodeURIComponent(preview.duplicateConnectionId)}`}
        >
          Open existing receipt
        </a>
      ) : null}
    </div>
  );
}

function progressPhaseLabel(phase: NonNullable<UploadState["progress"]>["phase"]): string {
  switch (phase) {
    case "importing":
      return "Importing file";
    case "running":
      return "Starting import";
    case "uploading":
      return "Uploading file";
    case "validating":
      return "Checking file";
    case "waiting":
      return "Preparing file";
    default:
      return "Preparing file";
  }
}

function ProgressCard({ progress }: { progress: NonNullable<UploadState["progress"]> }) {
  const phase = progressPhaseLabel(progress.phase);
  return (
    <div className="border-b border-border py-3" data-testid="manual-upload-progress">
      <p className="pdpp-caption font-medium text-foreground">
        {phase} {progress.currentFile} of {progress.totalFiles}
      </p>
      <p className="pdpp-caption mt-1 break-words text-muted-foreground">{progress.fileName}</p>
      {progress.percent === null ? null : (
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-foreground" style={{ width: `${Math.max(0, Math.min(100, progress.percent))}%` }} />
        </div>
      )}
    </div>
  );
}

function validationToPreview(preview: ManualUploadValidationPreviewWire): UploadState {
  const { validation } = preview;
  const points = validation?.estimated_points;
  const segments = validation?.estimated_segments;
  return {
    ok: true,
    preview: {
      detectedFormat: validation?.detected_format ?? null,
      duplicateConnectionId: preview.duplicate?.connection_id ?? null,
      estimatedRecords: validation?.estimated_records ??
        (typeof points === "number" && typeof segments === "number" ? points + segments : null),
      nextStep: preview.next_step.kind,
      uploadedFileName: preview.uploaded_file_name,
    },
  };
}

function acceptedFile(file: File, setup: ManualUploadSetupForForm): boolean {
  if (setup.accepted_file_names.length === 0 && setup.accepted_file_extensions.length === 0) {
    return true;
  }
  const lowerName = file.name.toLowerCase();
  const names = new Set(setup.accepted_file_names.map((name) => name.toLowerCase()));
  return names.has(lowerName) || setup.accepted_file_extensions.some((extension) => lowerName.endsWith(extension));
}

function fileRejectedMessage(file: File, setup: ManualUploadSetupForForm): string | null {
  if (!acceptedFile(file, setup)) {
    return fileRejectionCopy("import_file_name_rejected", setup.display_name);
  }
  const maxFileBytes = setup.max_file_bytes;
  if (maxFileBytes && file.size > maxFileBytes) {
    const fallback = setup.large_file_fallback ? ` ${setup.large_file_fallback}` : "";
    return `This file is ${formatBytes(file.size)}. The upload limit is ${formatBytes(maxFileBytes)}.${fallback}`;
  }
  return null;
}

function selectedFiles(form: HTMLFormElement): File[] {
  const input = form.elements.namedItem("import_file");
  if (!(input instanceof HTMLInputElement)) {
    return [];
  }
  return Array.from(input.files ?? []);
}

function targetFromForm(
  form: HTMLFormElement
): { connectionId: string | null; displayName: string | null } | { error: string } {
  const fixed = form.elements.namedItem("connection_id");
  if (fixed instanceof HTMLInputElement && fixed.value.trim()) {
    return { connectionId: fixed.value.trim(), displayName: null };
  }
  const sourceTarget = new FormData(form).get("source_target");
  if (sourceTarget === "existing") {
    const existing = form.elements.namedItem("existing_connection_id");
    if (!((existing instanceof HTMLSelectElement || existing instanceof HTMLInputElement) && existing.value.trim())) {
      return { error: "Choose an existing source, or switch back to creating a new source." };
    }
    return { connectionId: existing.value.trim(), displayName: null };
  }
  const label = form.elements.namedItem("display_name");
  return { connectionId: null, displayName: label instanceof HTMLInputElement ? label.value.trim() || null : null };
}

function statusHref(connectionId: string, runId: string | null): string {
  const query = new URLSearchParams();
  if (runId) {
    query.set("run_id", runId);
  }
  const suffix = query.toString();
  return `/connect/status/${encodeURIComponent(connectionId)}${suffix ? `?${suffix}` : ""}`;
}

function ownerLoginHref(): string {
  return `/owner/login?return_to=${encodeURIComponent(`${window.location.pathname}${window.location.search}`)}`;
}

class ManualUploadRejected extends Error {
  readonly code: string | undefined;

  constructor(code?: string, fallback?: string) {
    super(fallback);
    this.code = code;
  }
}

function rejectionFromResponse(text: string, fallback?: string): ManualUploadRejected {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } } | null;
    const code = parsed?.error?.code;
    return new ManualUploadRejected(typeof code === "string" ? code : undefined, fallback);
  } catch {
    return new ManualUploadRejected(undefined, fallback);
  }
}

function sendRawFile<T>(
  path: string,
  file: File,
  options: {
    connectionId?: string | null;
    /** Required, not defaulted: the RS's streaming-only manual-upload routes
     *  gate on this exact content type, and a silent
     *  "application/octet-stream" fallback here previously fell through to
     *  the wildcard whole-buffer parser undetected (final-redteam-0810 #2,
     *  the Preview button specifically). A missing value must fail to
     *  compile, not silently downgrade every future caller to that path. */
    contentType: string;
    displayName?: string | null;
    deferPublication?: boolean;
    onProgress: (percent: number | null) => void;
  }
): Promise<T> {
  const url = new URL(path, window.location.origin);
  url.searchParams.set("file_name", file.name);
  if (options.connectionId) {
    url.searchParams.set("connection_id", options.connectionId);
  }
  if (options.deferPublication) url.searchParams.set("defer_publication", "true");
  if (options.displayName) {
    url.searchParams.set("display_name", options.displayName);
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url.toString());
    xhr.withCredentials = true;
    xhr.setRequestHeader("Accept", "application/json");
    xhr.setRequestHeader("Content-Type", options.contentType);
    xhr.upload.onprogress = (event) => {
      options.onProgress(event.lengthComputable ? Math.round((event.loaded / event.total) * 100) : null);
    };
    xhr.onload = () => {
      if (xhr.status === 401) {
        window.location.href = ownerLoginHref();
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(rejectionFromResponse(xhr.responseText));
        return;
      }
      try {
        resolve(JSON.parse(xhr.responseText) as T);
      } catch (err) {
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error("Manual upload failed before the reference server responded."));
    xhr.send(file);
  });
}

async function pollArtifactStatus(
  artifactId: string,
  options: {
    currentFile: number;
    fileName: string;
    totalFiles: number;
    update: (progress: NonNullable<UploadState["progress"]>) => void;
  }
): Promise<ManualUploadArtifactWire> {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    // Status polling: each attempt reads the artifact's current processing
    // status, which only advances between requests, so parallel attempts
    // would just poll the same in-flight state repeatedly.
    // biome-ignore lint/performance/noAwaitInLoops: see comment above.
    const res = await fetch(`/_ref/manual-upload/artifacts/${encodeURIComponent(artifactId)}`, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    const text = await res.text();
    if (res.status === 401) {
      window.location.href = ownerLoginHref();
      return {
        artifact_id: artifactId,
        connector_id: "",
        file_name: options.fileName,
        next_step: { kind: "poll_artifact", url: "" },
        object: "manual_upload_artifact",
        status: "failed",
      };
    }
    if (!res.ok) {
      throw rejectionFromResponse(text);
    }
    const artifact = JSON.parse(text) as ManualUploadArtifactWire;
    if (artifact.status === "staged" || artifact.status === "duplicate" || artifact.status === "failed") {
      return artifact;
    }
    options.update({
      currentFile: options.currentFile,
      fileName: options.fileName,
      percent: null,
      phase: "waiting",
      totalFiles: options.totalFiles,
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Manual upload validation is still running. Open the source status page to check again.");
}

async function startImportRun(connectionId: string, importSetId?: string | null): Promise<{ run_id?: string | null }> {
  const res = await fetch(`/_ref/connections/${encodeURIComponent(connectionId)}/run`, {
    body: JSON.stringify({ run_admission: "setup", ...(importSetId ? { import_set_id: importSetId } : {}) }),
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const text = await res.text();
  if (res.status === 401) {
    window.location.href = ownerLoginHref();
    return {};
  }
  if (!res.ok) {
    throw rejectionFromResponse(text, "Couldn’t start reading the export");
  }
  return text ? (JSON.parse(text) as { run_id?: string | null }) : {};
}

type SetUploadState = (state: UploadState) => void;

interface UploadTarget {
  connectionId: string | null;
  displayName: string | null;
}

interface PreparedSubmission {
  files: File[];
  intent: "import" | "preview";
  target: UploadTarget;
}

function submitIntent(event: SyntheticEvent<HTMLFormElement>): PreparedSubmission["intent"] {
  const { submitter } = event.nativeEvent as SubmitEvent;
  return submitter instanceof HTMLButtonElement && submitter.value === "preview" ? "preview" : "import";
}

function selectedFilesError(files: File[], setup: ManualUploadSetupForForm): string | null {
  if (files.length === 0) {
    return "Choose at least one import file.";
  }
  if (files.length > MAX_MANUAL_IMPORT_FILES) {
    return `Choose up to ${MAX_MANUAL_IMPORT_FILES} files for one import.`;
  }
  for (const file of files) {
    const rejection = fileRejectedMessage(file, setup);
    if (rejection) {
      return rejection;
    }
  }
  return null;
}

function prepareSubmission(
  event: SyntheticEvent<HTMLFormElement>,
  setup: ManualUploadSetupForForm
): { error: string } | PreparedSubmission {
  const form = event.currentTarget;
  const files = selectedFiles(form);
  const fileError = selectedFilesError(files, setup);
  if (fileError) {
    return { error: fileError };
  }
  const target = targetFromForm(form);
  if ("error" in target) {
    return target;
  }
  const intent = submitIntent(event);
  if (intent === "preview" && files.length !== 1) {
    return { error: "Preview one file at a time. Import can accept multiple files into one source." };
  }
  return { files, intent, target };
}

function uploadProgress(
  file: File,
  args: {
    currentFile: number;
    phase: NonNullable<UploadState["progress"]>["phase"];
    percent: number | null;
    totalFiles: number;
  }
): UploadState {
  return {
    ok: null,
    progress: {
      currentFile: args.currentFile,
      fileName: file.name,
      percent: args.percent,
      phase: args.phase,
      totalFiles: args.totalFiles,
    },
  };
}

async function previewManualUpload(
  setup: ManualUploadSetupForForm,
  file: File,
  target: UploadTarget,
  setState: SetUploadState
): Promise<void> {
  setState(uploadProgress(file, { currentFile: 1, percent: null, phase: "validating", totalFiles: 1 }));
  const preview = await sendRawFile<ManualUploadValidationPreviewWire>(
    `/_ref/connectors/${encodeURIComponent(setup.connector_id)}/manual-upload-validation-preview`,
    file,
    {
      connectionId: target.connectionId,
      contentType: "application/vnd.pdpp.manual-upload",
      displayName: target.displayName,
      onProgress: (percent) =>
        setState(uploadProgress(file, { currentFile: 1, percent, phase: "uploading", totalFiles: 1 })),
    }
  );
  setState(validationToPreview(preview));
}

async function stageManualUploadFile(
  setup: ManualUploadSetupForForm,
  file: File,
  args: {
    connectionId: string | null;
    displayName: string | null;
    index: number;
    setState: SetUploadState;
    totalFiles: number;
  }
): Promise<ManualUploadArtifactWire> {
  const currentFile = args.index + 1;
  args.setState(uploadProgress(file, { currentFile, percent: null, phase: "importing", totalFiles: args.totalFiles }));
  const staged = await sendRawFile<ManualUploadArtifactWire>(
    `/_ref/connectors/${encodeURIComponent(setup.connector_id)}/manual-upload-staged-artifact`,
    file,
    {
      connectionId: args.connectionId,
      contentType: "application/vnd.pdpp.manual-upload",
      displayName: args.connectionId ? null : args.displayName,
      deferPublication: args.totalFiles > 1,
      onProgress: (percent) =>
        args.setState(uploadProgress(file, { currentFile, percent, phase: "uploading", totalFiles: args.totalFiles })),
    }
  );
  return pollArtifactStatus(staged.artifact_id, {
    currentFile,
    fileName: file.name,
    totalFiles: args.totalFiles,
    update: (progress) => args.setState({ ok: null, progress }),
  });
}

async function finishManualImportSet(
  connectorId: string,
  target: UploadTarget,
  artifactIds: string[],
  discard = false
): Promise<{ connection_id: string; import_set_id: string; duplicate: boolean }> {
  const url = new URL(`/_ref/connectors/${encodeURIComponent(connectorId)}/manual-upload-set`, window.location.origin);
  if (target.connectionId) url.searchParams.set("connection_id", target.connectionId);
  if (target.displayName) url.searchParams.set("display_name", target.displayName);
  const result = await fetch(url, {
    body: JSON.stringify({ artifact_ids: artifactIds, discard }),
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const text = await result.text();
  if (result.status === 401) window.location.href = ownerLoginHref();
  if (!result.ok) throw rejectionFromResponse(text);
  return JSON.parse(text);
}

async function stageImportSet(
  setup: ManualUploadSetupForForm,
  files: File[],
  target: UploadTarget,
  setState: SetUploadState
): Promise<{ connectionId: string; importSetId?: string | null; duplicate: boolean }> {
  const artifactIds: string[] = [];
  try {
    for (const [index, file] of files.entries()) {
      // Upload in sequence so progress tracks the current file and selecting several files stays streaming.
      // biome-ignore lint/performance/noAwaitInLoops: see comment above.
      const artifact = await stageManualUploadFile(setup, file, {
        ...target,
        index,
        setState,
        totalFiles: files.length,
      });
      artifactIds.push(artifact.artifact_id);
      if (artifact.status === "failed") throw new ManualUploadRejected(artifact.error?.code);
      if (target.connectionId && artifact.connection_id !== target.connectionId) throw new ManualUploadRejected();
      if (files.length === 1) {
        if (!artifact.connection_id || (!target.connectionId && artifact.status === "duplicate")) {
          throw new ManualUploadRejected(artifact.error?.code ?? "import_file_duplicate");
        }
        return {
          connectionId: artifact.connection_id,
          importSetId: artifact.batch_id,
          duplicate: artifact.status === "duplicate",
        };
      }
    }
    const receipt = await finishManualImportSet(setup.connector_id, target, artifactIds);
    if (target.connectionId && receipt.connection_id !== target.connectionId) throw new ManualUploadRejected();
    if (!target.connectionId && receipt.duplicate) throw new ManualUploadRejected("import_file_duplicate");
    return { connectionId: receipt.connection_id, importSetId: receipt.import_set_id, duplicate: receipt.duplicate };
  } catch (err) {
    if (files.length > 1 && artifactIds.length > 0) {
      await finishManualImportSet(setup.connector_id, target, artifactIds, true).catch(() => undefined);
    }
    throw err;
  }
}

async function importManualUploads(
  setup: ManualUploadSetupForForm,
  files: File[],
  target: UploadTarget,
  setState: SetUploadState
): Promise<string> {
  const { connectionId, importSetId, duplicate } = await stageImportSet(setup, files, target, setState);
  if (duplicate && !importSetId) return statusHref(connectionId, null);
  setState({
    ok: null,
    progress: {
      currentFile: files.length,
      fileName: files.at(-1)?.name ?? setup.display_name,
      percent: null,
      phase: "running",
      totalFiles: files.length,
    },
  });
  const started = await startImportRun(connectionId, importSetId);
  return statusHref(connectionId, started.run_id ?? null);
}

export function ManualUploadForm({
  existingSources,
  name,
  setup,
  targetConnectionId,
  note,
}: {
  existingSources: ExistingManualUploadSource[];
  /** A sentence that sits just above the buttons (design "File services": the "new here" note). */
  note?: ReactNode;
  name: string;
  setup: ManualUploadSetupForForm;
  targetConnectionId?: string | null;
}) {
  const [state, setState] = useState<UploadState>({ ok: null });
  const [pending, setPending] = useState(false);
  const [addToExisting, setAddToExisting] = useState(false);
  const acceptAttribute = [...setup.accepted_file_names, ...setup.accepted_file_extensions].join(",");
  const rejected = state.ok === false;
  const canCheck = setup.validation_expectations.length > 0 && !state.preview;
  const choosesTarget = !targetConnectionId && existingSources.length > 0;
  const firstExisting = existingSources[0];
  const targetSource = existingSources.find((source) => source.connection_id === targetConnectionId);

  async function handleSubmit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || rejected) {
      return;
    }
    const submission = prepareSubmission(event, setup);
    if ("error" in submission) {
      setState({ message: submission.error, ok: false });
      return;
    }

    setPending(true);
    try {
      if (submission.intent === "preview") {
        await previewManualUpload(setup, submission.files[0] as File, submission.target, setState);
        return;
      }
      window.location.href = await importManualUploads(setup, submission.files, submission.target, setState);
    } catch (err) {
      const rejection = err instanceof ManualUploadRejected ? err : undefined;
      setState({ message: fileRejectionCopy(rejection?.code, name, rejection?.message || undefined), ok: false });
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="rr-g-form" onSubmit={handleSubmit}>
      <input name="connector_id" type="hidden" value={setup.connector_id} />
      {targetConnectionId ? <input name="connection_id" type="hidden" value={targetConnectionId} /> : null}
      {targetConnectionId ? <p>This file will be added to {targetSource?.display_name || "the existing source you came from"}. <a href={`/connect/manual-upload/${encodeURIComponent(setup.connector_id)}`}>{fileCopy.separate}</a></p> : null}
      {choosesTarget && firstExisting ? (
        <fieldset className="rr-g-stack">
          <label className="rr-g-check">
            <input
              checked={addToExisting}
              name="source_target"
              onChange={() => setAddToExisting(true)}
              type="radio"
              value="existing"
            />
            <span>{fileCopy.addTo(existingSources.length === 1 ? firstExisting.display_name : name)}</span>
          </label>
          {addToExisting && existingSources.length > 1 ? (
            <select
              aria-label={fileCopy.addTo(name)}
              className="rr-g-select"
              name="existing_connection_id"
            >
              {existingSources.map((source) => (
                <option key={source.connection_id} value={source.connection_id}>
                  {source.display_name}
                </option>
              ))}
            </select>
          ) : null}
          {addToExisting && existingSources.length === 1 ? (
            <input name="existing_connection_id" type="hidden" value={firstExisting.connection_id} />
          ) : null}
          <label className="rr-g-check">
            <input
              checked={!addToExisting}
              name="source_target"
              onChange={() => setAddToExisting(false)}
              type="radio"
              value="new"
            />
            <span>{fileCopy.separate}</span>
          </label>
        </fieldset>
      ) : null}
      {choosesTarget && !addToExisting ? (
        <Field id="manual-upload-display-name" label={accountCopy.nameLabel}>
          <input
            id="manual-upload-display-name"
            maxLength={200}
            name="display_name"
            placeholder={accountCopy.namePlaceholder(name)}
            type="text"
          />
        </Field>
      ) : null}
      {state.ok === false && state.message ? (
        <StartFailed detail={state.message} sentence={fileCopy.failed} />
      ) : null}
      <Field
        help={<span data-testid="accepted-files">{acceptedFilesLine(setup.accepted_file_extensions, setup.accepted_file_names, setup.max_file_bytes)}</span>}
        id="manual-upload-file"
        label={<span className="sr-only">{fileCopy.chooseStep}</span>}
      >
        <FilePicker
          accept={acceptAttribute || undefined}
          disabled={pending}
          id="manual-upload-file"
          multiple
          name="import_file"
          onChange={() => setState({ ok: null })}
          replacementLabel={rejected ? firstSyncWords.chooseDifferentFile : undefined}
          required
        />
      </Field>
      {state.progress ? <ProgressCard progress={state.progress} /> : null}
      {state.preview ? <PreviewCard name={name} preview={state.preview} /> : null}
      {note}
      {rejected ? null : (
        <div className="rr-g-form__submit">
          <Button tone="filled" disabled={pending} name="intent" type="submit" value="import">
            {pending ? "Importing…" : fileCopy.button}
          </Button>
          {canCheck ? (
            <Button tone="outlined" disabled={pending} name="intent" type="submit" value="preview">
              {pending ? "Checking…" : fileCopy.checkFirst}
            </Button>
          ) : null}
        </div>
      )}
    </form>
  );
}
