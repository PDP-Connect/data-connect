"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ReactNode, useEffect, useState } from "react";
import { isAuthFailure } from "../lib/auth-failure.ts";
import { ErrorFrame, ErrorPage } from "./error-frame.tsx";
import { createRetryCounter, nextRetryDelayMs } from "./read-resilient-retry.ts";

const MAX_QUIET_ATTEMPTS = 5;
const RETRY_WINDOW_IDLE_MS = 60_000;

export type ReadErrorProps = {
  error: Error & { digest?: string };
  retry: () => void;
};

type ReadErrorOptions = {
  loading: ReactNode;
  description?: string;
};

/**
 * Quiet retries absorb an interrupted page response. A persistent failure
 * needs a visible message and a way to try again.
 * Call once at module scope so the counter survives a failed retry and
 * each route has its own retry budget.
 */
export function createReadErrorBoundary(pageName: string, options: ReadErrorOptions) {
  const retryCounter = createRetryCounter();
  const retryWindowExpired = (now: number) =>
    retryCounter.lastFailureAt !== null && now - retryCounter.lastFailureAt > RETRY_WINDOW_IDLE_MS;

  return function ReadErrorBoundary({ error, retry }: ReadErrorProps) {
    // App Router retry refreshes the server data and clears the boundary together.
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

    // Signed out: retrying cannot help, so the sign-in action shows at once.
    const signedOut = isAuthFailure(error);

    useEffect(() => {
      if (gaveUp || signedOut) {
        return;
      }
      const delay = nextRetryDelayMs(retryCounter.attempts);
      const id = setTimeout(() => {
        retryCounter.attempts += 1;
        if (retryCounter.attempts >= MAX_QUIET_ATTEMPTS) {
          setGaveUp(true);
          return;
        }
        retry();
      }, delay);
      return () => clearTimeout(id);
    }, [gaveUp, retry, signedOut]);

    if (!gaveUp && !signedOut) {
      return <ErrorFrame>{options.loading}</ErrorFrame>;
    }

    return (
      <ErrorFrame>
        <ErrorPage
          description={options.description}
          error={error}
          onRetry={() => {
            retryCounter.attempts = 0;
            setGaveUp(false);
            retry();
          }}
          pageName={pageName}
        />
      </ErrorFrame>
    );
  };
}
