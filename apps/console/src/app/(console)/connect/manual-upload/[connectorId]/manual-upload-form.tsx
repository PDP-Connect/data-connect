"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react";
import { Select } from "@/components/ui/select.tsx";
import { type ReactNode, type SyntheticEvent, useId, useRef, useState } from "react";
import { manualUploadSingleFileMessage } from "../../../../../../../../reference-implementation/server/manual-upload-limits.ts";
import { FilePicker } from "../../../components/file-picker.tsx";
import { accountCopy, acceptedFilesLine, fileCopy, fileRejectionCopy, formatBytes, isWrongFileKind, notThisKindOfFile, youChoseFile } from "../../../sources/add/connect-copy.ts";
import { StartFailed } from "../../../sources/add/connect-parts.tsx";
import { Button, buttonClass } from "../../../components/button.tsx";
import { Field, fieldHelpId } from "../../../components/field.tsx";
import { recordCountLabel } from "../../../lib/record-count-label.ts";
import { beginUpload } from "../../../lib/uploads-in-progress.ts";
import { firstSyncWords } from "../../../lib/source-status-words.ts";
import { sourceRecordsHref } from "../../status/[connectionId]/connect-status-links.ts";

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
  duplicateConnectionId: string | null;
  /** Whether the data source's own check read the contents. */
  contentsChecked: boolean;
  estimatedRecords: number | null;
  nextStep: "confirm_import" | "show_status";
  uploadedFileName: string;
}

interface UploadState {
  importedConnectionId?: string;
  /** The optional check could not finish (the connection dropped, or the service was down for now): nothing judged the
   *  file, so the same file can be checked again. */
  checkInterrupted?: boolean;
  importInterrupted?: boolean;
  message?: string;
  ok: boolean | null;
  preview?: ManualUploadPreview;
  rejectedFileName?: string;
  /** The line above the message when a file was refused (default: that the file could not be imported). */
  sentence?: string;
  progress?: {
    fileName: string;
    percent: number | null;
    phase: "importing" | "running" | "uploading" | "validating" | "waiting";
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
  error?: { code?: string; already_imported?: boolean } | null;
  file_name: string;
  next_step: {
    kind: "choose_another_file" | "complete_set" | "poll_artifact" | "run_connection" | "show_status";
    url: string;
  };
  object: "manual_upload_artifact";
  status: "duplicate" | "failed" | "staged" | "uploaded" | "validating";
}

function PreviewCard({ fileLabel, preview }: { fileLabel: string; preview: ManualUploadPreview }) {
  const duplicate = preview.nextStep === "show_status";
  const checkedLabel = preview.contentsChecked ? "Ready to import" : "Contents not checked";
  return (
    <div className="rounded-md border border-border/80 bg-background px-4 py-3" data-testid="manual-upload-preview">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="pdpp-eyebrow text-muted-foreground">File check</p>
          <p className="pdpp-body mt-1 font-medium text-foreground">{preview.uploadedFileName}</p>
        </div>
        <span className="pdpp-caption rounded-sm bg-muted px-2 py-1 text-muted-foreground">
          {duplicate ? "Already imported" : checkedLabel}
        </span>
      </div>
      <p className="pdpp-caption mt-3 text-muted-foreground">
        {duplicate || preview.contentsChecked ? fileLabel : fileCopy.contentsNotChecked(fileLabel)}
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
        {phase}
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
      contentsChecked: Boolean(validation),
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

interface FileRejection {
  readonly code?: string;
  readonly message: string;
}

function fileRejectedMessage(file: File, setup: ManualUploadSetupForForm): FileRejection | null {
  if (!acceptedFile(file, setup)) {
    return { code: "import_file_name_rejected", message: fileRejectionCopy("import_file_name_rejected", setup.display_name) };
  }
  const maxFileBytes = setup.max_file_bytes;
  if (maxFileBytes && file.size > maxFileBytes) {
    const fallback = setup.large_file_fallback ? ` ${setup.large_file_fallback}` : "";
    return { message: `This file is ${formatBytes(file.size)}. The upload limit is ${formatBytes(maxFileBytes)}.${fallback}` };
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

/** The service answered that it is down for now (502, 503, 504), so it did not judge the file. Still a rejection with
 *  the same code, so an import reads it exactly as before. */
class ManualUploadServiceUnavailable extends ManualUploadRejected {}

/** The connection dropped before the reference server answered. */
class ManualUploadTransportError extends Error {}

const TEMPORARY_STATUSES = new Set([502, 503, 504]);

/** Whether a failed file check never judged the file: the same file can then be checked again. A refusal that names a
 *  file of the wrong kind stays a refusal, whatever the status. */
function checkInterrupted(err: unknown): boolean {
  return err instanceof ManualUploadTransportError ||
    (err instanceof ManualUploadServiceUnavailable && !err.code?.startsWith("import_file_"));
}

export function sendRawFile<T>(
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
    onProgress: (percent: number | null) => void;
  }
): Promise<T> {
  const url = new URL(path, window.location.origin);
  url.searchParams.set("file_name", file.name);
  if (options.connectionId) {
    url.searchParams.set("connection_id", options.connectionId);
  }
  if (options.displayName) {
    url.searchParams.set("display_name", options.displayName);
  }
  const endUpload = beginUpload(file.name);
  return new Promise<T>((resolve, reject) => {
    // loadend releases the upload; a request that throws before it starts never fires loadend.
    try { startRequest(resolve, reject); }
    catch (error) { endUpload(); reject(error); }
  });

  function startRequest(resolve: (value: T) => void, reject: (reason: unknown) => void) {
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
        const rejection = rejectionFromResponse(xhr.responseText);
        reject(TEMPORARY_STATUSES.has(xhr.status) ? new ManualUploadServiceUnavailable(rejection.code) : rejection);
        return;
      }
      try {
        resolve(JSON.parse(xhr.responseText) as T);
      } catch (err) {
        reject(err);
      }
    };
    xhr.onerror = () => reject(new ManualUploadTransportError("Manual upload failed before the reference server responded."));
    xhr.onabort = () => reject(new ManualUploadTransportError("Manual upload was interrupted."));
    xhr.ontimeout = () => reject(new ManualUploadTransportError("Manual upload timed out."));
    xhr.onloadend = endUpload;
    xhr.send(file);
  }
}

async function pollArtifactStatus(
  artifactId: string,
  options: {
    fileName: string;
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
      fileName: options.fileName,
      percent: null,
      phase: "waiting",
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
  file: File;
  intent: "import" | "preview";
  target: UploadTarget;
}

function submitIntent(event: SyntheticEvent<HTMLFormElement>): PreparedSubmission["intent"] {
  const { submitter } = event.nativeEvent as SubmitEvent;
  return submitter instanceof HTMLButtonElement && submitter.value === "preview" ? "preview" : "import";
}

function selectedFilesError(files: File[], setup: ManualUploadSetupForForm): FileRejection | null {
  if (files.length === 0) {
    return { message: "Choose an export file." };
  }
  if (files.length > 1) {
    return { message: manualUploadSingleFileMessage(setup.display_name) };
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
): { error: string; code?: string; fileName?: string } | PreparedSubmission {
  const form = event.currentTarget;
  const files = selectedFiles(form);
  const fileError = selectedFilesError(files, setup);
  if (fileError) {
    return { error: fileError.message, ...(fileError.code ? { code: fileError.code } : {}), ...(files[0] ? { fileName: files[0].name } : {}) };
  }
  const target = targetFromForm(form);
  if ("error" in target) {
    return target;
  }
  const intent = submitIntent(event);
  return { file: files[0]!, intent, target };
}

function uploadProgress(
  file: File,
  args: {
    phase: NonNullable<UploadState["progress"]>["phase"];
    percent: number | null;
  }
): UploadState {
  return {
    ok: null,
    progress: {
      fileName: file.name,
      percent: args.percent,
      phase: args.phase,
    },
  };
}

async function previewManualUpload(
  setup: ManualUploadSetupForForm,
  file: File,
  target: UploadTarget,
  setState: SetUploadState
): Promise<void> {
  setState(uploadProgress(file, { percent: null, phase: "validating" }));
  const preview = await sendRawFile<ManualUploadValidationPreviewWire>(
    `/_ref/connectors/${encodeURIComponent(setup.connector_id)}/manual-upload-validation-preview`,
    file,
    {
      connectionId: target.connectionId,
      contentType: "application/vnd.pdpp.manual-upload",
      displayName: target.displayName,
      onProgress: (percent) =>
        setState(uploadProgress(file, { percent, phase: "uploading" })),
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
    setState: SetUploadState;
  }
): Promise<ManualUploadArtifactWire> {
  args.setState(uploadProgress(file, { percent: null, phase: "importing" }));
  const staged = await sendRawFile<ManualUploadArtifactWire>(
    `/_ref/connectors/${encodeURIComponent(setup.connector_id)}/manual-upload-staged-artifact`,
    file,
    {
      connectionId: args.connectionId,
      contentType: "application/vnd.pdpp.manual-upload",
      displayName: args.connectionId ? null : args.displayName,
      onProgress: (percent) =>
        args.setState(uploadProgress(file, { percent, phase: "uploading" })),
    }
  );
  return pollArtifactStatus(staged.artifact_id, {
    fileName: file.name,
    update: (progress) => args.setState({ ok: null, progress }),
  });
}

async function importManualUpload(
  setup: ManualUploadSetupForForm,
  file: File,
  target: UploadTarget,
  setState: SetUploadState
): Promise<string | null> {
  const artifact = await stageManualUploadFile(setup, file, { ...target, setState });
  if (artifact.status === "failed") throw new ManualUploadRejected(artifact.error?.code);
  const connectionId = artifact.connection_id;
  if (!connectionId || (target.connectionId && connectionId !== target.connectionId)) {
    throw new ManualUploadRejected(artifact.error?.code);
  }
  if (artifact.status === "duplicate" && target.connectionId && artifact.error?.already_imported) {
    setState({ ok: true, importedConnectionId: connectionId });
    return null;
  }
  if (artifact.status === "duplicate" && (!target.connectionId || !artifact.batch_id)) {
    throw new ManualUploadRejected("import_file_duplicate");
  }
  setState(uploadProgress(file, { percent: null, phase: "running" }));
  const started = await startImportRun(connectionId, artifact.batch_id);
  return statusHref(connectionId, started.run_id ?? null);
}

export function ManualUploadForm({
  existingSources,
  fileLabel,
  name,
  setup,
  targetConnectionId,
  note,
}: {
  existingSources: ExistingManualUploadSource[];
  fileLabel?: string;
  /** A sentence that sits just above the buttons (design "File services": the "new here" note). */
  note?: ReactNode;
  name: string;
  setup: ManualUploadSetupForForm;
  targetConnectionId?: string | null;
}) {
  const [state, setState] = useState<UploadState>({ ok: null });
  const [pending, setPending] = useState(false);
  // One request at a time: two presses in the same moment both see pending as false.
  const inFlight = useRef(false);
  const [fileChosen, setFileChosen] = useState(false);
  const chooseFirstId = useId();
  const [addToExisting, setAddToExisting] = useState(false);
  const acceptAttribute = [...setup.accepted_file_names, ...setup.accepted_file_extensions].join(",");
  const rejected = state.ok === false;
  const rejectionDetail = state.rejectedFileName ? youChoseFile(state.rejectedFileName) : state.message;
  const canCheck = setup.validation_expectations.length > 0 && !state.preview;
  const choosesTarget = !targetConnectionId && existingSources.length > 0;
  const firstExisting = existingSources[0];
  const targetSource = existingSources.find((source) => source.connection_id === targetConnectionId);

  /** A file of the wrong kind is named for what it is not and what was chosen; the data source's own declared label says what is expected. */
  function refusedFile(message: string, code: string | undefined, fileName: string | undefined): UploadState {
    return isWrongFileKind(code) && fileName
      ? { ok: false, rejectedFileName: fileName, sentence: notThisKindOfFile(fileLabel ?? `${name} export`) }
      : { message, ok: false };
  }

  async function handleSubmit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || rejected || inFlight.current) {
      return;
    }
    const submission = prepareSubmission(event, setup);
    if ("error" in submission) {
      setState(refusedFile(submission.error, submission.code, submission.fileName));
      return;
    }

    setPending(true);
    inFlight.current = true;
    try {
      if (submission.intent === "preview") {
        await previewManualUpload(setup, submission.file, submission.target, setState);
        return;
      }
      const href = await importManualUpload(setup, submission.file, submission.target, setState);
      if (href) window.location.href = href;
    } catch (err) {
      if (submission.intent === "preview" && checkInterrupted(err)) {
        setState({ checkInterrupted: true, ok: null });
        return;
      }
      const rejection = err instanceof ManualUploadRejected ? err : undefined;
      if (submission.intent === "import" && rejection?.code === "manual_upload_interrupted") {
        setState({ importInterrupted: true, ok: null });
        return;
      }
      setState(refusedFile(fileRejectionCopy(rejection?.code, name, rejection?.message || undefined), rejection?.code, submission.file.name));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  if (state.importedConnectionId) {
    return (
      <section className="rr-g-stack" aria-live="polite">
        <h2>{fileCopy.alreadyImported}</h2>
        <p>{fileCopy.nothingNew}</p>
        <a className={buttonClass({ tone: "outlined" })} href={sourceRecordsHref({ connection_id: state.importedConnectionId })}>{firstSyncWords.openRecords}</a>
        <Button tone="quiet" onClick={() => { setFileChosen(false); setState({ ok: null }); }}>{firstSyncWords.chooseDifferentFile}</Button>
      </section>
    );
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
            <Select
              aria-label={fileCopy.addTo(name)}
              className="rr-g-select"
              name="existing_connection_id"
            >
              {existingSources.map((source) => (
                <option key={source.connection_id} value={source.connection_id}>
                  {source.display_name}
                </option>
              ))}
            </Select>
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
          <IcInput
            id="manual-upload-display-name"
            maxLength={200}
            name="display_name"
            placeholder={accountCopy.namePlaceholder(name)}
            type="text"
          />
        </Field>
      ) : null}
      {rejected && rejectionDetail ? (
        <StartFailed detail={rejectionDetail} sentence={state.sentence ?? fileCopy.failed} />
      ) : null}
      {state.checkInterrupted ? (
        <StartFailed detail={fileCopy.checkInterruptedNext} sentence={fileCopy.checkInterrupted} />
      ) : null}
      {state.importInterrupted ? (
        <StartFailed detail={fileCopy.importInterruptedNext} sentence={fileCopy.importInterrupted} />
      ) : null}
      <Field
        help={
          <>
            <span data-testid="accepted-files">{acceptedFilesLine(setup.accepted_file_extensions, setup.accepted_file_names, setup.max_file_bytes)}</span>
            <span className="block">{manualUploadSingleFileMessage(setup.display_name)}</span>
          </>
        }
        id="manual-upload-file"
        label={<span className="sr-only">{fileCopy.chooseStep}</span>}
      >
        <FilePicker
          accept={acceptAttribute || undefined}
          describedBy={fieldHelpId("manual-upload-file")}
          disabled={pending}
          id="manual-upload-file"
          name="import_file"
          onChange={(fileCount) => { setFileChosen(fileCount > 0); setState({ ok: null }); }}
          replacementLabel={rejected ? firstSyncWords.chooseDifferentFile : undefined}
          required
          showNames={state.rejectedFileName === undefined}
        />
      </Field>
      {state.progress ? <ProgressCard progress={state.progress} /> : null}
      {state.preview ? <PreviewCard fileLabel={fileLabel ?? `${name} export`} preview={state.preview} /> : null}
      {note}
      {rejected ? null : (
        <div className="rr-g-form__submit">
          <Button aria-describedby={fileChosen ? undefined : chooseFirstId} tone="filled" disabled={pending || !fileChosen} name="intent" type="submit" value="import">
            {pending ? "Importing…" : fileCopy.button}
          </Button>
          {canCheck ? (
            <Button aria-describedby={fileChosen ? undefined : chooseFirstId} tone="outlined" disabled={pending || !fileChosen} name="intent" type="submit" value="preview">
              {pending ? "Checking…" : state.checkInterrupted ? fileCopy.checkAgain : fileCopy.checkFirst}
            </Button>
          ) : null}
        </div>
      )}
      {rejected || fileChosen ? null : <p className="rr-g-second" id={chooseFirstId}>{fileCopy.chooseFirst}</p>}
    </form>
  );
}
