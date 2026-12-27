"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "../../components/button.tsx";
import { RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { joinHuman } from "../../lib/join-human.ts";
import { answerKeptKindsAction, saveKeptKindsAction } from "./config-actions.ts";
import type { KeptKind } from "./kept-kinds.ts";

interface Props {
  /** The settings the choice is made against; a save against older ones is refused. */
  readonly base: { readonly epoch: number; readonly revision: number };
  readonly connectionId: string;
  readonly connectorId: string;
  readonly kinds: readonly KeptKind[];
  /** The collector on the person's computer is too old to leave anything out. */
  readonly outdatedCollector: boolean;
  /** An app's proposal that waits for the owner: what it would no longer keep. */
  readonly proposal: { readonly by: string; readonly leftOut: readonly string[]; readonly revision: number } | null;
}

const SAVE_FAILED = "Couldn’t save this choice. Try again.";

/** Which kinds of data this source copies. Switching one off never deletes what is stored. */
export function WhatToKeep({ base, connectionId, connectorId, kinds, outdatedCollector, proposal }: Props) {
  const router = useRouter();
  const [draft, setDraft] = useState<Readonly<Record<string, boolean>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [isPending, startTransition] = useTransition();
  const keeps = (kind: KeptKind) => draft[kind.name] ?? kind.kept;
  const changed = kinds.filter((kind) => keeps(kind) !== kind.kept);
  const turnedOff = changed.filter((kind) => kind.kept);
  const turnedOn = changed.filter((kind) => !kind.kept);
  const none = !kinds.some(keeps);

  const run = (write: () => Promise<{ ok: true } | { ok: false; stale: boolean }>) => {
    setFailure(null);
    setSaved(false);
    startTransition(async () => {
      const result = await write();
      if (result.ok) {
        setDraft({});
        setSaved(true);
      } else {
        setFailure(result.stale ? "These settings have changed in the meantime. Check your choice and save again." : SAVE_FAILED);
      }
      router.refresh();
    });
  };

  return (
    <RowGroup id="what-to-keep" label="What to keep" note="Choose what this data source copies.">
      {proposal ? (
        <div className="rr-g-stack" data-testid="kept-kinds-proposal">
          <p>
            {proposal.by} asked to {proposal.leftOut.length ? `keep everything except ${joinHuman(proposal.leftOut)}` : "keep everything"}. Nothing changes until you confirm.
          </p>
          <div className="rr-g-buttons">
            <Button disabled={isPending} onClick={() => run(() => answerKeptKindsAction({ accept: true, connectionId, connectorId, revision: proposal.revision }))} tone="outlined" type="button">Confirm</Button>
            <Button disabled={isPending} onClick={() => run(() => answerKeptKindsAction({ accept: false, connectionId, connectorId, revision: proposal.revision }))} tone="outlined" type="button">Don’t change</Button>
          </div>
        </div>
      ) : null}
      {kinds.map((kind) => (
        <div className="rr-g-stack" key={kind.name}>
          <label className="rr-g-check" htmlFor={`keep-${kind.name}`}>
            <input
              checked={keeps(kind)}
              disabled={isPending}
              id={`keep-${kind.name}`}
              onChange={(event) => {
                setSaved(false);
                setDraft({ ...draft, [kind.name]: event.target.checked });
              }}
              type="checkbox"
            />
            <span>{kind.label}</span>
          </label>
          {kind.detail ? <p className="rr-g-second">{kind.detail}</p> : null}
        </div>
      ))}
      {outdatedCollector ? (
        <p className="rr-g-second" data-testid="kept-kinds-outdated">
          The collector on your computer is too old to follow this choice. It copies everything until you update it.
        </p>
      ) : null}
      {turnedOff.length ? (
        <p className="rr-g-second" data-testid="kept-kinds-off">
          From the next sync on, {joinHuman(turnedOff.map((kind) => kind.inSentence))} will not be copied. What is already here stays.
        </p>
      ) : null}
      {turnedOn.length ? (
        <p className="rr-g-second" data-testid="kept-kinds-on">
          From the next sync on, {joinHuman(turnedOn.map((kind) => kind.inSentence))} will be copied. If older ones are missing after it, use “Copy everything again” below.
        </p>
      ) : null}
      {none ? <p role="alert"><StateMark tone="attention">Keep at least one.</StateMark></p> : null}
      {failure ? <p role="alert"><StateMark tone="attention">{failure}</StateMark></p> : null}
      {saved ? <p className="rr-g-second" role="status">{outdatedCollector ? "Saved. It takes effect once the collector on your computer is updated." : "Saved. The next sync follows your choice."}</p> : null}
      {changed.length ? (
        <div className="rr-g-buttons">
          <Button
            disabled={isPending || none}
            onClick={() => run(() => saveKeptKindsAction({ base, connectionId, connectorId, kept: Object.fromEntries(kinds.map((kind) => [kind.name, keeps(kind)])) }))}
            tone="outlined"
            type="button"
          >
            {isPending ? "Saving…" : "Save"}
          </Button>
          <Button disabled={isPending} onClick={() => setDraft({})} tone="outlined" type="button">Cancel</Button>
        </div>
      ) : null}
    </RowGroup>
  );
}
