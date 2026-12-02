"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ReactNode, useEffect, useState } from "react";
import { buttonClass } from "./button.tsx";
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
  heading?: string;
  secondaryAction?: ReactNode;
  showDetails?: boolean;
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
        retry();
      }, delay);
      return () => clearTimeout(id);
    }, [gaveUp, retry]);

    if (!gaveUp) {
      return options.loading;
    }

    // The raw message and digest stay folded: they help an operator, not the person.
    const details = options.showDetails
      ? [error.message, error.digest ? `Digest: ${error.digest}` : null].filter(Boolean).join("\n")
      : null;

    return (
      <div className="flex max-w-xl flex-col items-start gap-3 py-16">
        <h1 className="pdpp-heading text-foreground">{options.heading ?? `${pageName} couldn't be loaded.`}</h1>
        {options.description ? (
          <p className="pdpp-body max-w-prose text-muted-foreground">{options.description}</p>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            className={buttonClass({ tone: "filled" })}
            onClick={() => {
              retryCounter.attempts = 0;
              setGaveUp(false);
              retry();
            }}
            type="button"
          >
            Try again
          </button>
          {options.secondaryAction}
        </div>
        {details ? (
          <details className="mt-2 w-full">
            <summary className="pdpp-caption cursor-pointer text-muted-foreground">Details</summary>
            <pre className="mt-2 max-w-full overflow-x-auto whitespace-pre-wrap font-mono text-muted-foreground text-xs">
              {details}
            </pre>
          </details>
        ) : null}
      </div>
    );
  };
}
