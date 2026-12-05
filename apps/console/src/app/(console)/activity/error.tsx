"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadErrorBoundary } from "../components/read-error-boundary.tsx";
import { ListLoadingSkeleton } from "../components/route-loading.tsx";

export default createReadErrorBoundary("Activity", {
  loading: (
    <div data-testid="audit-read-recovering">
      <ListLoadingSkeleton label="activity" rows={8} />
    </div>
  ),
});
