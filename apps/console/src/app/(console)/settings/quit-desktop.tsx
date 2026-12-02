"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { Button } from "../components/button.tsx";
import { Row } from "../components/row.tsx";
import { joinHuman } from "../lib/join-human.ts";

export function quitDataConnect() {
  window.location.assign(new URL("/__desktop/quit", window.location.origin).toString());
}

export function QuitDesktop({ quit = quitDataConnect, readRunning }: { quit?: () => void; readRunning: () => Promise<readonly string[] | null> }) {
  const [question, setQuestion] = useState<readonly string[] | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  async function requestQuit() {
    setChecking(true);
    let names: readonly string[] | null;
    try { names = await readRunning(); } catch { names = null; }
    setChecking(false);
    if (names?.length === 0) {
      quit();
    } else {
      setQuestion(names);
    }
  }
  return (
    <>
      <Row
        action={<Button tone="outlined" disabled={checking} onClick={requestQuit} type="button">Quit DataConnect</Button>}
        name="DataConnect keeps running when you close this window, so syncs and your assistant keep working."
      />
      {question === undefined ? null : <div aria-describedby="quit-description" aria-labelledby="quit-title" className="rr-g-stack" role="alertdialog">
        <p id="quit-title">Quit while a sync is running?</p>
        <p id="quit-description">{question === null ? "A sync may be running. Quitting stops it." : `${joinHuman(question)} ${question.length === 1 ? "is" : "are"} syncing. Quitting stops ${question.length === 1 ? "it" : "them"}. What ${question.length === 1 ? "it has" : "they have"} copied so far is kept.`}</p>
        <Button onClick={quit} tone="danger" type="button">Quit</Button>
        <Button tone="outlined" onClick={() => setQuestion(undefined)} type="button">Keep running</Button>
      </div>}
    </>
  );
}
