"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ReactNode, useEffect, useState } from "react";
import { ErrorFrame, ErrorPage } from "./error-frame.tsx";
import { createRetryCounter, nextRetryDelayMs } from "./read-resilient-retry.ts";

const MAX_QUIET_ATTEMPTS = 5;
const RETRY_WINDOW_IDLE_MS = 60_000;

export type ReadErrorProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

type ReadErrorOptions = {
  loading: ReactNode;
  description?: string;
  heading?: string;
  secondaryAction?: ReactNode;
  showDetails?: boolean;
};

/**
 * Quiet retries absorb an interrupted page response. A persistent failure
 * needs a visible message and a way to try again.
 * Call once at module scope so the counter survives a failed reset and
 * each route has its own retry budget.
 */
export function createReadErrorBoundary(pageName: string, options: ReadErrorOptions) {
  const retryCounter = createRetryCounter();
  const retryWindowExpired = (now: number) =>
    retryCounter.lastFailureAt !== null && now - retryCounter.lastFailureAt > RETRY_WINDOW_IDLE_MS;

  return function ReadErrorBoundary({ error, reset }: ReadErrorProps) {
    const [gaveUp, setGaveUp] = useState(
      () => retryCounter.attempts >= MAX_QUIET_ATTEMPTS && !retryWindowExpired(Date.now())
    );

    useEffect(() => {
      const now = Date.now();
      if (retryWindowExpired(now)) {
        retryCounter.attempts = 0;
        setGaveUp(false);
      }
      retryCounter.lastFailureAt = now;
      // Logged for operator diagnostics only — never surfaced to the owner.
      console.error(error);
    }, [error]);

    useEffect(() => {
      if (gaveUp) {
        return;
      }
      const delay = nextRetryDelayMs(retryCounter.attempts);
      const id = setTimeout(() => {
        retryCounter.attempts += 1;
        if (retryCounter.attempts >= MAX_QUIET_ATTEMPTS) {
          setGaveUp(true);
          return;
        }
        reset();
      }, delay);
      return () => clearTimeout(id);
    }, [gaveUp, reset]);

    if (!gaveUp) {
      return <ErrorFrame>{options.loading}</ErrorFrame>;
    }

    // The raw message and digest go to support on request; they are not shown.
    const details = options.showDetails
      ? [error.message, error.digest ? `Digest: ${error.digest}` : null].filter(Boolean).join("\n")
      : null;

    return (
      <ErrorFrame>
        <ErrorPage
          description={options.description}
          details={details}
          onRetry={() => {
            retryCounter.attempts = 0;
            setGaveUp(false);
            reset();
          }}
          secondaryAction={options.secondaryAction}
          title={options.heading ?? `${pageName} couldn't be loaded.`}
        />
      </ErrorFrame>
    );
  };
}
