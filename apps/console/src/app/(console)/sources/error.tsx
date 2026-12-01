"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { buttonClass } from "../components/button.tsx";
import { createReadErrorBoundary, type ReadErrorProps } from "../components/read-error-boundary.tsx";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { ListLoadingSkeleton } from "../components/route-loading.tsx";
import { readLastRecordsReadAt } from "./last-known-read.ts";
import { shouldRetrySourcesReadError } from "./read-error-classification.ts";

/** Quiet, second/minute-granularity "how long ago" — no day-scale rounding, this page polls every few seconds. */
function formatUpdatedAgo(at: number | null, nowMs: number): string | null {
  if (at === null) {
    return null;
  }
  const deltaMs = nowMs - at;
  if (!Number.isFinite(deltaMs) || deltaMs < 0) {
    return null;
  }
  if (deltaMs < 5000) {
    return "Updated just now";
  }
  if (deltaMs < 60_000) {
    return `Updated ${Math.round(deltaMs / 1000)}s ago`;
  }
  const minutes = Math.round(deltaMs / 60_000);
  return `Updated ${minutes}m ago`;
}

function SourcesRecovering() {
  const [updatedAgoLabel, setUpdatedAgoLabel] = useState<string | null>(null);

  useEffect(() => {
    // Keep the caption current even between retries.
    const lastKnownAt = readLastRecordsReadAt();
    if (lastKnownAt === null) {
      return;
    }
    const tick = () => setUpdatedAgoLabel(formatUpdatedAgo(lastKnownAt, Date.now()));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <div data-testid="sources-read-recovering">
      <ListLoadingSkeleton label="Sources" rows={6} />
      {updatedAgoLabel ? (
        <p aria-live="polite" className="pdpp-caption mt-2 text-muted-foreground/60" role="status">
          {updatedAgoLabel}
        </p>
      ) : null}
    </div>
  );
}

const serverChecks = (
  <a className={buttonClass({ tone: "outlined" })} href="/deployment">
    Server checks
  </a>
);

const SourcesReadError = createReadErrorBoundary("Data sources", {
  loading: <SourcesRecovering />,
  secondaryAction: serverChecks,
});

export default function SourcesError(props: ReadErrorProps) {
  return (
    <RecordroomShellWithPalette>
      <SourcesErrorContent {...props} />
    </RecordroomShellWithPalette>
  );
}

function SourcesErrorContent({ error, reset }: ReadErrorProps) {
  const shouldRetry = shouldRetrySourcesReadError(error);

  useEffect(() => {
    if (!shouldRetry) {
      console.error(error);
    }
  }, [error, shouldRetry]);

  // Deterministic request rejections skip the quiet retry window.
  if (!shouldRetry) {
    return (
      <div className="rr-s-toast" data-tone="error" role="alert">
        <p>
          The reference server rejected this request. If the console and reference server image revisions do not match,
          redeploy both from the same revision. Then reload this page.
        </p>
        {serverChecks}
      </div>
    );
  }

  return <SourcesReadError error={error} reset={reset} />;
}
