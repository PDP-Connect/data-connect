"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { createReadErrorBoundary, type ReadErrorProps } from "../components/read-error-boundary.tsx";
import { ErrorFrame, ErrorPage } from "../components/error-frame.tsx";
import { ListLoadingSkeleton } from "../components/route-loading.tsx";
import { relativeTime } from "@pdpp/display/relative-time";
import { usePersonDate } from "../history/person-date-context.tsx";
import type { PersonZone } from "../history/day-cut.ts";
import { readLastRecordsReadAt } from "../sources/last-known-read.ts";
import { shouldRetrySourcesReadError } from "../sources/read-error-classification.ts";

/** The page polls every few seconds, so the caption is the one relative phrase from the shared writer. */
function formatUpdatedAgo(at: number | null, nowMs: number, language: string, zone: PersonZone): string | null {
  if (at === null || !Number.isFinite(nowMs - at) || nowMs < at) {
    return null;
  }
  return `Updated ${relativeTime(at, { now: nowMs, language, zone })}`;
}

function SourcesRecovering() {
  const { language, zone } = usePersonDate();
  const [updatedAgoLabel, setUpdatedAgoLabel] = useState<string | null>(null);

  useEffect(() => {
    // Keep the caption current even between retries.
    const lastKnownAt = readLastRecordsReadAt();
    if (lastKnownAt === null) {
      return;
    }
    const tick = () => setUpdatedAgoLabel(formatUpdatedAgo(lastKnownAt, Date.now(), language, zone));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [language, zone]);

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
