"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useSyncExternalStore } from "react";
import Link from "next/link";
import { CopyReportButton } from "@/components/copy-report-button.tsx";
import { ServerUnreachableActions, ServerUnreachableRestartButton } from "./server-unreachable-restart-button.tsx";
import {
  unreachableDesktopBody,
  unreachableReport,
  unreachableTitle,
  type UnreachableState,
} from "./server-unreachable-copy.ts";
import { markerFromCookie, markUnreachableLaunch, stateAfterLaunchChange } from "./server-unreachable-state.ts";
import { restartDataConnect } from "../settings/failure-recovery.ts";

function operatingSystem(): string {
  const platform = navigator.platform || "";
  const userAgent = navigator.userAgent || "";
  if (/mac|iphone|ipad/i.test(platform) || /mac os|iphone|ipad/i.test(userAgent)) return "macOS";
  if (/win/i.test(platform) || /windows/i.test(userAgent)) return "Windows";
  if (/linux|x11/i.test(platform) || /linux/i.test(userAgent)) return "Linux";
  return "unknown";
}

function subscribeToStorage(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  return () => window.removeEventListener("storage", onChange);
}

function isDesktopWebview(): boolean {
  return (window as Window & { __PDPP_DESKTOP_WEBVIEW__?: boolean }).__PDPP_DESKTOP_WEBVIEW__ === true;
}

function readUnreachableState(desktop: boolean, launchId: string): UnreachableState {
  if (!desktop || !launchId) return "first";
  try {
    return stateAfterLaunchChange(markerFromCookie(window.document.cookie), launchId);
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
  const canRestart = useSyncExternalStore(subscribeToStorage, () => restartViaNavigation && isDesktopWebview(), () => false);

  useEffect(() => {
    if (!desktop || !launchId) return;
    try {
      const previousLaunch = markerFromCookie(window.document.cookie);
      if (!previousLaunch) markUnreachableLaunch(launchId);
    } catch {
      // Restricted cookies do not block this screen.
    }
  }, [desktop, launchId]);

  const title = unreachableTitle(desktop, state);

  return (
    <div className="rounded-r-md border border-l-4 border-l-destructive/60 bg-destructive/5 px-4 py-3">
      <h2 className="pdpp-title text-destructive">{title}</h2>
      <p className="pdpp-body mt-1 text-muted-foreground">
        {desktop ? (
          unreachableDesktopBody(state, canRestart)
        ) : (
          <>
            This dashboard could not reach its PDPP authorization/resource server at{" "}
            <code className="pdpp-caption font-mono text-foreground">{url}</code>. The reference server runs
            alongside this console in your deployment. Once the server responds, try again.
          </>
        )}
      </p>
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
      {desktop ? (
        <ServerUnreachableActions>
          {canRestart ? <ServerUnreachableRestartButton onRestart={onRestart} /> : null}
          <CopyReportButton
            className="underline underline-offset-2"
            report={() => unreachableReport(appVersion, operatingSystem())}
          />
        </ServerUnreachableActions>
      ) : null}
    </div>
  );
}
