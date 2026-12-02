"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { CopyButton } from "@pdpp/operator-ui/components/copy-button";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { programCopy } from "./connect-copy.ts";
import { StartFailed } from "./connect-parts.tsx";
import { createProgramCommandAction, type ProgramCommandResult, readProgramProgressAction } from "./program-actions.ts";
import { Button } from "../../components/button.tsx";
import { copyText, type CopyOutcome } from "../../settings/copy-text.ts";

const CHECK_IN_INTERVAL_MS = 3000;

export type ProgramView =
  | ProgramCommandResult
  | { readonly kind: "preparing" }
  | { readonly command: string; readonly issuedAt: string; readonly kind: "checked-in" }
  | { readonly connectionId: string; readonly kind: "synced" };

/** What the person sees for a program they run themselves. Pure, so every state renders in a test. */
export function ProgramConnectBody({ name, onRetry, onSetupHere, view }: { name: string; onRetry: () => void; onSetupHere: () => void; view: ProgramView }) {
  const [copyOutcome, setCopyOutcome] = useState<CopyOutcome | null>(null);
  let instructions: string | null = null;
  if (view.kind === "checked-in") instructions = programCopy.startStep;
  if (view.kind === "waiting") instructions = view.local ? programCopy.localTerminal : programCopy.terminal;
  return (
    <div className="grid max-w-2xl gap-4" data-testid="program-connect">
      {view.kind === "preparing" ? <p role="status">{programCopy.preparing}</p> : null}
      {view.kind === "local-only" || view.kind === "remote-required" ? (
        <p>{programCopy.remoteRequired} <Link className="underline underline-offset-2" href="/settings/remote-access">{programCopy.remoteAccess}</Link>.</p>
      ) : null}
      {view.kind === "failed" ? <StartFailed message={view.message} sentence="The command could not be made. Try again." /> : null}
      {view.kind === "local-only" || view.kind === "failed" ? (
        <div>
          <Button tone="filled" onClick={view.kind === "local-only" ? onSetupHere : onRetry} type="button">
            {view.kind === "local-only" ? programCopy.localSetup : "Try again"}
          </Button>
        </div>
      ) : null}
      {instructions ? (
        <p className="text-foreground" data-testid="program-terminal">
          {instructions}
          {view.kind === "waiting" && view.command.trimStart().startsWith("npx") ? ` ${programCopy.needsNode}` : ""}
        </p>
      ) : null}
      {view.kind === "waiting" ? (
        <div className="flex min-w-0 items-center gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-2">
          <code className="pdpp-caption min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-foreground" data-testid="program-command">
            {view.command}
          </code>
          <CopyButton ariaLabel="Copy the command" value={view.command} />
        </div>
      ) : null}
      {view.kind === "checked-in" ? (
        <div>
          <Button tone="outlined" onClick={() => void copyText(view.command).then(setCopyOutcome)} type="button">
            {copyOutcome === "copied" ? programCopy.copied : programCopy.copySync}
          </Button>
          {copyOutcome && copyOutcome !== "copied" ? <p role="status">{programCopy.copyFailed}</p> : null}
        </div>
      ) : null}
      {view.kind === "waiting" || view.kind === "checked-in" || view.kind === "synced" ? (
        <p className="pdpp-caption text-muted-foreground" role="status">
          {view.kind === "waiting" ? programCopy.waiting : null}
          {view.kind === "checked-in" ? `${programCopy.checkedIn(name)} ${programCopy.waitingForSync}` : null}
          {view.kind === "synced" ? (
            <>
              {programCopy.synced(name)}{" "}
              <Link className="underline underline-offset-2" href={`/sources/${encodeURIComponent(view.connectionId)}`}>{programCopy.seeData}</Link>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

export function ProgramConnect({ connectorKey, name }: { connectorKey: string; name: string }) {
  const [view, setView] = useState<ProgramView>({ kind: "preparing" });
  const [request, setRequest] = useState({ allowLocal: false });
  const preparation = useRef<{ connectorKey: string; request: typeof request; result: Promise<ProgramCommandResult> } | null>(null);
  const issuedAt = view.kind === "waiting" || view.kind === "checked-in" ? view.issuedAt : null;

  useEffect(() => {
    let cancelled = false;
    setView({ kind: "preparing" });
    if (preparation.current?.connectorKey !== connectorKey || preparation.current.request !== request) {
      preparation.current = { connectorKey, request, result: createProgramCommandAction(connectorKey, request.allowLocal) };
    }
    void preparation.current.result.then((result) => { if (!cancelled) setView(result); })
      .catch(() => { if (!cancelled) setView({ kind: "failed", message: "DataConnect could not prepare setup." }); });
    return () => { cancelled = true; };
  }, [connectorKey, request]);

  useEffect(() => {
    if (issuedAt === null) return;
    let inFlight = false;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void readProgramProgressAction(connectorKey, issuedAt)
        .then((progress) => {
          if (cancelled || progress.kind === "not-enrolled") return;
          setView(progress.kind === "checked-in" ? { ...progress, issuedAt } : progress);
        })
        .catch(() => undefined)
        .finally(() => { inFlight = false; });
    }, CHECK_IN_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectorKey, issuedAt]);

  const retry = useCallback(() => setRequest(({ allowLocal }) => ({ allowLocal })), []);
  const setupHere = useCallback(() => setRequest({ allowLocal: true }), []);
  return <ProgramConnectBody name={name} onRetry={retry} onSetupHere={setupHere} view={view} />;
}
