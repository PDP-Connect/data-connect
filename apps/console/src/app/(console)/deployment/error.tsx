"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadErrorBoundary } from "../components/read-error-boundary.tsx";
import { DetailLoadingSkeleton } from "../components/route-loading.tsx";

export default createReadErrorBoundary("Server checks", {
  loading: (
    <div data-testid="deployment-read-recovering">
      <DetailLoadingSkeleton label="deployment status" />
    </div>
  ),
});
