"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "./components/button.tsx";
import { createReadErrorBoundary, type ReadErrorProps } from "./components/read-error-boundary.tsx";
import { RecordroomShellWithPalette } from "./components/recordroom-shell-with-palette.tsx";
import { ListLoadingSkeleton } from "./components/route-loading.tsx";

const DashboardReadError = createReadErrorBoundary("DataConnect", {
  description: "Try again. If it keeps happening, check that DataConnect is running.",
  heading: "This page could not be loaded.",
  loading: (
    <div data-testid="dashboard-read-recovering">
      <ListLoadingSkeleton label="DataConnect" rows={6} />
    </div>
  ),
  secondaryAction: (
    <a className={buttonClass({ tone: "outlined" })} href="/owner/login?return_to=%2F">
      Sign in again
    </a>
  ),
  showDetails: true,
});

// App Router catch-all for failures that are not caught by a more specific route boundary.
export default function DashboardError(props: ReadErrorProps) {
  return (
    <RecordroomShellWithPalette>
      <DashboardReadError {...props} />
    </RecordroomShellWithPalette>
  );
}
