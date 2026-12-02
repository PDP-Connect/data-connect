"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadErrorBoundary } from "../components/read-error-boundary.tsx";
import { ListLoadingSkeleton } from "../components/route-loading.tsx";

export default createReadErrorBoundary("Schedules", {
  loading: (
    <div data-testid="schedules-read-recovering">
      <ListLoadingSkeleton label="schedules" rows={6} />
    </div>
  ),
});
