"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { buttonClass } from "./button.tsx";
import { CheckPage } from "./page-kinds.tsx";
import { RecordroomShellWithPalette } from "./recordroom-shell-with-palette.tsx";
import { SupportCopy } from "./support-copy.tsx";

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
  details,
  onRetry,
  secondaryAction,
  title,
}: {
  description?: ReactNode;
  /** What "Copy details for support" copies. */
  details?: string | null;
  onRetry: () => void;
  secondaryAction?: ReactNode;
  title: string;
}) {
  return (
    <CheckPage title={title} verdict={description}>
      <div className="rr-g-buttons">
        <button className={buttonClass({ tone: "filled" })} onClick={onRetry} type="button">
          Try again
        </button>
        {secondaryAction}
        <a className={buttonClass({ tone: "outlined" })} href="/">
          Back to Home
        </a>
      </div>
      {details ? <SupportCopy details={details} /> : null}
    </CheckPage>
  );
}
