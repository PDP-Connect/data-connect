"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react";
import { countWords, formatCount } from "@pdpp/display/plain-words";
import { type FormEvent, useState } from "react";
import { ProgressBar } from "@/components/ask/progress-bar.tsx";
import { Timestamp } from "@/components/ui/timestamp.tsx";
import { Button, buttonClass } from "../../../components/button.tsx";
import { Field, fieldHelpId } from "../../../components/field.tsx";
import { FilePicker } from "../../../components/file-picker.tsx";
import { OpenExternalLink } from "../../../components/open-external-link.tsx";
import { Row } from "../../../components/row.tsx";
import { DEFAULT_LANGUAGE } from "../../../history/day-cut.ts";
import type { StaticSecretSetup } from "../../../lib/ref-client.ts";
import { CredentialFields, type CredentialFieldSpec } from "../../../sources/add/credential-fields.tsx";
import { acceptedFilesLine, accountCopy, formatBytes, notThisKindOfFile } from "../../../sources/add/connect-copy.ts";
import { fileUploadCopy, folderInUse } from "./file-upload-copy.ts";
import { type UploadChoice, useConnectionFileUpload } from "./use-connection-file-upload.ts";

function selectionSummary(files: readonly File[]): string {
  const name = files[0]?.webkitRelativePath.split("/")[0] || files[0]?.name;
  const size = files.reduce((total, file) => total + file.size, 0);
  return `${name} · ${countWords(files.length, { one: "file", other: "files" }, DEFAULT_LANGUAGE)} · ${formatBytes(size)}`;
}

export function ConnectionFileUploadForm({ allowSkip, askNameFor, connectionId, connectorId, displayName: givenName, fields, setup, skip, skipDraft, sourceName }: {
  readonly allowSkip: boolean;
  /** The service whose new account needs a name of its own, because another account of it exists. */
  readonly askNameFor?: string | undefined;
  readonly connectionId?: string | undefined;
  readonly connectorId: string;
  readonly displayName?: string | undefined;
  readonly fields: readonly CredentialFieldSpec[];
  readonly setup: NonNullable<StaticSecretSetup["file_upload"]>;
  readonly sourceName?: string | undefined;
  readonly skip: (form: FormData) => void | Promise<void>;
  readonly skipDraft: (form: FormData) => void | Promise<void>;
}) {
  const [displayName, setDisplayName] = useState(givenName ?? "");
  const transfer = useConnectionFileUpload({ connectionId, connectorId, displayName, maxFileBytes: setup.max_file_bytes, sourceName });
  const [file, setFile] = useState<File | null>(null);
  const [folder, setFolder] = useState<readonly File[]>([]);
  const [zip, setZip] = useState<File | null>(null);
  const [selectionVersion, setSelectionVersion] = useState(0);
  const [folderVersion, setFolderVersion] = useState(0);
  const [zipVersion, setZipVersion] = useState(0);
  const [editing, setEditing] = useState<"file" | "details" | "current-details" | null>(null);
  const progress = transfer.upload?.folder?.received_bytes ?? transfer.upload?.files.reduce((total, entry) => total + entry.offset, 0) ?? 0;
  const size = transfer.upload?.folder?.total_bytes ?? transfer.upload?.files.reduce((total, entry) => total + entry.size, 0) ?? 0;
  const state = transfer.upload?.state;
  const saving = transfer.busy && !transfer.sending && progress === size;
  const canUseStored = state === "wrong_key" || state === "complete";
  const separateCurrent = transfer.current?.id !== transfer.upload?.id;
  const currentRefused = separateCurrent && transfer.current?.state === "wrong_key";
  const detailsUpload = editing === "current-details" ? transfer.current : transfer.upload;
  const showDetails = !transfer.busy && ((editing === "current-details" && currentRefused) ||
    (canUseStored && (editing === "details" || (state === "wrong_key" && editing === null))));
  const showFiles = !transfer.busy && !showDetails && (editing === "file" || (!state && !transfer.loading) || state === "uploading" || state === "invalid");
  const savedFile = transfer.upload?.primary_name;
  const currentFile = transfer.current?.primary_name;
  const finished = transfer.current?.state === "opened" && transfer.current.finished_at !== undefined &&
    (transfer.showResult || (allowSkip && state === "opened")) ? transfer.current : null;
  const copyCount = finished?.records_copied;
  const otherSync = transfer.otherSync && transfer.error !== null;
  const viewRunId = finished?.run_id ?? (transfer.ready && !transfer.paused ? transfer.runId : null);
  const retryUpload = [transfer.upload, transfer.current].find((receipt) => receipt?.state === "retry_needed");
  const showDiscard = !transfer.busy && separateCurrent && (["uploading", "complete", "wrong_key", "retry_needed", "invalid"].includes(state ?? "") || (state === "ready" && !transfer.upload?.run_id));
  const { accepted_file_extensions: extensions, accepted_file_names: names } = setup;
  const wrongFileName = file !== null && (names.length > 0 || extensions.length > 0) &&
    !names.includes(file.name) && !extensions.some((extension) => file.name.toLowerCase().endsWith(extension));

  // Some phone browsers choose a folder but keep the paths, and others open a chooser for single files.
  const folderWithoutPaths = folder.some((member) => !member.webkitRelativePath);

  function cancelTransfer() {
    void transfer.updateReceipt("discard", undefined, true).then((discarded) => {
      if (!discarded) return;
      setFile(null);
      setFolder([]);
      setZip(null);
      setEditing(null);
      setSelectionVersion((previous) => previous + 1);
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>, correcting = false) {
    event.preventDefault();
    if (!correcting && (wrongFileName || folderWithoutPaths)) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const choices: UploadChoice[] = !correcting && file ? [{ file }, ...folder.map((member) => ({ file: member }))] : [];
    if (!correcting && file && zip) choices.push({ file: zip, archive: true });
    void transfer.submit(choices, values, correcting ? detailsUpload : transfer.upload).then((saved) => {
      if (!saved) return;
      form.reset();
      setFile(null);
      setFolder([]);
      setZip(null);
      setSelectionVersion((previous) => previous + 1);
      setEditing(null);
    });
  }

  if (transfer.loadFailed) {
    return (
      <div className="rr-g-stack">
        <p role="alert">Saved upload progress couldn’t be loaded.</p>
        <div><Button tone="quiet" onClick={transfer.retryLoad}>Try again</Button></div>
      </div>
    );
  }

  return (
    <div className="rr-g-stack">
      {showFiles && setup.help_text ? <p className="rr-g-second">{setup.help_text}</p> : null}
      {showFiles && setup.acquisition_methods.length > 0 ? (
        <ul className="rr-g-stack">
          {setup.acquisition_methods.map((method) => (
            <li key={method.label}>
              <Row name={method.help_url ? <OpenExternalLink className="rr-g-inline underline" href={method.help_url}>{method.label}</OpenExternalLink> : method.label}
                second={method.detail} />
            </li>
          ))}
        </ul>
      ) : null}

      <div aria-live="polite" className="rr-g-stack">
        {transfer.checking ? (
          <>
            <p>Checking the selected files…{transfer.upload?.folder ? ` ${formatCount(transfer.upload.folder.manifest_index, DEFAULT_LANGUAGE)} of ${formatCount(transfer.upload.folder.file_count, DEFAULT_LANGUAGE)}` : ""}</p>
            <p className="rr-g-second">{fileUploadCopy.keepOpen}</p>
          </>
        ) : null}
        {state === "uploading" && size > 0 && !transfer.checking ? (
          <>
            <p>{saving ? "Saving files…" : transfer.busy ? `Uploading · ${formatBytes(progress)} of ${formatBytes(size)}` : `Upload interrupted at ${formatBytes(progress)} of ${formatBytes(size)}. Choose the same files to continue.`}</p>
            {!transfer.busy && savedFile ? <p className="[overflow-wrap:anywhere]">Unfinished upload: {savedFile}</p> : null}
            {transfer.upload?.folder ? <p className="rr-g-second">{formatCount(transfer.upload.folder.index, DEFAULT_LANGUAGE)} of {countWords(transfer.upload.folder.file_count, { one: "file", other: "files" }, DEFAULT_LANGUAGE)} uploaded.</p> : null}
            {transfer.busy && !saving ? <p className="rr-g-second">{fileUploadCopy.keepOpen}</p> : null}
            <div className="max-w-md"><ProgressBar label="Upload progress" percent={progress / size * 100} /></div>
          </>
        ) : null}
        {transfer.ready && !otherSync ? <p>{transfer.paused ? "Files saved. Resume this source, then start a sync to read them." : transfer.runId ? "Waiting for the sync to read the files…" : "Files saved. Start a sync to read them."}</p> : null}
        {finished ? <p>{copyCount === undefined ? "Sync finished." : `Sync finished. It saved ${countWords(copyCount, { one: "record", other: "records" }, DEFAULT_LANGUAGE)}.`}</p> : null}
        {currentFile && transfer.current ? <p className="break-words">In use: {currentFile}{setup.folder_selection ? ` ${folderInUse(transfer.current)}` : ""}, <Timestamp value={transfer.current.saved_at} mode="absolute" precision="date" /></p> : null}
        {state === "wrong_key" ? <p>The saved details couldn’t open <strong className="break-words">{savedFile}</strong>.</p> : null}
        {currentRefused ? <p>The saved details couldn’t open <strong className="break-words">{currentFile}</strong>.</p> : null}
        {retryUpload ? <p>The sync stopped before it finished. Your files are saved.</p> : null}
        {state === "invalid" ? <p>These files couldn’t be saved. Choose them again to start a new transfer.</p> : null}
        {transfer.error ? <p role="alert" className="[overflow-wrap:anywhere]">{transfer.error}</p> : null}
      </div>

      {showDetails ? (
        <form className="rr-g-form" aria-label={`Correct details for ${detailsUpload?.primary_name}`} onSubmit={(event) => handleSubmit(event, true)}>
          <CredentialFields fields={fields} idPrefix="file-upload" required />
          <div><Button size="large" tone="outlined" type="submit">Try different details</Button></div>
        </form>
      ) : null}
      {!transfer.busy && currentRefused && editing !== "current-details" ? (
        <div><Button tone="quiet" onClick={() => setEditing("current-details")}>Correct details for {currentFile}</Button></div>
      ) : null}

      {showFiles ? <form className="rr-g-form" onSubmit={handleSubmit}>
        <fieldset className="rr-g-form" disabled={transfer.busy}>
          {askNameFor && !transfer.connection ? (
            <Field id="connection-upload-name" label={accountCopy.nameLabel}>
              <IcInput id="connection-upload-name" maxLength={200} onChange={(event) => setDisplayName(event.currentTarget.value)} placeholder={accountCopy.namePlaceholder(askNameFor)} value={displayName} />
            </Field>
          ) : null}
          <Field id="connection-upload-file" label={setup.label} help={acceptedFilesLine(extensions, names, setup.max_file_bytes)}>
            {/* Native choosers can hide unfamiliar extensions. Check the selected name against the connector's declaration. */}
            <FilePicker describedBy={fieldHelpId("connection-upload-file")} id="connection-upload-file" key={selectionVersion} onFilesChange={(files) => setFile(files[0] ?? null)} summarize={selectionSummary} />
          </Field>
          {wrongFileName ? <p role="alert">{notThisKindOfFile(setup.label)}</p> : null}
          {setup.folder_selection ? (
            <fieldset className="rr-g-stack">
              <legend className="pdpp-field__label">{fileUploadCopy.folderLabel}</legend>
              <p className="pdpp-field__hint" id={fieldHelpId("connection-upload-folder")}>{fileUploadCopy.folderHelp}</p>
              <FilePicker buttonLabel="Choose a folder" describedBy={fieldHelpId("connection-upload-folder")} directory id="connection-upload-folder" key={`folder-${selectionVersion}-${folderVersion}`}
                onFilesChange={(files) => {
                  setFolder(files);
                  if (zip) { setZip(null); setZipVersion((version) => version + 1); }
                }} showNames={folder.length > 0} summarize={selectionSummary} />
              <FilePicker accept=".zip" buttonLabel="Use a ZIP instead" describedBy={fieldHelpId("connection-upload-folder")} id="connection-upload-zip" key={`zip-${selectionVersion}-${zipVersion}`}
                onFilesChange={(files) => {
                  setZip(files[0] ?? null);
                  if (folder.length > 0) { setFolder([]); setFolderVersion((version) => version + 1); }
                }} showNames={Boolean(zip)} summarize={selectionSummary} />
            </fieldset>
          ) : null}
          {file && fields.length > 0 ? <CredentialFields fields={fields} idPrefix="file-upload" required /> : null}
          {folderWithoutPaths ? <p role="alert">{fileUploadCopy.folderWithoutPaths}</p> : null}
          {file && setup.folder_selection && folder.length === 0 && !zip ? <p>{fileUploadCopy.withoutFolder}</p> : null}
          {file ? (
            <div>
              <Button disabled={wrongFileName || folderWithoutPaths} size="large" tone="outlined" type="submit">{state === "uploading" ? "Continue import" : "Import"}</Button>
            </div>
          ) : null}
        </fieldset>
      </form> : null}

      {transfer.ready && !transfer.paused && !transfer.runId ? (
        <div><Button disabled={transfer.busy} tone="outlined" onClick={() => { void transfer.syncSaved(transfer.ready); }}>Sync now</Button></div>
      ) : null}
      {otherSync && transfer.connection ? (
        <div><a className={buttonClass({ tone: "quiet" })} href={`/data-sources/${encodeURIComponent(transfer.connection)}`}>Open source</a></div>
      ) : null}
      {transfer.ready && transfer.paused && transfer.connection ? (
        <div><a className={buttonClass({ tone: "quiet" })} href={`/data-sources/${encodeURIComponent(transfer.connection)}`}>Open source to resume</a></div>
      ) : null}
      {viewRunId ? (
        <div><a className={buttonClass({ tone: "quiet" })} href={`/syncs/${encodeURIComponent(viewRunId)}`}>View sync</a></div>
      ) : null}
      {(state === "opened" || (state === "wrong_key" && !separateCurrent)) && !showFiles ? <div><Button tone="quiet" onClick={() => setEditing("file")}>{setup.folder_selection ? fileUploadCopy.importAgainWithFolder : "Import a newer file"}</Button></div> : null}
      {retryUpload && !transfer.paused ? (
        <div><Button tone="outlined" onClick={() => { void transfer.syncSaved(retryUpload); }} disabled={transfer.busy}>Try again</Button></div>
      ) : null}
      {!transfer.busy && transfer.storedBytes > 0 ? (
        <p className="rr-g-second">Files for this source use {formatBytes(transfer.storedBytes)}.</p>
      ) : null}
      {!transfer.busy && transfer.earlier.length > 0 ? (
        <section className="rr-g-stack" aria-labelledby="earlier-source-files">
          <h2 id="earlier-source-files" className="font-medium">Earlier files</h2>
          <ul className="rr-g-stack">
            {transfer.earlier.map((entry) => {
              const name = entry.primary_name;
              return (
                <li key={entry.id}>
                  <Row name={name} second={<><Timestamp value={entry.saved_at} mode="absolute" precision="date" /> · {formatBytes(entry.stored_bytes ?? 0)}</>}>
                    <div className="rr-g-form__submit">
                    <Button tone="quiet" aria-label={`Use these again · ${name}`} onClick={() => { setEditing(null); void transfer.updateReceipt("activate", entry.id); }}>Use these again</Button>
                    <Button tone="quiet" aria-label={`Remove · ${name}`} onClick={() => { void transfer.updateReceipt("discard", entry.id); }}>Remove</Button>
                    </div>
                  </Row>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {transfer.sending ? <div><Button tone="quiet" onClick={cancelTransfer}>Cancel</Button></div> : null}
      {canUseStored && !showDetails && !showFiles ? (
        <div><Button tone="quiet" onClick={() => setEditing("details")}>Change details</Button></div>
      ) : null}
      {showDiscard ? (
        <div><Button tone="quiet" onClick={() => { setEditing(null); void transfer.updateReceipt("discard"); }}>{state === "uploading" ? "Cancel transfer" : "Discard these files"}</Button></div>
      ) : null}
      {allowSkip && showFiles && !state ? (
        <form action={transfer.connection ? skipDraft : skip}>
          <input name="connector_id" type="hidden" value={connectorId} />
          {transfer.connection ? <input name="connection_id" type="hidden" value={transfer.connection} /> : null}
          {displayName ? <input name="display_name" type="hidden" value={displayName} /> : null}
          <Button disabled={transfer.busy} tone="quiet" type="submit">Continue without a file</Button>
        </form>
      ) : null}
    </div>
  );
}
