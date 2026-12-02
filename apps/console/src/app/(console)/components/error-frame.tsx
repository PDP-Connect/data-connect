"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { DATACONNECT_PRODUCT_IDENTITY } from "@pdpp/brand-react/product-identity";
import type { ReactNode } from "react";
import { isAuthFailure } from "../lib/auth-failure.ts";
import { normalizeDashboardReturnTo } from "../lib/return-to.ts";
import { buttonClass } from "./button.tsx";
import { CheckPage } from "./page-kinds.tsx";
import { RecordroomShellWithPalette } from "./recordroom-shell-with-palette.tsx";
import { SupportCopy } from "./support-copy.tsx";
import { buildSupportDetails } from "./support-details.ts";
import { useDesktopWebview } from "./use-desktop-webview.ts";

/**
 * The one frame every load failure is drawn in: the page header and navigation stay, and the
 * person always has a way back. Route error files draw their failure through this (directly,
 * or through `createReadErrorBoundary`); none draws a bare page.
 */
export function ErrorFrame({ children }: { children: ReactNode }) {
  return <RecordroomShellWithPalette>{children}</RecordroomShellWithPalette>;
}

export function ErrorPage({
  description,
  error,
  onRetry,
  pageName,
}: {
  description?: ReactNode;
  /** Only safe facts from it reach "Copy details for support" (see support-details.ts). */
  error: Error & { digest?: string };
  onRetry: () => void;
  pageName: string;
}) {
  // Server checks is for people who run their own server; the desktop app has no such page to send them to.
  const desktop = useDesktopWebview();
  // A sign-in failure is recognised by its code: the way forward is signing in, and Try again would loop.
  const signedOut = isAuthFailure(error);
  return (
    <CheckPage title={`${pageName} couldn't load.`} verdict={signedOut ? "You were signed out." : description}>
      <div className="rr-g-buttons">
        {signedOut ? (
          <a className={buttonClass({ tone: "filled" })} href={signInHref()}>
            Sign in again
          </a>
        ) : (
          <button className={buttonClass({ tone: "filled" })} onClick={onRetry} type="button">
            Try again
          </button>
        )}
        <a className={buttonClass({ tone: "outlined" })} href="/">
          Back to Home
        </a>
        {desktop ? null : (
          <a className={buttonClass({ tone: "outlined" })} href="/deployment">
            Server checks
          </a>
        )}
      </div>
      <SupportCopy
        details={buildSupportDetails({ error, page: pageName, version: DATACONNECT_PRODUCT_IDENTITY.version })}
        tone="quiet"
      />
    </CheckPage>
  );
}

function signInHref(): string {
  const here = typeof window === "undefined" ? "/" : window.location.pathname;
  return `/owner/login?return_to=${encodeURIComponent(normalizeDashboardReturnTo(here))}`;
}
