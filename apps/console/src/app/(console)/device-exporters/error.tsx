"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadErrorBoundary } from "../components/read-error-boundary.tsx";
import { ListLoadingSkeleton } from "../components/route-loading.tsx";

export default createReadErrorBoundary("Collectors on your devices", {
  loading: (
    <div data-testid="device-exporters-read-recovering">
      <ListLoadingSkeleton label="device exporters" rows={5} />
    </div>
  ),
});
