"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type FormEvent, useState } from "react";
import { Button, buttonClass } from "../../../components/button.tsx";
import { Field } from "../../../components/field.tsx";
import { OpenExternalLink } from "../../../components/open-external-link.tsx";
import type { StaticSecretSetup } from "../../../lib/ref-client.ts";
import { CredentialFields, type CredentialFieldSpec } from "../../../sources/add/credential-fields.tsx";
import { useConnectionFileUpload } from "./use-connection-file-upload.ts";

export function ConnectionFileUploadForm({ allowSkip, connectionId, connectorId, displayName, fields, setup, skip, skipDraft }: {
  readonly allowSkip: boolean;
  readonly connectionId?: string | undefined;
  readonly connectorId: string;
  readonly displayName?: string | undefined;
  readonly fields: readonly CredentialFieldSpec[];
  readonly setup: NonNullable<StaticSecretSetup["file_upload"]>;
  readonly skip: (form: FormData) => void | Promise<void>;
  readonly skipDraft: (form: FormData) => void | Promise<void>;
}) {
  const transfer = useConnectionFileUpload({ connectionId, connectorId, displayName });
  const [file, setFile] = useState<File | null>(null);
  const [folder, setFolder] = useState<readonly File[]>([]);
  const progress = transfer.upload?.files.reduce((total, entry) => total + entry.offset, 0) ?? 0;
  const size = transfer.upload?.files.reduce((total, entry) => total + entry.size, 0) ?? 0;
  const state = transfer.upload?.state;
  const canUseStored = state === "wrong_key" || state === "retry_needed" || state === "complete";
  const fieldsVisible = Boolean(file || canUseStored);
  const accept = setup.accepted_file_extensions.join(",") || undefined;
  const folderPicker = { webkitdirectory: "" };

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    void transfer.submit(file ? [file, ...folder] : [], values).then((saved) => {
      if (!saved) return;
      form.reset();
      setFile(null);
      setFolder([]);
    });
  }

  return (
    <div className="grid gap-4">
      {setup.help_text ? <p className="rr-g-second">{setup.help_text}</p> : null}
      {setup.acquisition_methods.length > 0 ? (
        <ul className="grid gap-2">
          {setup.acquisition_methods.map((method) => (
            <li key={method.label}>
              {method.help_url ? <OpenExternalLink className="rr-g-inline underline" href={method.help_url}>{method.label}</OpenExternalLink> : <strong>{method.label}</strong>}
              {method.detail ? <p className="rr-g-second">{method.detail}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}

      <form className="rr-g-form" onSubmit={handleSubmit}>
        <fieldset className="rr-g-form" disabled={transfer.busy}>
          <Field id="connection-upload-file" label={setup.label}>
            <input accept={accept} id="connection-upload-file" type="file" onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)} />
          </Field>
          {setup.folder_selection ? (
            <Field id="connection-upload-folder" label="Folder (optional)">
              <input {...folderPicker} id="connection-upload-folder" multiple type="file" onChange={(event) => setFolder(Array.from(event.currentTarget.files ?? []))} />
            </Field>
          ) : null}
          {fieldsVisible && fields.length > 0 ? <CredentialFields fields={fields} idPrefix="file-upload" required /> : null}
          {fieldsVisible ? (
            <div>
              <Button size="large" type="submit">{state === "wrong_key" && !file ? "Try different details" : state === "uploading" ? "Continue upload" : "Upload files"}</Button>
            </div>
          ) : null}
        </fieldset>
      </form>

      <div aria-live="polite" className="grid gap-2">
        {state === "uploading" && size > 0 ? (
          <>
            <label htmlFor="connection-upload-progress">{transfer.busy ? "Uploading files…" : "Choose the same files to continue the upload."}</label>
            <progress id="connection-upload-progress" max={size} value={progress} />
          </>
        ) : null}
        {state === "ready" ? <p>{transfer.paused ? "Files saved. Resume this source, then start a sync to read them." : transfer.runId ? "Files uploaded. Check the sync for the result." : "Files saved. Start a sync to read them."}</p> : null}
        {state === "opened" ? <p>Files read. See the sync for what was copied.</p> : null}
        {state === "wrong_key" ? <p>The saved details couldn’t open this file. You can try again without uploading it again.</p> : null}
        {state === "retry_needed" ? <p>The sync couldn’t read these files. You can try again without uploading them again.</p> : null}
        {transfer.error ? <p role="alert">{transfer.error}</p> : null}
      </div>

      {state === "ready" && !transfer.paused && !transfer.runId ? (
        <div><Button disabled={transfer.busy} onClick={() => { void transfer.syncSaved(); }}>Sync now</Button></div>
      ) : null}
      {transfer.runId ? <div><a className={buttonClass()} href={`/syncs/${encodeURIComponent(transfer.runId)}`}>View sync</a></div> : null}
      {allowSkip && !transfer.runId && (!state || state === "uploading" || state === "complete") ? (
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
