"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadErrorBoundary } from "./components/read-error-boundary.tsx";
import { ListLoadingSkeleton } from "./components/route-loading.tsx";

const DashboardReadError = createReadErrorBoundary("This page", {
  description: "Nothing was changed. Try again.",
  loading: (
    <div data-testid="dashboard-read-recovering">
      <ListLoadingSkeleton label="DataConnect" rows={6} />
    </div>
  ),
});

// App Router catch-all for failures that are not caught by a more specific route boundary.
export default DashboardReadError;
