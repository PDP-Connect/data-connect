// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { NamedPageLoadingSkeleton } from "../../components/named-page-loading.tsx";
import { settingsTrail } from "../settings-trail.ts";

/** Route-level loading state for Troubleshooting: its trail, its title and the rows it shows. */
export default function TroubleshootingLoading() {
  return (
    <RecordroomShellWithPalette>
      <NamedPageLoadingSkeleton breadcrumbs={settingsTrail("Troubleshooting")} framed label="troubleshooting" shape="rows" title="Troubleshooting" />
    </RecordroomShellWithPalette>
  );
}
