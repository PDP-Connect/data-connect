"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ErrorFrame, ErrorPage } from "../components/error-frame.tsx";

/** Apps segment error boundary. Keep this client component free of server-only imports. */
export default function GrantsError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <ErrorFrame>
      <ErrorPage error={error} onRetry={reset} pageName="Apps" />
    </ErrorFrame>
  );
}
