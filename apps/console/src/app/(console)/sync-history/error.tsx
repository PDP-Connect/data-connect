"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadErrorBoundary } from "../components/read-error-boundary.tsx";
import { ListLoadingSkeleton } from "../components/route-loading.tsx";

export default createReadErrorBoundary("Sync history", {
  loading: (
    <div data-testid="syncs-read-recovering">
      <ListLoadingSkeleton label="Syncs" rows={8} />
    </div>
  ),
});
