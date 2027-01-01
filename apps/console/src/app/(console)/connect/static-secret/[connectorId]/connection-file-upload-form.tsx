"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react";
import { countWords, formatCount } from "@pdpp/display/plain-words";
import { CONNECTION_UPLOAD_MAX_FILES } from "pdpp-reference-implementation/manual-upload-limits";
import { type FormEvent, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ProgressBar } from "@/components/ask/progress-bar.tsx";
import { Timestamp } from "@/components/ui/timestamp.tsx";
import { Button, buttonClass } from "../../../components/button.tsx";
import { Disclosure } from "../../../components/disclosure.tsx";
import { Field } from "../../../components/field.tsx";
import { FilePicker } from "../../../components/file-picker.tsx";
import { PasswordField } from "../../../components/new-password-field.tsx";
import { OpenExternalLink } from "../../../components/open-external-link.tsx";
import { Row } from "../../../components/row.tsx";
import { DEFAULT_LANGUAGE } from "../../../history/day-cut.ts";
import { instructionParagraphs } from "../../../lib/instruction-paragraphs.ts";
import type { StaticSecretSetup } from "../../../lib/ref-client.ts";
import { copyFailureLine } from "../../../settings/copy-text.ts";
import type { CredentialFieldSpec } from "../../../sources/add/credential-fields.tsx";
import { helpLinkLabel } from "../../../sources/add/credential-help.ts";
import { accountCopy, formatBytes } from "../../../sources/add/connect-copy.ts";
import { useCopyAddress } from "../../use-copy-address.ts";
import { fileUploadCopy, numberOfFolderFiles, oversizedFolderWords } from "./file-upload-copy.ts";
import { FOLDER_ACCESS_LOST, listImportFolder, readOnlyDirectoryPicker, unreadableFolderMember } from "./import-folder.ts";
import { type ImportStep, importMethods, importStepParam, readImportStep, savedFileDate } from "./import-journey.ts";
import styles from "./import-journey.module.css";
import { type Upload, type UploadChoice, useConnectionFileUpload } from "./use-connection-file-upload.ts";

type Setup = NonNullable<StaticSecretSetup["file_upload"]>;
type Method = Setup["acquisition_methods"][number];
type FolderChoice = { phase: "waiting" | "counting"; count: number };
const SECONDS_PER_MINUTE = 60;
const subscribeToBrowserCapabilities = () => () => undefined;
const supportsDirectoryPicker = () => Boolean(readOnlyDirectoryPicker());
const supportsFolderInput = () => "webkitdirectory" in document.createElement("input");
const assumeFileInputOnServer = () => true;
const assumeNoDirectoryPickerOnServer = () => false;

function Paragraphs({ text }: { text?: string | null | undefined }) {
  const paragraphs = instructionParagraphs(text);
  return paragraphs.length > 0 ? <div className="rr-g-instruction-paragraphs">{paragraphs.map((words, index) => <p key={index}>{words}</p>)}</div> : null;
}

function MethodLink({ method }: { method: Method }) {
  const { help_url: href } = method;
  const label = href ? helpLinkLabel(href) : null;
  return href && label ? <OpenExternalLink className="rr-g-inline underline" href={href}>{label}</OpenExternalLink> : null;
}

function UploadFields({ fields, values, change }: {
  fields: readonly CredentialFieldSpec[];
  values: Record<string, string>;
  change: (name: string, value: string) => void;
}) {
  return fields.map((field) => {
    const id = "upload-detail-" + field.name;
    const value = values[field.name] ?? (field.secret ? "" : field.defaultValue ?? "");
    const options = {
      autoComplete: field.autocomplete ?? "off",
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => change(field.name, event.currentTarget.value),
      placeholder: field.placeholder ?? undefined,
      value,
    };
    return field.type === "password" || field.secret
      ? <PasswordField {...options} id={id} key={id} label={field.label} />
      : <Field id={id} key={id} label={field.label}><IcInput {...options} id={id} type={field.type} /></Field>;
  });
}

function containsFolder(upload: Upload | null) {
  return Boolean(upload?.folder || upload?.files.some(({ archive, path }) => archive || path.includes("/")));
}

function readReplacementFor(): string | null {
  if (typeof window === "undefined") return null;
  const replacement = window.history.state?.importReplacementFor;
  return typeof replacement === "string" ? replacement : null;
}

function UploadResult({ receipt, source, sourceHref, primaryAction, maxFileBytes }: {
  receipt: Upload; source: string; sourceHref: string; primaryAction: boolean; maxFileBytes: number | null;
}) {
  const files = numberOfFolderFiles(receipt);
  const folder = containsFolder(receipt);
  const details = folder && files !== null
    ? countWords(files, { one: "file", other: "files" }, DEFAULT_LANGUAGE) + " added."
    : !folder && receipt.records_copied !== undefined
      ? countWords(receipt.records_copied, { one: "record", other: "records" }, DEFAULT_LANGUAGE) + " saved."
      : null;
  const oversized = receipt.oversized_files ?? 0;
  const changed = (receipt.skipped_files ?? 0) - oversized;
  const tone = primaryAction && folder ? "filled" : "outlined";
  return (
    <section className="rr-g-stack" aria-label="Import result">
      <p><strong>Import finished.{details ? " " + details : ""}</strong></p>
      {!receipt.skipped_files ? <p>Your original files haven’t changed.</p> : null}
      {changed > 0 ? <p>{countWords(changed, {
        one: "file changed or was deleted during the upload. It wasn’t added.",
        other: "files changed or were deleted during the upload. They weren’t added.",
      }, DEFAULT_LANGUAGE)}</p> : null}
      {oversized > 0 ? <p>{oversizedFolderWords(oversized, maxFileBytes)}</p> : null}
      <div><a className={buttonClass({ tone })} data-tone={tone} href={sourceHref}>See your {source} data</a></div>
    </section>
  );
}

function StepHeading({ label, number }: { label: string; number?: number }) {
  return <div>
    {number !== undefined ? <p className="rr-g-second">Step {number}</p> : null}
    <h2 className={styles.heading}>{label}</h2>
  </div>;
}

function ComputerInstructions({ method, address, share, back }: { method: Method; address: string; share: boolean; back: () => void }) {
  const copy = useCopyAddress(address);
  const [shareFailed, setShareFailed] = useState(false);
  async function shareLink() {
    setShareFailed(false);
    try { await navigator.share({ url: address }); }
    catch (error) { if (!(error instanceof Error && error.name === "AbortError")) setShareFailed(true); }
  }
  return (
    <section className="rr-g-stack">
      <StepHeading label="Use a computer" />
      <ol className="rr-g-steps" data-prose>
        {instructionParagraphs(method.detail).map((words, index) => <li key={index}>{words}</li>)}
        <li>On the computer, open this address, sign in and choose the copied folder.</li>
      </ol>
      <MethodLink method={method} />
      <p className="[overflow-wrap:anywhere]">{address}</p>
      {share ? <div><Button onClick={() => void shareLink()} size="large">Share the link</Button></div> : null}
      {shareFailed ? <p role="alert">Couldn’t share the link. Copy it instead.</p> : null}
      <div><Button onClick={() => void copy.copy()} size="large" tone={share ? "link" : undefined}>{copy.copied ? "Link copied" : "Copy the link"}</Button></div>
      {copy.error ? <p role="alert">{copyFailureLine("failed")}</p> : null}
      <div><Button onClick={back} tone="link">Back</Button></div>
    </section>
  );
}

/** Whether the words give this name or ending on its own, not as a piece of a longer one. */
function namesFile(words: string | null | undefined, name: string): boolean {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?<![\\w.-])${literal}(?![\\w-]|\\.\\w)`, "iu").test(words ?? "");
}

type ImportFormProps = {
  /** The source's own page links to the folder step. */
  readonly linkedFromSource?: boolean;
  readonly allowSkip: boolean;
  readonly askNameFor?: string | undefined;
  readonly connectionId?: string | undefined;
  readonly connectorId: string;
  readonly displayName?: string | undefined;
  readonly fields: readonly CredentialFieldSpec[];
  readonly initialStep?: ImportStep | null;
  readonly firstStepIntro?: ReactNode;
  readonly fromComputerLink?: boolean;
  readonly setup: Setup;
  readonly sourceName?: string | undefined;
  readonly title?: string | undefined;
  readonly skip: (form: FormData) => void | Promise<void>;
  readonly skipDraft: (form: FormData) => void | Promise<void>;
};

export function ConnectionFileUploadForm({ fallback, setup, ...props }: Omit<ImportFormProps, "setup"> & {
  readonly fallback?: ReactNode;
  readonly setup?: Setup | undefined;
}) {
  return setup ? <UploadJourney {...props} setup={setup} /> : fallback;
}

function UploadJourney({ allowSkip, askNameFor, connectionId, connectorId, displayName: givenName, fields, firstStepIntro, fromComputerLink, initialStep,
  linkedFromSource, setup, skip, skipDraft, sourceName, title }: ImportFormProps) {
  const [askForLostName] = useState(() => !givenName?.trim() && (initialStep === "file" || (typeof initialStep === "number" && (fields.length > 0 || initialStep > 0))));
  const [displayName, setDisplayName] = useState(givenName ?? "");
  const source = sourceName ?? "this source";
  const transfer = useConnectionFileUpload({ connectionId, connectorId, displayName, maxFileBytes: setup.max_file_bytes, sourceName });
  const [step, setStep] = useState<ImportStep | null>(initialStep ?? null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [file, setFile] = useState<File | null>(null);
  const [chosenAt, setChosenAt] = useState(0);
  const [filePickerKey, setFilePickerKey] = useState(0);
  const [folderChoice, setFolderChoice] = useState<FolderChoice | null>(null);
  const [waitSeconds, setWaitSeconds] = useState(0);
  const [directoryPickerRefused, setDirectoryPickerRefused] = useState(false);
  const hasDirectoryPicker = useSyncExternalStore(subscribeToBrowserCapabilities, supportsDirectoryPicker, assumeNoDirectoryPickerOnServer);
  const canPickFolder = useSyncExternalStore(subscribeToBrowserCapabilities, supportsFolderInput, assumeFileInputOnServer);
  const canCount = hasDirectoryPicker && !directoryPickerRefused;
  const [folderError, setFolderError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [replacementFor, setReplacementFor] = useState(readReplacementFor);
  const [correctCurrent, setCorrectCurrent] = useState(false);
  const [confirmedKey, setConfirmedKey] = useState(false);
  // A key typed here was let go after a save, so asking for it is asking again.
  const [keyLetGo, setKeyLetGo] = useState(false);
  const chooser = useRef<AbortController | null>(null);
  const folderBase = useRef<string | undefined>(undefined);
  const folderInput = "connection-upload-folder";

  useEffect(() => () => chooser.current?.abort(), []);

  const waitingOnBrowser = folderChoice?.phase === "waiting" && !canCount;
  useEffect(() => {
    if (!waitingOnBrowser) return;
    const start = Date.now();
    const timer = window.setInterval(() => setWaitSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [waitingOnBrowser]);

  useEffect(() => {
    function followHistory() {
      const address = new URL(window.location.href);
      if (transfer.connection && !address.searchParams.has("connection_id")) {
        address.searchParams.set("connection_id", transfer.connection);
        address.searchParams.set("draft_retry", "1");
        window.history.replaceState(window.history.state, "", address);
      }
      setStep(readImportStep(address.searchParams.get("import_step") ?? undefined));
      setReplacementFor(readReplacementFor());
    }
    window.addEventListener("popstate", followHistory);
    return () => window.removeEventListener("popstate", followHistory);
  }, [transfer.connection]);

  const minutes = Math.floor(waitSeconds / SECONDS_PER_MINUTE);
  const waitClock = minutes + ":" + String(waitSeconds % SECONDS_PER_MINUTE).padStart(2, "0");

  const methods = importMethods(setup.acquisition_methods);
  const folderLabel = methods.folder?.label ?? fileUploadCopy.folderLabel;
  const computer = setup.folder_selection ? methods.computer : undefined;
  const current = transfer.current;
  const upload = transfer.upload;
  const state = upload?.state;
  const staged = state === "uploading" || state === "invalid";
  const unfinished = staged || state === "complete";
  const replacing = replacementFor !== null && replacementFor === (upload?.id ?? current?.id) && !unfinished;
  const ready = unfinished ? undefined : transfer.ready;
  const folderUpload = containsFolder(upload);
  const primary = fields.length > 0 ? fields[0] : undefined;
  const haveDetails = fields.every((field) => !field.required || Boolean((values[field.name] ?? field.defaultValue)?.trim()));
  const singleField = fields.length === 1;
  const useSavedPrimary = state === "uploading" && folderUpload
    ? upload?.reused_primary === true : transfer.folderReuse && !transfer.needsPrimary;
  const fallbackPrimary = current?.primary_name ?? setup.accepted_file_names[0] ?? setup.label;
  const folderIntent = setup.folder_selection && (staged ? folderUpload : Boolean(current && !replacing));
  const computerStep = folderIntent && state !== "invalid" && step === "computer" && computer;
  const initialForm = !upload || (replacing && !unfinished);
  // A value is asked for at or after the step that explains it. A field whose own words are written as lines is such a
  // step by itself. Any other value is asked for with the file, after every step.
  const ownKeyStep = Boolean(primary) && (!methods.primary.length || fields.some((field) => field.helpText?.trim().includes("\n")));
  const fileStepNumber = Number(ownKeyStep) + methods.primary.length + 1;
  const firstStep = ownKeyStep ? "key" : methods.primary.length ? 0 : "file";
  const formStep = step === "computer" || step === "folder" || (step === "key" && !ownKeyStep) ||
    (typeof step === "number" && !methods.primary[step]) ?
    firstStep : step ?? firstStep;
  const selectedMethod = initialForm && typeof formStep === "number" ? methods.primary[formStep] : undefined;
  const showFirstStep = initialForm && formStep === firstStep;
  const keyStep = Boolean(initialForm && ownKeyStep && formStep === "key");
  const sourceHref = transfer.connection ? "/data-sources/" + encodeURIComponent(transfer.connection) : "/data-sources";
  const showCapture = initialForm && !folderIntent;
  const correction = correctCurrent && !unfinished ? current : upload;
  const wrongDetails = correction?.state === "wrong_key";
  const earlierRefused = current?.state === "wrong_key" && current.id !== upload?.id;
  const fileAllowed = Boolean(file && file.size > 0 && (
    (!setup.accepted_file_names.length && !setup.accepted_file_extensions.length) ||
    setup.accepted_file_names.includes(file.name) ||
    setup.accepted_file_extensions.some((extension) => file.name.toLowerCase().endsWith(extension))
  ));
  const inProgress = transfer.sending || transfer.checking;
  const receiptProgress = upload?.folder?.received_bytes ??
    upload?.files.slice(upload.reused_primary ? 1 : 0).reduce((sum, entry) => sum + entry.offset, 0) ?? 0;
  const receiptSize = upload?.folder ? upload.folder.total_bytes - (upload.folder.omitted_bytes ?? 0) :
    upload?.files.slice(upload.reused_primary ? 1 : 0).reduce((sum, entry) => sum + entry.size, 0) ?? 0;

  function goTo(next: ImportStep | null, replace = false, replacement = replacing ? replacementFor : null) {
    setStep(next);
    setReplacementFor(replacement);
    const address = new URL(window.location.href);
    if (next === null) address.searchParams.delete("import_step");
    else address.searchParams.set("import_step", importStepParam(next));
    address.searchParams.delete("import_run");
    const previous = window.history.state;
    if (address.href === window.location.href && replacement === (previous?.importReplacementFor ?? null)) return;
    const historyState = { ...previous, importReplacementFor: replacement, importFromFolder: next === "computer" };
    if (replace) window.history.replaceState(historyState, "", address);
    else window.history.pushState(historyState, "", address);
  }

  function valueChange(name: string, value: string) {
    setValues((previous) => ({ ...previous, [name]: value }));
  }

  function fieldValues() {
    const form = new FormData();
    for (const field of fields) form.set(field.name, values[field.name] ?? (field.secret ? "" : field.defaultValue ?? ""));
    return form;
  }

  function beginNewFile(next: ImportStep = "file") {
    setFile(null);
    setFilePickerKey((key) => key + 1);
    goTo(next, false, upload?.id ?? current?.id ?? null);
  }

  function submitFile(event: FormEvent) {
    event.preventDefault();
    if (!file || !fileAllowed || !haveDetails) return;
    const target = replacing && !staged ? null : upload;
    void transfer.submit([{ file }], fieldValues(), target).then((saved) => {
      clearAfterSaving(saved);
    });
  }

  function clearAfterSaving(saved: boolean | undefined) {
    if (!saved) return;
    if (Object.values(values).some(Boolean)) setKeyLetGo(true);
    setValues({});
    setFile(null);
    setFilePickerKey((key) => key + 1);
    setConfirmedKey(false);
  }

  function startFolder(files: readonly UploadChoice[], count = files.length, unreadable = 0,
    selection?: Parameters<typeof transfer.submit>[5]) {
    setFolderChoice(null);
    if (count > CONNECTION_UPLOAD_MAX_FILES) {
      setFolderError("This folder has " + formatCount(count, DEFAULT_LANGUAGE) + " files. The most is 100,000. Choose a smaller folder.");
      return;
    }
    if (!files.length && !selection?.resume) {
      setFolderError(unreadable ? fileUploadCopy.emptyFolder
        : "This folder is empty. Choose the folder that goes with this file.");
      return;
    }
    setFolderError(null);
    if (!useSavedPrimary && (!file || !fileAllowed || !haveDetails)) return;
    const choices = useSavedPrimary || !file ? files : [{ file }, ...files];
    if (step !== "folder") goTo("folder");
    void transfer.submit(choices, useSavedPrimary ? null : fieldValues(), upload, folderBase.current, unreadable, selection).then((saved) => {
      clearAfterSaving(saved);
      if (saved) goTo(null, true);
    });
  }

  function nativeFolder(files: readonly File[]) {
    if (!folderChoice) return;
    if (files.some((member) => !member.webkitRelativePath)) {
      setFolderError(fileUploadCopy.folderUnavailable);
      setFolderChoice(null);
      return;
    }
    startFolder(files.map((member) => ({ file: member })));
  }

  function stopCounting() {
    chooser.current?.abort();
    setFolderChoice(null);
  }

  async function chooseDirectory() {
    const pick = readOnlyDirectoryPicker();
    if (!pick) return;
    folderBase.current = current?.id;
    const abort = new AbortController();
    chooser.current?.abort();
    chooser.current = abort;
    setFolderError(null);
    setFolderChoice({ phase: "waiting", count: 0 });
    let reading = false;
    try {
      const directory = await pick({ mode: "read" });
      abort.signal.throwIfAborted();
      reading = true;
      setFolderChoice({ phase: "counting", count: 0 });
      let resume: Awaited<ReturnType<typeof transfer.prepareFolderResume>>;
      try {
        resume = await transfer.prepareFolderResume(abort.signal);
      } catch {
        // The server's list could not be read. The browser did open the folder, so its window stays on offer.
        if (abort.signal.aborted) return;
        setFolderChoice(null);
        setFolderError(fileUploadCopy.stopped);
        transfer.retryLoad();
        return;
      }
      const { files, count, unreadable } = await listImportFolder(directory, abort.signal,
        (found) => setFolderChoice({ phase: "counting", count: found }), resume?.settledPaths);
      abort.signal.throwIfAborted();
      startFolder(files, count, unreadable, { root: directory.name, resume });
    } catch (error) {
      if (abort.signal.aborted) return;
      setFolderChoice(null);
      const name = error instanceof Error ? error.name : "";
      if (name === "AbortError") return;
      if (reading && (unreadableFolderMember(error) || name === "NotAllowedError" ||
        (error instanceof Error && error.message === FOLDER_ACCESS_LOST))) {
        setFolderError(FOLDER_ACCESS_LOST);
        return;
      }
      setDirectoryPickerRefused(true);
      if (!canPickFolder) setFolderError(fileUploadCopy.folderUnavailable);
    }
  }

  async function deleteUpload() {
    if (!await transfer.updateReceipt("discard")) return;
    setConfirmDelete(false);
    setFile(null);
    setFilePickerKey((key) => key + 1);
    goTo(null);
  }

  function backFromComputer() {
    if (window.history.state?.importFromFolder) window.history.back();
    else goTo("folder", true);
  }

  function zipPicker() {
    return <FilePicker accept=".zip" buttonLabel="Choose a ZIP" clearOnOpen disabled={!useSavedPrimary && (!fileAllowed || !haveDetails)}
      id="connection-upload-zip" onOpen={() => { folderBase.current = current?.id; }} onFilesChange={(files) => {
        const zip = files[0];
        if (zip) startFolder([{ file: zip, archive: true }]);
      }} showNames={false} />;
  }

  function help(showZip = false) {
    if (!methods.help.length && !showZip) return null;
    return (
      <Disclosure label="Need help?">
        <div className="rr-g-stack">
          {methods.help.map((method, index) => (
            <section className="rr-g-stack" key={index}>
              <h3 className="font-medium">{method.label}</h3>
              <Paragraphs text={method.detail} />
              <MethodLink method={method} />
            </section>
          ))}
          {showZip ? zipPicker() : null}
        </div>
      </Disclosure>
    );
  }

  function fileChooser(inFolder = false) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const date = file && savedFileDate(file.lastModified, chosenAt, zone);
    const extensions = [...setup.accepted_file_names, ...setup.accepted_file_extensions].join(", ");
    return (
      <>
        {file && fileAllowed ? <div>
          <p className="[overflow-wrap:anywhere]"><strong>{file.name}</strong></p>
          <p className="rr-g-second">{formatBytes(file.size)}{date ? " · saved " + date.summary : ""}</p>
        </div> : null}
        <FilePicker buttonLabel={file && fileAllowed ? "Choose another file" : "Choose a file"}
          buttonTone={file && fileAllowed ? "link" : inFolder ? "outlined" : "filled"} clearOnOpen id="connection-upload-file"
          key={filePickerKey} onFilesChange={(files) => {
            setChosenAt(Date.now());
            setFile(files[0] ?? null);
          }} showNames={false} />
        {date?.older && fileAllowed ? <p>This file was saved on {date.older}. Choose a newer one if there is one.</p> : null}
        {file && !fileAllowed ? <p role="alert">This isn’t the {setup.label}.{extensions ? " Choose a file named or ending in " + extensions + "." : ""}</p> : null}
      </>
    );
  }

  /** What the connector says about the file, and the names to look for when those words leave one out. */
  function fileWords() {
    const { accepted_file_names: names, accepted_file_extensions: endings } = setup;
    const said = [...names, ...endings].every((name) => namesFile(setup.help_text, name));
    const parts = [names.length ? "is named " + names.join(" or ") : null, endings.length ? "ends in " + endings.join(" or ") : null].filter(Boolean);
    return (
      <>
        <Paragraphs text={setup.help_text} />
        {said ? null : <p className="[overflow-wrap:anywhere]">{names.length ? "The file " + parts.join(", or its name ") : "The file name " + parts[0]}.</p>}
      </>
    );
  }

  /** The steps already read, for the person who has to look something up while choosing the file. */
  function stepsAgain() {
    if (!methods.primary.length) return null;
    return (
      <Disclosure label="See the steps again">
        <div className="rr-g-stack">
          {methods.primary.map((method, index) => (
            <section className="rr-g-stack" key={index}>
              <h3 className="font-medium">{method.label}</h3>
              <Paragraphs text={method.detail} />
              <MethodLink method={method} />
            </section>
          ))}
        </div>
      </Disclosure>
    );
  }

  /** The key's own words, wherever it is asked for away from its step. */
  function keyWords() {
    return fields.map((field) => <Paragraphs key={field.name} text={field.helpText} />);
  }

  function skipImport() {
    if (!allowSkip || upload) return null;
    return (
      <form action={transfer.connection ? skipDraft : skip} className="rr-g-stack">
        <input name="connector_id" type="hidden" value={connectorId} />
        {transfer.connection ? <input name="connection_id" type="hidden" value={transfer.connection} /> : null}
        {displayName ? <input name="display_name" type="hidden" value={displayName} /> : null}
        <div><Button tone="link" type="submit">Skip the {title ?? setup.label}</Button></div>
        <p className="rr-g-second">Nothing from it comes in then. You can add it later.</p>
      </form>
    );
  }

  const showFinished = !replacing && !staged && !folderChoice && current?.finished_at !== undefined;
  const currentFolderCount = current ? numberOfFolderFiles(current) : null;
  const lowSpace = transfer.error?.startsWith("Your server doesn’t have enough free space");
  const earlier = transfer.earlier.filter((entry) => lowSpace || !current?.backup_id || (entry.backup_id ?? entry.id) !== current.backup_id);

  const correctionLink = earlierRefused && !folderChoice && !unfinished ? (
    <div><Button onClick={() => setCorrectCurrent(true)} tone="outlined">Correct details for {current.primary_name}</Button></div>
  ) : null;
  const history = (
    <>
      {!transfer.busy && current && !staged && !replacing && !folderChoice ? (
        <section className="rr-g-stack">
          <p className="[overflow-wrap:anywhere]">Imported: {current.primary_name}
            {currentFolderCount ? " and " + countWords(currentFolderCount, { one: "file", other: "files" }, DEFAULT_LANGUAGE) + " from its folder" : null},
            {" "}<Timestamp mode="absolute" precision="date" value={current.saved_at} /></p>
          <div><Button onClick={() => beginNewFile(firstStep)} tone="outlined">Import a newer file</Button></div>
          {setup.folder_selection && containsFolder(current) && step !== "folder" ? (
            <div><Button onClick={() => goTo("folder")} tone="outlined">Choose the folder again</Button></div>
          ) : null}
        </section>
      ) : null}
      {!transfer.busy && !folderChoice && transfer.storedBytes > 0 ? <p className="rr-g-second">The uploaded files take {formatBytes(transfer.storedBytes)} on your server.</p> : null}
      {!transfer.busy && !folderChoice && earlier.length > 0 ? (
        <section className="rr-g-stack" aria-labelledby="earlier-source-files">
          <h2 className="font-medium" id="earlier-source-files">Earlier files</h2>
          <ul className="rr-g-stack">
            {earlier.map((entry) => (
              <li key={entry.id}>
                <Row name={entry.primary_name} second={<><Timestamp mode="absolute" precision="date" value={entry.saved_at} /> · {formatBytes(entry.stored_bytes ?? 0)}</>}>
                  <div className="rr-g-form__submit">
                    {!unfinished && !lowSpace ? <Button aria-label={"Use these again · " + entry.primary_name} onClick={() => { goTo(null); void transfer.updateReceipt("activate", entry.id); }} tone="quiet">Use these again</Button> : null}
                    <Button aria-label={"Remove · " + entry.primary_name} onClick={() => void transfer.updateReceipt("discard", entry.id)} tone="quiet">Remove</Button>
                  </div>
                </Row>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );

  if (transfer.loadFailed) {
    return <section className="rr-g-stack"><p role="alert">Couldn’t check for an unfinished upload.</p>
      <div><Button onClick={transfer.retryLoad} tone="outlined">Try again</Button></div></section>;
  } else if (transfer.loading) {
    return <p role="status">Checking for an unfinished upload…</p>;
  } else if (transfer.starting) {
    return <p role="status">Starting the import…</p>;
  } else if (confirmDelete) {
    return (
      <section aria-label="Delete this upload" className="rr-g-stack">
        <p>{receiptProgress ? "Delete the " + formatBytes(receiptProgress) + " you uploaded?" : "Delete this upload?"} What is already imported and your original files stay.</p>
        <div className="rr-g-form__submit">
          <Button disabled={transfer.busy} onClick={() => void deleteUpload()} tone="danger">Delete</Button>
          <Button disabled={transfer.busy} onClick={() => setConfirmDelete(false)} tone="quiet">Keep</Button>
        </div>
        {transfer.error ? <p role="alert">{transfer.error}</p> : null}
      </section>
    );
  } else if (inProgress || transfer.saving) {
    return (
      <section aria-live="polite" className="rr-g-stack">
        {folderIntent || folderUpload ? <StepHeading label={folderLabel} /> : null}
        {transfer.checking ? <p>Checking the files…{upload?.folder ? " " + formatCount(transfer.checkedFiles, DEFAULT_LANGUAGE) + " of " +
          formatCount(upload.folder.file_count, DEFAULT_LANGUAGE) : ""}</p> : null}
        {transfer.sending ? (
          <>
            <p>Uploading… {formatBytes(receiptProgress)} of {formatBytes(receiptSize)}</p>
            <ProgressBar label="Upload progress" percent={receiptSize ? receiptProgress / receiptSize * 100 : 0} />
            {upload?.folder ? <p>{formatCount(upload.folder.index, DEFAULT_LANGUAGE)} of {countWords(upload.folder.file_count, { one: "file", other: "files" }, DEFAULT_LANGUAGE)}</p> : null}
          </>
        ) : null}
        {transfer.saving ? <p>Saving the files…</p> : null}
        <p>{folderIntent || folderUpload ? fileUploadCopy.keepFolderOpen : fileUploadCopy.keepOpen}</p>
        {inProgress ? <div><Button onClick={transfer.stopForNow} tone="outlined">Stop for now</Button></div> : null}
      </section>
    );
  } else if (ready && !replacing) {
    // The folder can be added once the file is read. Said now, for the person who leaves the page before that.
    const next = setup.folder_selection && ready.run_id && !containsFolder(ready) ? (
      <section aria-label="Next part" className="rr-g-stack">
        <h2 className="font-medium">Next: {folderLabel}</h2>
        <p>You can do that when this part is done.{linkedFromSource ? " You find it under Data sources > " + source + "." : null}</p>
        {linkedFromSource ? <div><a className={buttonClass({ tone: "outlined" })} href={sourceHref}>Open {source}</a></div> : null}
      </section>
    ) : null;
    return (
      <section aria-live="polite" className="rr-g-stack">
        {ready.waiting_for_sign_in && ready.run_id ? (
          <>
            <StepHeading label={"Sign in to " + source} {...(!containsFolder(ready) && { number: fileStepNumber + 1 })} />
            <p>{containsFolder(ready) ? fileUploadCopy.uploaded : "Your file is uploaded."} {source} now needs your sign-in.</p>
            <div><a className={buttonClass({ size: "large", tone: "filled" })} href={`/sync-history/${encodeURIComponent(ready.run_id)}/stream`}>Continue</a></div>
          </>
        ) : ready.run_id ? (
          <>
            <p>{containsFolder(ready) ? fileUploadCopy.uploaded : "Adding your data…"}</p>
            {transfer.addedSoFar ? <p role="status">{countWords(transfer.addedSoFar, { one: "record", other: "records" }, DEFAULT_LANGUAGE)} added so far.</p> : null}
            <p>{ready.checking_for_sign_in !== false ? "Keep this page open for a moment. " + source + " may need your sign-in."
              : containsFolder(ready) ? "You can close this page. DataConnect is adding them now."
              : next && linkedFromSource ? "You can close this page. DataConnect goes on without it." : "You can close this page. To see how far it is, open Data sources > " + source + "."}</p>
          </>
        ) : (
          <>
            <p>{transfer.paused ? fileUploadCopy.uploaded + " " + source + " is paused. Resume it to import them." : fileUploadCopy.uploaded}</p>
            {transfer.paused ? <div><a className={buttonClass()} href={sourceHref}>Open {source}</a></div>
              : <div><Button disabled={transfer.busy} onClick={() => void transfer.syncSaved(ready)} size="large">Import now</Button></div>}
            {transfer.error ? <p role="alert">{transfer.error}</p> : null}
            {!transfer.paused && ready.id !== current?.id ? <div><Button onClick={() => setConfirmDelete(true)} tone="link">Delete this upload</Button></div> : null}
          </>
        )}
        {next}
      </section>
    );
  } else if (computerStep && transfer.connection) {
    const sharePath = `/connect/static-secret/${encodeURIComponent(connectorId)}?connection_id=${encodeURIComponent(transfer.connection)}&import_step=folder&computer_link=1`;
    const address = typeof window === "undefined" ? sharePath : new URL(sharePath, window.location.origin).href;
    return <>
      <ComputerInstructions address={address} back={backFromComputer} method={computerStep}
        share={typeof navigator !== "undefined" && typeof navigator.share === "function"} />
      {staged ? <div><Button onClick={() => setConfirmDelete(true)} tone="link">Delete this upload</Button></div> : null}
    </>;
  } else if (state === "complete" || (wrongDetails && !replacing)) {
    const savedDetails = !wrongDetails && Boolean(correction?.reused_primary || correction?.backup_id);
    const label = primary?.label;
    return (
      <section className="rr-g-stack">
        {wrongDetails ? (
          <>
            <p className="[overflow-wrap:anywhere]">{singleField ? "This " + label?.toLowerCase() + " doesn’t" : "These details don’t"} open {correction?.primary_name}.</p>
            <p>The file is uploaded already. {singleField ? "Check your " + label?.toLowerCase() + " and try again." : "Check them and try again."}</p>
          </>
        ) : <p>{fileUploadCopy.uploaded}</p>}
        {savedDetails ? null : <>{keyWords()}<UploadFields fields={fields} values={values} change={valueChange} /></>}
        <div><Button disabled={(!savedDetails && !haveDetails) || transfer.busy} onClick={() => void transfer.submit([], savedDetails ? null : fieldValues(), correction).then((saved) => {
          clearAfterSaving(saved);
          if (saved) setCorrectCurrent(false);
        })}
          size="large">{wrongDetails ? "Try again" : "Import now"}</Button></div>
        {!unfinished ? <div><Button onClick={() => beginNewFile()} tone="link">Choose another file</Button></div> : null}
        {unfinished || correction?.id !== current?.id ? <div><Button onClick={() => setConfirmDelete(true)} tone="link">Delete this upload</Button></div> : null}
        {correctCurrent ? <div><Button onClick={() => setCorrectCurrent(false)} tone="link">Back</Button></div> : null}
        {help()}
        {transfer.error ? <p role="alert">{transfer.error}</p> : null}
      </section>
    );
  } else if (state === "retry_needed" && !replacing) {
    return (
      <section className="rr-g-stack">
        <p>The import stopped before it finished. Your files are saved.</p>
        {transfer.paused ? <div><a className={buttonClass()} href={sourceHref}>Open {source}</a></div> :
          <div><Button disabled={transfer.busy} onClick={() => void transfer.syncSaved()} size="large">Try again</Button></div>}
        {upload?.id !== current?.id ? <div><Button onClick={() => setConfirmDelete(true)} tone="link">Delete this upload</Button></div> : null}
        {transfer.error ? <p role="alert">{transfer.error}</p> : null}
      </section>
    );
  } else if (folderIntent && (step === "folder" || !current || !containsFolder(current) || staged || folderChoice)) {
    const stopped = staged && folderUpload && state === "uploading";
    const checking = !useSavedPrimary && (!fileAllowed || !haveDetails);
    const copiedFolder = fromComputerLink && useSavedPrimary && !staged;
    const sharedZip = fromComputerLink && !canCount && !canPickFolder && !staged;
    const resumeZip = stopped && upload?.files.some((entry) => entry.archive);
    return (
      <div className="rr-g-stack">
        {transfer.error ? <p role="alert" className="[overflow-wrap:anywhere]">{transfer.error}</p> : null}
        {showFinished && current && !copiedFolder ? <UploadResult primaryAction={false} receipt={current} source={source} sourceHref={sourceHref} maxFileBytes={setup.max_file_bytes} /> : null}
        {correctionLink}
        <section className="rr-g-stack" aria-label={folderLabel}>
          <div hidden={Boolean(folderChoice)}>
            <div className="rr-g-stack">
              {!copiedFolder ? <StepHeading label={folderLabel} /> : null}
              {state === "invalid" ? <p>These files couldn’t be saved. Delete this upload before choosing the files again.</p> : stopped ? (
                <>
                  <p>{receiptProgress ? "The upload stopped. " + formatBytes(receiptProgress) + " of " + formatBytes(receiptSize) + " is saved." : fileUploadCopy.nothingSaved}</p>
                  <p>{receiptProgress
                    ? "Choose the same " + (resumeZip ? "ZIP" : "folder") + " again to go on. What is saved isn’t sent again."
                    : resumeZip ? "Choose the ZIP again." : "Choose the folder again."}{canCount || resumeZip ? "" : " Your browser has to open the whole folder again first."}</p>
                  {receiptProgress > 0 ? <p>You can do that now, or in the next 7 days under Data sources &gt; {source}. After that, the upload starts from the beginning.</p> : null}
                  {upload?.folder && upload.folder.manifest_index === upload.folder.file_count
                    ? <p>{fileUploadCopy.addedSince}</p> : null}
                </>
              ) : copiedFolder ? <p>{sharedZip ? "Choose a ZIP of the folder you copied." : "Choose the folder you copied from the phone."}</p>
                : <Paragraphs text={methods.folder?.detail} />}
              {!copiedFolder && state !== "invalid" && !stopped && canCount ? <p>Your browser asks whether this site may view the files. Allow it. The upload then starts by itself.</p> : null}
              {!copiedFolder && state !== "invalid" && !stopped && !canCount && canPickFolder ? (
                <>
                  <p>With thousands of files, this browser can need half an hour before the upload starts. It can’t show how far it is.</p>
                  <p>Then it asks whether to upload the files to this site. Say yes. The upload then starts by itself.</p>
                </>
              ) : null}
              {state !== "invalid" && !useSavedPrimary ? (
                <>
                  <p>Choose {fallbackPrimary} again, then the folder. Your earlier import stays available.</p>
                  {fileChooser(true)}
                  {fields.map((field) => <Paragraphs key={field.name} text={field.helpText} />)}
                  <UploadFields fields={fields} values={values} change={valueChange} />
                </>
              ) : null}
              {state === "invalid" ? null : resumeZip ? (
                <FilePicker accept=".zip" buttonLabel="Choose a ZIP" clearOnOpen disabled={checking} id="connection-resume-zip"
                  onFilesChange={(files) => { if (files[0]) startFolder([{ file: files[0], archive: true }]); }} showNames={false} />
              ) : canCount ? (
                <div><Button disabled={checking} onClick={() => void chooseDirectory()} size="large">Choose the folder</Button></div>
              ) : canPickFolder ? (
                <FilePicker buttonLabel="Choose the folder" buttonTone="filled" clearOnOpen directory disabled={checking} id={folderInput}
                  onCancel={() => setFolderChoice(null)} onFilesChange={nativeFolder}
                  onOpen={() => {
                    folderBase.current = current?.id;
                    setFolderError(null);
                    setWaitSeconds(0);
                    setFolderChoice({ phase: "waiting", count: 0 });
                  }} showNames={false} />
              ) : sharedZip ? zipPicker() : null}
              {!fromComputerLink && computer && state !== "invalid" ? <div><Button onClick={() => goTo("computer")} tone="outlined">{computer.label}</Button></div> : null}
              {staged ? <div><Button onClick={() => setConfirmDelete(true)} tone="link">Delete this upload</Button></div> : null}
              {!staged && !copiedFolder ? (
                <>
                  <div><a className={buttonClass({ tone: "link" })} href={sourceHref}>Do this later</a></div>
                  <p className="rr-g-second">You find it under Data sources &gt; {source}.</p>
                </>
              ) : null}
              {!canCount && !canPickFolder && !sharedZip && !resumeZip ? <p role="status">{fileUploadCopy.folderUnavailable}</p> : null}
              {folderError ? <p role="alert" className="[overflow-wrap:anywhere]">{folderError}</p> : null}
              {!copiedFolder ? help(!staged && !sharedZip) : null}
            </div>
          </div>
          {folderChoice ? (
            <div className="rr-g-stack" aria-live="polite">
              <StepHeading label={folderLabel} />
              {folderChoice.phase === "counting" ? (
                <>
                  <p>Looking through the folder…{folderChoice.count > 0
                    ? " " + countWords(folderChoice.count, { one: "file", other: "files" }, DEFAULT_LANGUAGE) + " found so far" : null}</p>
                  <p>{fileUploadCopy.keepFolderOpen}</p>
                  <div><Button onClick={stopCounting} tone="outlined">Stop for now</Button></div>
                </>
              ) : (
                <>
                  <p>Waiting for your browser to open the folder…</p>
                  {!canCount ? <p aria-live="off" role="timer">{waitClock} so far</p> : null}
                  {!canCount ? <p>{minutes >= 40
                    ? "This is taking longer than usual. " + (computer && !fromComputerLink ? "You can keep waiting, or use a computer. " : "You can keep waiting. ") + "Your first import is already saved."
                    : "Half an hour is normal for thousands of files. Keep this page open and the screen on. Your first import is already saved."}</p> : null}
                  {minutes >= 40 && computer && !fromComputerLink ? <div><Button onClick={() => { stopCounting(); goTo("computer"); }} tone="outlined">{computer.label}</Button></div> : null}
                  <div><a className={buttonClass({ tone: "outlined" })} href={sourceHref} onClick={stopCounting}>Do this later</a></div>
                </>
              )}
            </div>
          ) : null}
        </section>
        {!copiedFolder ? history : null}
      </div>
    );
  } else {
    return (
      <div className="rr-g-stack">
        {transfer.error ? <p role="alert" className="[overflow-wrap:anywhere]">{transfer.error}</p> : null}
        {showFinished && current ? <UploadResult primaryAction receipt={current} source={source} sourceHref={sourceHref} maxFileBytes={setup.max_file_bytes} /> : null}
        {correctionLink}
        {staged && state === "invalid" ? (
          <section className="rr-g-stack">
            <p>This file couldn’t be saved. Delete this upload before choosing the file again.</p>
            <div><Button onClick={() => setConfirmDelete(true)} tone="link">Delete this upload</Button></div>
          </section>
        ) : showCapture || (staged && !folderUpload) ? (
          <>
            {showCapture && showFirstStep ? <><Paragraphs text={setup.description} />{firstStepIntro}</> : null}
            {askNameFor && !transfer.connection && (showFirstStep || (formStep === "file" && askForLostName)) ? (
              <Field id="connection-upload-name" label={accountCopy.nameLabel}>
                <IcInput id="connection-upload-name" maxLength={200} onChange={(event) => setDisplayName(event.currentTarget.value)}
                  placeholder={accountCopy.namePlaceholder(askNameFor)} value={displayName} />
              </Field>
            ) : null}
            {keyStep && primary ? (
              <section className="rr-g-stack">
                <StepHeading label={primary.label} number={1} />
                {keyWords()}
                <UploadFields fields={fields} values={values} change={valueChange} />
                <p className="rr-g-second">Stored encrypted on your server. Used only for {source}.</p>
                <div><Button disabled={!haveDetails} onClick={() => { setConfirmedKey(true); goTo(methods.primary.length ? 0 : "file"); }} size="large">Next</Button></div>
                {help()}
                {skipImport()}
              </section>
            ) : selectedMethod && typeof formStep === "number" ? (
              <section className="rr-g-stack">
                <StepHeading label={selectedMethod.label} number={formStep + Number(ownKeyStep) + 1} />
                <Paragraphs text={selectedMethod.detail} />
                <MethodLink method={selectedMethod} />
                <div className="rr-g-form__submit">
                  <Button onClick={() => goTo(formStep + 1 < methods.primary.length ? formStep + 1 : "file")} size="large">Next</Button>
                  {formStep > 0 || ownKeyStep ? <Button onClick={() => goTo(formStep > 0 ? formStep - 1 : "key")} tone="link">Back</Button> : null}
                </div>
                <p className="rr-g-second">This page keeps your place.</p>
                {formStep === firstStep ? skipImport() : null}
              </section>
            ) : (
              <>
                <form className="rr-g-form" onSubmit={submitFile}>
                  {state === "uploading" ? (
                    <>
                      <p className="[overflow-wrap:anywhere]">{receiptProgress
                        ? "The upload of " + (upload?.primary_name ?? "this file") + " stopped. " + formatBytes(receiptProgress) + " of " + formatBytes(receiptSize) + " is saved. Choose the same file again to go on."
                        : fileUploadCopy.nothingSaved + " Choose the same file again."}</p>
                      {fileWords()}
                    </>
                  ) : (
                    <>
                      <StepHeading label={setup.label} number={fileStepNumber} />
                      {fileWords()}
                    </>
                  )}
                  {fileChooser()}
                  {primary && !confirmedKey ? (
                    <>
                      {state === "uploading" || keyLetGo
                        ? <p>Enter your {singleField ? primary.label.toLowerCase() : "details"} again. This page doesn’t keep {singleField ? "it" : "them"} until you import.</p>
                        : null}
                      {keyWords()}
                      <UploadFields fields={fields} values={values} change={valueChange} />
                      <p className="rr-g-second">Stored encrypted on your server. Used only for {source}.</p>
                    </>
                  ) : null}
                  <div><Button disabled={!fileAllowed || !haveDetails || transfer.busy} size="large" tone={fileAllowed ? "filled" : "outlined"} type="submit">{state === "uploading" && fileAllowed ? "Go on" : "Import"}</Button></div>
                  {!file ? <p className="rr-g-second">{fileUploadCopy.chooseFile}</p> : null}
                </form>
                {staged ? <div><Button onClick={() => setConfirmDelete(true)} tone="link">Delete this upload</Button></div> : null}
                {stepsAgain()}
                {help()}
                {firstStep === "file" ? skipImport() : null}
              </>
            )}
          </>
        ) : null}
        {history}
      </div>
    );
  }
}
