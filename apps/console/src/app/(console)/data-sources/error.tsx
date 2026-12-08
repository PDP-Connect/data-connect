"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { createReadErrorBoundary, type ReadErrorProps } from "../components/read-error-boundary.tsx";
import { ErrorFrame, ErrorPage } from "../components/error-frame.tsx";
import { ListLoadingSkeleton } from "../components/route-loading.tsx";
import { readLastRecordsReadAt } from "../sources/last-known-read.ts";
import { shouldRetrySourcesReadError } from "../sources/read-error-classification.ts";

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

const SourcesReadError = createReadErrorBoundary("Data sources", {
  loading: <SourcesRecovering />,
});

export default function SourcesError(props: ReadErrorProps) {
  return (
    <SourcesErrorContent {...props} />
  );
}

function SourcesErrorContent({ error, retry }: ReadErrorProps) {
  const shouldRetry = shouldRetrySourcesReadError(error);

  useEffect(() => {
    if (!shouldRetry) {
      console.error(error);
    }
  }, [error, shouldRetry]);

  // Deterministic request rejections skip the quiet retry window.
  if (!shouldRetry) {
    return (
      <ErrorFrame>
        <ErrorPage
          description="The server turned this request down. If DataConnect was just updated, reload the page."
          error={error}
          onRetry={retry}
          pageName="Data sources"
        />
      </ErrorFrame>
    );
  }

  return <SourcesReadError error={error} retry={retry} />;
}
