"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useSyncExternalStore } from "react";
import Link from "next/link";
import { CopyReportButton } from "@/components/copy-report-button.tsx";
import { Button } from "./button.tsx";
import { unreachableDesktopBody, unreachableReport, unreachableTitle, type UnreachableState } from "./server-unreachable-copy.ts";
import { stateAfterLaunchChange, UNREACHABLE_MARKER_KEY } from "./server-unreachable-state.ts";
import { restartDataConnect } from "../settings/failure-recovery.ts";

function subscribeToStorage(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  return () => window.removeEventListener("storage", onChange);
}

function readUnreachableState(desktop: boolean, launchId: string): UnreachableState {
  if (!desktop || !launchId) return "first";
  try {
    return stateAfterLaunchChange(window.localStorage.getItem(UNREACHABLE_MARKER_KEY), launchId);
  } catch {
    return "first";
  }
}

export function ServerUnreachableView({
  desktop,
  launchId,
  restartViaNavigation,
  onRestart = () => restartDataConnect(launchId),
  url,
  appVersion = "unknown",
}: {
  desktop: boolean;
  launchId: string;
  restartViaNavigation: boolean;
  onRestart?: () => void;
  url: string;
  appVersion?: string;
}) {
  const state = useSyncExternalStore(
    subscribeToStorage,
    () => readUnreachableState(desktop, launchId),
    () => "first" as const
  );

  useEffect(() => {
    if (!desktop || !launchId) return;
    try {
      const previousLaunch = window.localStorage.getItem(UNREACHABLE_MARKER_KEY);
      if (!previousLaunch) window.localStorage.setItem(UNREACHABLE_MARKER_KEY, launchId);
    } catch { /* Restricted storage does not block this screen. */ }
  }, [desktop, launchId]);

  const title = unreachableTitle(desktop, state);

  return (
    <div className="rounded-r-md border border-l-4 border-l-destructive/60 bg-destructive/5 px-4 py-3">
      <h2 className="pdpp-title text-destructive">{title}</h2>
      <p className="pdpp-body mt-1 text-muted-foreground">
        {desktop ? (
          unreachableDesktopBody(state)
        ) : (
          <>
            This dashboard could not reach its PDPP authorization/resource server at{" "}
            <code className="pdpp-caption font-mono text-foreground">{url}</code>. The reference server runs
            alongside this console in your deployment; the dashboard recovers as soon as it responds again.
          </>
        )}
      </p>
      {desktop && state === "first" && restartViaNavigation ? (
        <Button className="mt-3" onClick={onRestart} tone="filled" type="button">
          Restart DataConnect
        </Button>
      ) : null}
      {!desktop ? (
        <ul className="pdpp-caption mt-3 grid gap-1 text-muted-foreground">
          <li>Confirm the PDPP service is running in your deployment (Docker, Railway, Fly, or your VPS).</li>
          <li>Check the deployment logs for a startup error, then restart the PDPP service.</li>
          <li>
            Open{" "}
            <Link className="underline underline-offset-2 hover:text-foreground" href="/deployment">
              Deployment readiness
            </Link>{" "}
            once the server is reachable to confirm configuration.
          </li>
        </ul>
      ) : null}
      {desktop && state === "after-restart" ? (
        <div>
          <CopyReportButton
            className="underline underline-offset-2"
            report={() => unreachableReport(appVersion, navigator.platform || navigator.userAgent || "unknown")}
          />
        </div>
      ) : null}
    </div>
  );
}
