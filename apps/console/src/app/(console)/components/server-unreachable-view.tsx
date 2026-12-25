"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useSyncExternalStore } from "react";
import Link from "next/link";
import { Callout } from "@pdpp/operator-ui/components/primitives";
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
import { isDesktopWebview } from "../settings/desktop-restart.ts";
import { buttonClass } from "./button.tsx";
import { TryAgain } from "./try-again.tsx";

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
    <Callout tone="danger">
      <h2 className="pdpp-title text-destructive">{title}</h2>
      <p className="pdpp-body mt-1 text-muted-foreground">
        {desktop ? unreachableDesktopBody(state, canRestart) : "Check that your server is running, then try again."}
      </p>
      {!desktop ? (
        <>
          <div className="rr-g-buttons mt-3">
            <TryAgain />
            <Link className={buttonClass({ tone: "outlined" })} href="/settings/troubleshooting">
              Troubleshooting
            </Link>
          </div>
          <details className="pdpp-caption mt-3 text-muted-foreground">
            <summary className="cursor-pointer">Technical details</summary>
            <p>
              Server address <code className="break-all font-mono text-foreground">{url}</code>
            </p>
          </details>
        </>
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
    </Callout>
  );
}
