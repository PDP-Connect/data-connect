"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { Button } from "./button.tsx";

/** How long a page may show its loading shape before it says so. The one delay for every page. */
export const STILL_LOADING_DELAY_MS = 8_000;

/**
 * Drawn by the shared loading frame, so every loading screen has it: after a few seconds the
 * placeholder gets a plain sentence and a way to ask again. It is gone when the page arrives,
 * because the loading frame itself is.
 */
export function StillLoading({ delayMs = STILL_LOADING_DELAY_MS, message = "Still loading…" }: { delayMs?: number; message?: string | undefined }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setLate(true), delayMs);
    return () => clearTimeout(id);
  }, [delayMs]);
  if (!late) return null;
  return (
    <div className="rr-g-buttons" data-testid="still-loading">
      <p role="status">{message}</p>
      <Button onClick={() => window.location.reload()} tone="outlined" type="button">
        Try again
      </Button>
    </div>
  );
}
