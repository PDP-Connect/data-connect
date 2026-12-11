"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ErrorFrame, ErrorPage } from "../components/error-frame.tsx";

/** Apps segment error boundary. Keep this client component free of server-only imports. */
export default function GrantsError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <ErrorFrame>
      <ErrorPage error={error} onRetry={retry} pageName="Apps" />
    </ErrorFrame>
  );
}
