"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ErrorFrame, ErrorPage } from "../components/error-frame.tsx";
import { useEffect } from "react";
import { EXPLORE_FAILED_MESSAGE } from "./explore-presentation.ts";

/**
 * Scoped Explore error boundary (App Router convention).
 *
 * Without this, an Explore render/data failure bubbled to the dashboard-wide
 * boundary and showed a full-page "Something went wrong". The most common
 * trigger is benign: backgrounding the PWA mid-load aborts the in-flight feed
 * fetch (an AbortError / "Failed to fetch" / "load failed"), so coming back
 * surfaced a scary full-dashboard error for what is just an interrupted load.
 *
 * This boundary keeps the failure inside Explore, recognises the
 * interrupted-load class, and leads with "Reload" (re-runs the server
 * component). Self-contained on purpose — no server-only imports (App Router
 * error boundaries are Client Components).
 */
export default function ExploreError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <ErrorFrame>
      <ErrorPage description={EXPLORE_FAILED_MESSAGE} error={error} onRetry={retry} pageName="Explore" />
    </ErrorFrame>
  );
}
