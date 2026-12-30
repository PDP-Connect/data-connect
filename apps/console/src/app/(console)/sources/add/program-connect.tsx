"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Caption } from "@pdpp/brand-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { programCopy } from "./connect-copy.ts";
import { StartFailed } from "./connect-parts.tsx";
import { createProgramCommandAction, type ProgramCommandResult, readProgramProgressAction } from "./program-actions.ts";
import { BoundedLoading } from "../../components/bounded-loading.tsx";
import { Button } from "../../components/button.tsx";
import { copyText, type CopyOutcome } from "../../settings/copy-text.ts";

const CHECK_IN_INTERVAL_MS = 3000;

function copySetupCommand(command: string): CopyOutcome | Promise<CopyOutcome> {
  if (window.isSecureContext) {
    return copyText(command);
  }
  // The Clipboard API is unavailable over plain HTTP on a private network.
  function onCopy(event: ClipboardEvent) {
    if (!event.clipboardData) {
      return;
    }
    event.clipboardData.setData("text/plain", command);
    event.preventDefault();
  }
  document.addEventListener("copy", onCopy);
  try {
    return document.execCommand("copy") ? "copied" : "failed";
  } catch {
    return "failed";
  } finally {
    document.removeEventListener("copy", onCopy);
  }
}

export type ProgramView =
  | ProgramCommandResult
  | { readonly kind: "preparing" }
  | { readonly kind: "expired"; readonly bindingName: string }
  | { readonly command: string; readonly bindingName: string; readonly kind: "checked-in" }
  | { readonly connectionId: string; readonly kind: "synced" };

/** What the person sees for a program they run themselves. Pure, so every state renders in a test. */
export function ProgramConnectBody({ name, onRetry, onSetupHere, view }: { name: string; onRetry: () => void; onSetupHere: () => void; view: ProgramView }) {
  let instructions: string | null = null;
  if (view.kind === "checked-in") instructions = programCopy.startStep;
  if (view.kind === "waiting") instructions = view.reach === "this-computer" ? programCopy.localTerminal : programCopy.terminal;
  return (
    <div className="grid max-w-2xl gap-4" data-testid="program-connect">
      {view.kind === "preparing" ? <BoundedLoading><p role="status">{programCopy.preparing}</p></BoundedLoading> : null}
      {view.kind === "local-only" || view.kind === "remote-required" ? (
        <p>{programCopy.remoteRequired} <Link className="underline underline-offset-2" href="/settings/remote-access">{programCopy.remoteAccess}</Link>.</p>
      ) : null}
      {view.kind === "expired" ? (
        <>
          <p role="status">This setup command has expired.</p>
          <div><Button tone="outlined" onClick={onRetry} type="button">Get a new command</Button></div>
        </>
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
        <>
          {view.reach === "private-network" ? <p>{programCopy.sameNetwork} {programCopy.otherNetworks} <Link className="underline underline-offset-2" href="/settings/remote-access">{programCopy.remoteAccess}</Link>.</p> : null}
          <div className="grid gap-2">
            <Caption as="code" className="min-w-0 break-words rounded-md border border-border/70 bg-muted/30 px-3 py-2 font-mono text-foreground" data-testid="program-command">
              {view.displayCommand}
            </Caption>
            <p className="rr-g-second">{programCopy.enrollmentLifetime(view.expiresInMinutes)}</p>
            <ProgramCopyButton command={view.command} copy={copySetupCommand} failure={programCopy.copySetupFailed} label={programCopy.copySetup} />
          </div>
        </>
      ) : null}
      {view.kind === "checked-in" ? (
        <ProgramCopyButton command={view.command} copy={copyText} failure={programCopy.copyFailed} label={programCopy.copySync} />
      ) : null}
      {view.kind === "waiting" || view.kind === "checked-in" || view.kind === "synced" ? (
        <Caption as="p" className="text-muted-foreground" role="status">
          {view.kind === "waiting" ? programCopy.waiting : null}
          {view.kind === "checked-in" ? `${programCopy.checkedIn(name)} ${programCopy.waitingForSync}` : null}
          {view.kind === "synced" ? (
            <>
              {programCopy.synced(name)}{" "}
              <Link className="underline underline-offset-2" href={`/data-sources/${encodeURIComponent(view.connectionId)}`}>{programCopy.seeData}</Link>
            </>
          ) : null}
        </Caption>
      ) : null}
    </div>
  );
}

function ProgramCopyButton({ command, copy, failure, label }: {
  command: string;
  copy: (command: string) => CopyOutcome | Promise<CopyOutcome>;
  failure: string;
  label: string;
}) {
  const [copied, setCopied] = useState<{ command: string; outcome: CopyOutcome } | null>(null);
  const outcome = copied?.command === command ? copied.outcome : null;
  async function copyCommand() {
    setCopied({ command, outcome: await copy(command) });
  }
  return (
    <div>
      <Button aria-label={label} tone="outlined" onClick={copyCommand} type="button">
        {outcome === "copied" ? programCopy.copied : label}
      </Button>
      {outcome && outcome !== "copied" ? <p role="status">{failure}</p> : null}
    </div>
  );
}

export function ProgramConnect({ connectorKey, name }: { connectorKey: string; name: string }) {
  const [view, setView] = useState<ProgramView>({ kind: "preparing" });
  const [request, setRequest] = useState({ allowLocal: false });
  const preparation = useRef<{ connectorKey: string; request: typeof request; result: Promise<ProgramCommandResult> } | null>(null);
  const bindingName = "bindingName" in view ? view.bindingName : null;
  const expiresAt = view.kind === "waiting" ? view.expiresAt : null;

  // A new connector or request starts over from preparing, in the render that sees it.
  const [preparedFor, setPreparedFor] = useState({ connectorKey, request });
  if (preparedFor.connectorKey !== connectorKey || preparedFor.request !== request) {
    setPreparedFor({ connectorKey, request });
    setView({ kind: "preparing" });
  }

  useEffect(() => {
    let cancelled = false;
    if (preparation.current?.connectorKey !== connectorKey || preparation.current.request !== request) {
      preparation.current = { connectorKey, request, result: createProgramCommandAction(connectorKey, request.allowLocal) };
    }
    void preparation.current.result.then((result) => { if (!cancelled) setView(result); })
      .catch(() => { if (!cancelled) setView({ kind: "failed", message: "DataConnect could not prepare setup." }); });
    return () => { cancelled = true; };
  }, [connectorKey, request]);

  // Keep checking for a device that paired just before expiry until the owner asks for another command.
  useEffect(() => {
    if (!expiresAt || !bindingName) return;
    const timer = window.setTimeout(() => {
      setView((current) => current.kind === "waiting" && current.bindingName === bindingName
        ? { kind: "expired", bindingName } : current);
    }, Math.max(0, Date.parse(expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [bindingName, expiresAt]);

  useEffect(() => {
    if (bindingName === null) return;
    let inFlight = false;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void readProgramProgressAction(connectorKey, bindingName)
        .then((progress) => {
          if (cancelled || progress.kind === "not-enrolled") return;
          setView(progress.kind === "checked-in" ? { ...progress, bindingName } : progress);
        })
        .catch(() => undefined)
        .finally(() => { inFlight = false; });
    }, CHECK_IN_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectorKey, bindingName]);

  const retry = useCallback(() => setRequest(({ allowLocal }) => ({ allowLocal })), []);
  const setupHere = useCallback(() => setRequest({ allowLocal: true }), []);
  return <ProgramConnectBody name={name} onRetry={retry} onSetupHere={setupHere} view={view} />;
}
