"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadErrorBoundary } from "../components/read-error-boundary.tsx";
import { ListLoadingSkeleton } from "../components/route-loading.tsx";

export default createReadErrorBoundary("Webhooks", {
  loading: (
    <div data-testid="event-subscriptions-read-recovering">
      <ListLoadingSkeleton label="event subscriptions" rows={6} />
    </div>
  ),
});
