// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../components/navigation-trail.ts";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { NamedPageLoadingSkeleton } from "../components/named-page-loading.tsx";

/** Route-level loading state for Privacy: its trail, its title and the rows it shows. */
export default function PrivacyLoading() {
  return (
    <RecordroomShellWithPalette>
      <NamedPageLoadingSkeleton breadcrumbs={navTrail("/settings", { label: "Privacy" })} framed label="privacy" shape="text" title="Privacy" />
    </RecordroomShellWithPalette>
  );
}
