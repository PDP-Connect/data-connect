"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Button } from "../../components/button.tsx";
import { Row } from "../../components/row.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, useTransition } from "react";
import { connectorReinstallWords } from "../../lib/source-status-words.ts";
import { type RunNowResult, runConnectorNowAction } from "../actions.ts";
import { markSyncStartToast, readSyncStartToast, syncStartToastDismissDelayMs } from "../last-known-sync-start.ts";
import { ConnectorInstallPrompt } from "./connector-install-prompt.tsx";
import { ACTION_ERROR_COPY } from "./source-detail-copy.ts";

const RUNNING_POLL_MS = 3000;
const TOAST_TTL_MS = 15_000;

function syncToastToneClass(tone: "info" | "error" | "warning"): string {
  if (tone === "error") {
    return "text-destructive";
  }
  if (tone === "warning") {
    return "text-attention";
  }
  return "text-muted-foreground";
}

interface Props {
  connectionId: string | null;
  connectorId: string;
  displayName: string;
  force?: boolean;
  retryOlderItems?: boolean;
  idleLabel?: string;
  initialRunning: boolean;
  /**
   * True when the page already shows the not-installed notice with its
   * Install action. A refused run then only restates the reason instead of
   * rendering a second Install button.
   */
  installPromptShown?: boolean;
  runningLabel?: string;
  title?: string;
  variant?: "default" | "destructive" | "outline";
}

interface SyncToast {
  expiresAt?: number;
  message: string;
  rawDetails?: string;
  runId?: string;
  tone: "info" | "error" | "warning";
}

// operator-ui's "outline" weight maps to Ink Carbon's "ghost".

function syncRunHref(runId: string | undefined): string | null {
  const normalizedRunId = runId?.trim();
  return normalizedRunId ? `/syncs/${encodeURIComponent(normalizedRunId)}` : null;
}

export function SyncNowButton({
  connectionId,
  connectorId,
  displayName,
  force = false,
  retryOlderItems,
  idleLabel = "Sync now",
  initialRunning,
  installPromptShown = false,
  runningLabel = "Syncing…",
  title,
  variant = "default",
  row,
}: Props & {
  /** Draw the trigger as a Manage row (GRAMMAR.md 4): the label as the name, `second` as its line. */
  row?: { second?: string } | undefined;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [toast, setToast] = useState<SyncToast | null>(null);
  // Set when the reference refused the run because the connector needs
  // reinstalling. Unlike a toast it does not expire: the blocker stays until the
  // owner installs, and the page re-renders after that.
  const [repair, setRepair] = useState<{ connectorKey: string; installedFilesInvalid: boolean } | null>(null);
  const running = initialRunning;
  const busy = running || isPending;
  const syncToastScopeId = connectionId ?? connectorId;
  const toastRunHref = syncRunHref(toast?.runId);
  let buttonLabel = idleLabel;
  if (running) {
    buttonLabel = runningLabel;
  } else if (isPending) {
    buttonLabel = "Starting…";
  }

  // Poll while running so the detail page auto-updates when the run
  // terminates — matches the index row's behavior.
  useEffect(() => {
    if (!running) {
      return;
    }
    const id = setInterval(() => router.refresh(), RUNNING_POLL_MS);
    return () => clearInterval(id);
  }, [running, router]);

  useEffect(() => {
    if (!toast) {
      return;
    }
    const id = setTimeout(() => setToast(null), syncStartToastDismissDelayMs(toast));
    return () => clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    const restored = readSyncStartToast(syncToastScopeId);
    if (restored) {
      setToast(restored);
    }
  }, [syncToastScopeId]);

  const handleClick = useCallback(() => {
    setToast(null);
    setRepair(null);
    startTransition(async () => {
      const res: RunNowResult = await runConnectorNowAction(connectorId, connectionId, { force, retryOlderItems });
      if (res.ok === true) {
        const runId =
          "run_id" in res && typeof res.run_id === "string" && res.run_id.trim().length > 0
            ? res.run_id.trim()
            : undefined;
        const expiresAt = Date.now() + TOAST_TTL_MS;
        const nextToast = {
          expiresAt,
          message: "Sync started.",
          runId,
          tone: "info",
        } satisfies SyncToast;
        setToast(nextToast);
        markSyncStartToast(
          syncToastScopeId,
          { message: nextToast.message, runId: nextToast.runId, tone: nextToast.tone },
          TOAST_TTL_MS
        );
        router.refresh();
        return;
      }
      if (res.reason === "already_running") {
        const runId =
          "run_id" in res && typeof res.run_id === "string" && res.run_id.trim().length > 0
            ? res.run_id.trim()
            : undefined;
        const expiresAt = Date.now() + TOAST_TTL_MS;
        const nextToast = {
          expiresAt,
          message: "A sync is already in progress.",
          runId,
          tone: "info",
        } satisfies SyncToast;
        setToast(nextToast);
        markSyncStartToast(
          syncToastScopeId,
          { message: nextToast.message, runId: nextToast.runId, tone: nextToast.tone },
          TOAST_TTL_MS
        );
        router.refresh();
        return;
      }
      if (res.reason === "connector_not_installed" || res.reason === "connector_install_invalid") {
        const installedFilesInvalid = res.reason === "connector_install_invalid";
        if (installPromptShown) {
          setToast({ message: connectorReinstallWords(displayName, installedFilesInvalid), tone: "warning" });
          return;
        }
        setRepair({ connectorKey: res.connector_id, installedFilesInvalid });
        return;
      }
      // Stay on this connection and say whether the request reached the server.
      setToast({
        message: ACTION_ERROR_COPY,
        rawDetails: res.message,
        tone: "error",
      });
    });
  }, [connectionId, connectorId, displayName, force, retryOlderItems, installPromptShown, router, syncToastScopeId]);

  // The feedback flows below the button inside its own box. It used to be
  // absolutely positioned and right-anchored with `w-max`, so on a narrow
  // screen a long server message ran off the left edge and painted over the
  // content beneath it (it reserved no space).
  return (
    <div className={row ? "rr-g-stack" : "inline-flex min-w-0 max-w-full flex-col items-start gap-1"}>
      {row ? (
        <Row disabled={busy} label="sync-now" name={buttonLabel} onClick={handleClick} second={row.second} />
      ) : (
        <Button
          aria-label={`${buttonLabel} for ${displayName}`}
          disabled={busy}
          onClick={handleClick}
          title={title}
          tone={variant === "default" ? "filled" : variant === "destructive" ? "danger" : "outlined"}
        >
          {buttonLabel}
        </Button>
      )}
      {repair ? (
        <div className="w-[18rem] min-w-0 max-w-full">
          <ConnectorInstallPrompt
            connectorKey={repair.connectorKey}
            displayName={displayName}
            installedFilesInvalid={repair.installedFilesInvalid}
            onInstalled={() => setRepair(null)}
            routeId={syncToastScopeId}
            showSentence
            variant="inline"
          />
        </div>
      ) : null}
      {toast ? (
        <span
          aria-live="polite"
          className={`pdpp-caption block min-w-0 max-w-[18rem] break-words ${syncToastToneClass(toast.tone)}`}
          data-toast-tone={toast.tone}
          role={toast.rawDetails ? "alert" : "status"}
        >
          {toast.message}{" "}
          {toastRunHref ? (
            <Link className="underline underline-offset-2" href={toastRunHref}>
              View sync →
            </Link>
          ) : null}
          {toast.rawDetails ? (
            <details className="mt-1 text-muted-foreground">
              <summary className="cursor-pointer">What went wrong</summary>
              <code className="mt-1 block break-words font-mono text-xs">{toast.rawDetails}</code>
            </details>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}
