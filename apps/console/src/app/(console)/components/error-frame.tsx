"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { isAuthFailure } from "../lib/auth-failure.ts";
import { Button, buttonClass } from "./button.tsx";
import { offersServerChecks } from "./error-frame-links.ts";
import { CheckPage } from "./page-kinds.tsx";
import { RecordroomShellWithPalette } from "./recordroom-shell-with-palette.tsx";
import { SIGNED_OUT_VERDICT, SignInAgainLink } from "./signed-out.tsx";
import { SupportCopy } from "./support-copy.tsx";
import { useDesktopWebview } from "./use-desktop-webview.ts";

/**
 * The one frame every load failure is drawn in: the page header and navigation stay, and the
 * person always has a way back. Route error files draw their failure through this (directly,
 * or through `createReadErrorBoundary`); none draws a bare page.
 */
export function ErrorFrame({ children }: { children: ReactNode }) {
  return <RecordroomShellWithPalette gateOwnerAccount={false}>{children}</RecordroomShellWithPalette>;
}

export function ErrorPage({
  description,
  error,
  onRetry,
  pageName,
}: {
  description?: ReactNode;
  /** Only its digest reaches "Copy details for support" (see support-details.ts). */
  error: Error & { digest?: string };
  onRetry: () => void;
  pageName: string;
}) {
  // Server checks is for people who run their own server; the desktop app has no such page to send them to,
  // and a Server checks page that just failed never links to itself.
  const desktop = useDesktopWebview();
  const pathname = usePathname();
  // A sign-in failure is recognised by its code: the way forward is signing in, and Try again would loop.
  const signedOut = isAuthFailure(error);
  return (
    <CheckPage title={`${pageName} couldn’t load.`} verdict={signedOut ? SIGNED_OUT_VERDICT : description}>
      <div className="rr-g-buttons">
        {signedOut ? (
          <SignInAgainLink className={buttonClass({ tone: "filled" })} />
        ) : (
          <Button onClick={onRetry} tone="filled">
            Try again
          </Button>
        )}
        <a className={buttonClass({ tone: "outlined" })} href="/">
          Back to Home
        </a>
        {offersServerChecks(desktop, pathname) ? (
          <a className={buttonClass({ tone: "outlined" })} href="/server-checks">
            Server checks
          </a>
        ) : null}
        {/* Drawn as a button, in line with the buttons above it. */}
        <SupportCopy digest={error.digest} kind="load_failed" />
      </div>
    </CheckPage>
  );
}
