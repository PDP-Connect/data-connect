// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../../components/navigation-trail.ts";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { TitledDetailLoadingSkeleton } from "../../../components/titled-detail-loading.tsx";

/** Route-level loading state for "Connect <service>": the trail to it and a title bar with the service mark. */
export default function ConnectServiceLoading() {
  return (
    <RecordroomShellWithPalette>
      <TitledDetailLoadingSkeleton
        breadcrumbs={navTrail("/data-sources", { href: "/data-sources/add", label: "Add a data source" })}
        label="the connection page"
        mark
      />
    </RecordroomShellWithPalette>
  );
}
