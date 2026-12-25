"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useRef, useState } from "react";
import { Button } from "../components/button.tsx";
import { Row } from "../components/row.tsx";
import { IcDialog, IcDialogBackdrop, IcDialogDescription, IcDialogPopup, IcDialogPortal, IcDialogTitle } from "@pdpp/brand-react";
import { joinHuman } from "../lib/join-human.ts";
import { uploadsInProgress } from "../lib/uploads-in-progress.ts";

export function quitDataConnect() {
  window.location.assign(new URL("/__desktop/quit", window.location.origin).toString());
}

/** What quitting would cut off: running syncs (null when that could not be read) and uploads in this window. */
interface Question { syncs: readonly string[] | null; uploads: readonly string[] }

function uploadSentence(fileName: string): string {
  return `${fileName} is uploading. Quitting stops it, and you will need to import it again.`;
}

function syncSentence(syncs: readonly string[] | null): string {
  if (syncs === null) return "A sync may be running. Quitting stops it.";
  const one = syncs.length === 1;
  return `${joinHuman(syncs)} ${one ? "is" : "are"} syncing. Quitting stops ${one ? "it" : "them"}. What ${one ? "it has" : "they have"} copied so far is kept.`;
}

export function QuitDesktop({ quit = quitDataConnect, readRunning, readUploads = uploadsInProgress }: { quit?: () => void; readRunning: () => Promise<readonly string[] | null>; readUploads?: () => readonly string[] }) {
  const [question, setQuestion] = useState<Question | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const quitButton = useRef<HTMLButtonElement>(null);
  const keepRunning = useRef<HTMLButtonElement>(null);
  async function requestQuit() {
    setChecking(true);
    let syncs: readonly string[] | null;
    try { syncs = await readRunning(); } catch { syncs = null; }
    setChecking(false);
    const uploads = readUploads();
    if (syncs?.length === 0 && uploads.length === 0) {
      quit();
    } else {
      setQuestion({ syncs: syncs?.length === 0 ? [] : syncs, uploads });
    }
  }
  const sentences = question === undefined ? [] : [...(question.syncs?.length === 0 ? [] : [syncSentence(question.syncs)]), ...question.uploads.map(uploadSentence)];
  return (
    <>
      <Row
        action={<Button ref={quitButton} tone="outlined" disabled={checking} onClick={requestQuit} type="button">Quit DataConnect</Button>}
        name="DataConnect keeps running when you close this window. Syncs and your assistant pause while this computer sleeps."
      />
      <IcDialog onOpenChange={open => { if (!open) setQuestion(undefined); }} open={question !== undefined}>
        <IcDialogPortal>
          <IcDialogBackdrop />
          <IcDialogPopup finalFocus={quitButton} initialFocus={keepRunning}>
            <IcDialogTitle>{question?.syncs?.length === 0 ? "Quit while a file is uploading?" : "Quit while a sync is running?"}</IcDialogTitle>
            {sentences.map(text => <IcDialogDescription key={text}>{text}</IcDialogDescription>)}
            <div className="rr-g-stack">
              <Button onClick={quit} tone="danger" type="button">Quit</Button>
              <Button ref={keepRunning} tone="outlined" onClick={() => setQuestion(undefined)} type="button">Keep running</Button>
            </div>
          </IcDialogPopup>
        </IcDialogPortal>
      </IcDialog>
    </>
  );
}
