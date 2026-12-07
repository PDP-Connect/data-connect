// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { developersTrail } from "../settings/settings-trail.ts";
import { NamedPageLoadingSkeleton } from "../components/named-page-loading.tsx";

/** Route-level loading state for Webhooks: its trail, its title and the rows it shows. */
export default function EventSubscriptionsLoading() {
  return (
    <RecordroomShellWithPalette>
      <NamedPageLoadingSkeleton breadcrumbs={developersTrail({ label: "Webhooks" })} framed label="webhooks" shape="list" title="Webhooks" />
    </RecordroomShellWithPalette>
  );
}
