"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { DATACONNECT_PRODUCT_IDENTITY } from "@pdpp/brand-react/product-identity";
import { type ReactNode, useEffect, useState } from "react";
import { isDesktopWebview } from "../settings/desktop-restart.ts";
import { buttonClass } from "./button.tsx";
import { CheckPage } from "./page-kinds.tsx";
import { RecordroomShellWithPalette } from "./recordroom-shell-with-palette.tsx";
import { SupportCopy } from "./support-copy.tsx";
import { buildSupportDetails } from "./support-details.ts";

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
  const [desktop, setDesktop] = useState(true);
  useEffect(() => setDesktop(isDesktopWebview()), []);
  return (
    <CheckPage title={`${pageName} couldn't load.`} verdict={description}>
      <div className="rr-g-buttons">
        <button className={buttonClass({ tone: "filled" })} onClick={onRetry} type="button">
          Try again
        </button>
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
