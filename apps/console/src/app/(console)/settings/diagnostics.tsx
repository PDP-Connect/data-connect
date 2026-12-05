"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Plain-words errors with the raw code one click away, and the collapsed
// Details block that holds host internals. Everything inside `Diagnostics`
// may show codes and flags; nothing outside it may.
import { TechnicalDetailsLink } from "../components/technical-details-link.tsx";
import { createContext, isValidElement, useContext, useEffect, useState, type ReactNode } from "react";
import { type CopyOutcome, copyFailureLine, copyText } from "./copy-text.ts";
import { formatLocalTime } from "./plain-text.ts";
import { type ButtonKind, recoveryFor } from "./failure-recovery.ts";
import type { requestReachability } from "./reachability-client.ts";
import {
  type ActionKind,
  GENERIC_ERROR,
  genericErrorFor,
  type PublicError,
  publicError,
  ReachabilityFailure,
} from "./reachability-errors.ts";
import { Button } from "../components/button.tsx";

export { ReachabilityFailure };

export const DiagnosticsContext = createContext<{ appVersion?: string; technical?: boolean }>({});

// What an error's button may do on this card. A button with no handler is not shown.
export type Recover = {
  request: typeof requestReachability;
  onTryAgain: () => void;
  onTryAnotherWay: () => void;
  // Reads the host again and prepares again, with no page reload.
  onRefresh: () => void;
  // Set only where the desktop host can restart itself.
  onRestart?: () => void;
};
export const RecoveryContext = createContext<Recover | null>(null);

export type DisplayError = PublicError & {
  at: number;
  service?: string;
  // "load" errors clear when the next load succeeds; "action" errors stay until the next action.
  source: "load" | "action";
};

// An error a person caused or can fix, worded for them. The code stays in Details.

export function toDisplayError(
  failure: unknown,
  source: DisplayError["source"],
  service?: string,
  action: ActionKind = "turn-on"
): DisplayError {
  const base =
    failure instanceof ReachabilityFailure
      ? failure.detail
      : {
          ...publicError("client_error"),
          message: GENERIC_ERROR,
          ...(failure instanceof Error && failure.message ? { serverMessage: failure.message } : {}),
        };
  // The fallback sentence was fixed before we knew the action. Say the right one.
  const message = base.message === GENERIC_ERROR ? genericErrorFor(action) : base.message;
  return { ...base, message, at: Date.now(), source, ...(service ? { service } : {}) };
}

export function diagnosticsText(error: DisplayError, appVersion?: string): string {
  return [
    `Code: ${error.code}`,
    `Time: ${formatLocalTime(error.at)}`,
    `Service: ${error.service ?? "not chosen"}`,
    `App version: ${appVersion ?? "unknown"}`,
    ...(error.serverMessage ? [`Server message: ${error.serverMessage}`] : []),
  ].join("\n");
}

function supportText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(supportText).join("\n");
  if (isValidElement<{ children?: ReactNode }>(node)) return node.props.children === undefined ? JSON.stringify(node.props) : supportText(node.props.children);
  return "";
}

export function Diagnostics({ children, label = "Details", note, technicalOnly = false }: { children: ReactNode; label?: string; note?: string; technicalOnly?: boolean }) {
  const { technical } = useContext(DiagnosticsContext);
  return !technical && technicalOnly ? null : technical ? <div className="grid gap-2" data-diagnostics=""><h4>{label}</h4>{note ? <p>{note}</p> : null}{children}</div> : <div data-diagnostics=""><CopyButton label="Copy details for support" text={supportText(children)} /></div>;
}

function CopyButton({ label, text }: { label: string; text: string }) {
  const [outcome, setOutcome] = useState<CopyOutcome | null>(null);
  const failure = outcome ? copyFailureLine(outcome) : null;
  return (
    <>
      <Button tone="outlined" onClick={() => void copyText(text).then(setOutcome)} type="button">
        {outcome === "copied" ? "Copied" : label}
      </Button>
      {failure ? (
        <span className="text-sm" role="status">
          {failure}
        </span>
      ) : null}
    </>
  );
}

type PathReport = { paths: { path: string; fixable: boolean }[]; command: string | null };

// A folder the service refuses because others can write to it. The host repairs
// the ones inside DataConnect's own directory; for any other it shows the command.
function StatePathsFix({ recover }: { recover: Recover }) {
  const { technical } = useContext(DiagnosticsContext);
  const [report, setReport] = useState<PathReport | "unavailable" | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const { request } = recover;
  useEffect(() => {
    let active = true;
    void request("/state-paths").then((result) => {
      if (active) setReport(result.ok ? result.data as PathReport : "unavailable");
    });
    return () => {
      active = false;
    };
  }, [request]);
  const paths = report && report !== "unavailable" ? report.paths : [];
  const command = report && report !== "unavailable" ? report.command : null;
  const fixable = paths.some((item) => item.fixable);
  const hasUnfixable = paths.some((item) => !item.fixable);
  async function fix() {
    setBusy(true);
    setFailed(null);
    try {
      const result = await request("/state-paths/fix", {});
      if (!result.ok) {
        setFailed("Couldn't change the permissions. Try again, or copy the details for support.");
        return;
      }
      const after = result.data as PathReport;
      if (after.paths.length === 0) recover.onRefresh();
      else setReport(after);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-2">
      {fixable ? (
        <Button tone="filled" disabled={busy} onClick={() => void fix()} type="button">
          Fix permissions
        </Button>
      ) : null}
      {report === "unavailable" || (hasUnfixable && command) ? (
        technical && command ? <>
          <p className="pdpp-caption">Run this command, then try again:</p>
          <code className="rounded-lg border bg-muted/40 px-3 py-2 font-mono text-sm break-all">{command}</code>
          <div className="flex flex-wrap gap-3">
            <CopyButton label="Copy command" text={command} />
            {fixable ? null : (
              <Button tone="outlined" onClick={recover.onRefresh} type="button">
                Try again
              </Button>
            )}
          </div>
        </> : <div className="grid gap-2">
          <p className="pdpp-caption">
            {report === "unavailable" ? "Check the DataConnect data folder and the folders above it. " : null}
            Remove write access for other accounts from the affected folder, then try again.
          </p>
          {command ? <TechnicalDetailsLink href="/settings/technical" /> : null}
          {!fixable ? <Button tone="outlined" onClick={recover.onRefresh} type="button">Try again</Button> : null}
        </div>
      ) : null}
      {failed ? <p className="pdpp-caption">{failed}</p> : null}
    </div>
  );
}

/**
 * Where remote access keeps its files: a folder apart from the data folder, so removing or resetting
 * DataConnect's data has to remove it too. Shown only when the host answers with it.
 */
export function RemoteAccessFiles({ request }: { request: typeof requestReachability }) {
  const [files, setFiles] = useState<{ home: string; other: string | null } | null>(null);
  useEffect(() => {
    let active = true;
    void request("/state-paths").then((result) => {
      const data = result.ok ? (result.data as { home?: unknown; conflict?: { other?: unknown } | null }) : null;
      if (active && typeof data?.home === "string" && data.home) {
        setFiles({ home: data.home, other: typeof data.conflict?.other === "string" ? data.conflict.other : null });
      }
    });
    return () => {
      active = false;
    };
  }, [request]);
  if (!files) return null;
  return (
    <>
      <p className="break-words">
        Remote access files: <code>{files.home}</code>. Removing or resetting DataConnect&apos;s data removes this folder too.
      </p>
      {files.other ? (
        <p className="break-words">
          A second set of remote access files is at <code>{files.other}</code>. DataConnect kept using the first, which holds this
          installation&apos;s identity, and did not move it. Remove or rename the second folder, then restart DataConnect.
        </p>
      ) : null}
    </>
  );
}

const handlerFor = (kind: ButtonKind, recover: Recover): (() => void) | null =>
  kind === "try-again" ? recover.onTryAgain : kind === "try-another-way" ? recover.onTryAnotherWay : kind === "review" ? recover.onRefresh : kind === "restart" ? recover.onRestart ?? null : null;

export function ErrorNotice({ error, action = "turn-on" }: { error: DisplayError; action?: ActionKind }) {
  const { appVersion, technical } = useContext(DiagnosticsContext);
  const recover = useContext(RecoveryContext);
  const text = diagnosticsText(error, appVersion);
  const recovery = recoveryFor(error.code, action);
  const actions = recovery.buttons.filter((button) => button.kind !== "copy-diagnostics");
  const nextAction = actions.find((button) => recover && handlerFor(button.kind, recover));
  const hasStatePathRecovery = !!recover && recovery.buttons.some((button) => button.kind === "fix-permissions");
  // The last sentence is the next step; everything before it is what failed
  // (for example "Remote access couldn't turn off. It may still be on.").
  const sentenceEnd = error.message.lastIndexOf(". ");
  const failure = sentenceEnd < 0 ? error.message : error.message.slice(0, sentenceEnd + 1);
  const nextStep = sentenceEnd < 0 ? null : error.message.slice(sentenceEnd + 2);
  return (
    <div className="rr-g-stack" data-status={recovery.status} role="alert">
      <p className="rr-g-verdict">{failure}</p>
      {!nextAction && !hasStatePathRecovery && nextStep ? <p className="rr-g-second">{nextStep}</p> : null}
      {recover && recovery.buttons.some((button) => button.kind === "fix-permissions") ? <StatePathsFix recover={recover} /> : null}
      {/* Buttons are the width of their labels (GRAMMAR.md 5). */}
      <div className="rr-g-buttons">
        {nextAction && recover ? (
          <Button tone="filled" onClick={handlerFor(nextAction.kind, recover)!} type="button">
            {nextAction.label}
          </Button>
        ) : null}
        {/* A technical page already opens with its own Copy details for support. */}
        {technical ? null : <CopyButton label="Copy details for support" text={text} />}
      </div>
    </div>
  );
}
