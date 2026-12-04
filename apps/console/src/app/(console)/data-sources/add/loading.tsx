// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../components/navigation-trail.ts";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { NamedPageLoadingSkeleton } from "../../components/named-page-loading.tsx";
import { AddSourceListSkeleton } from "../../sources/add/add-source-list.tsx";

/** Route-level loading state for "Add a data source": its trail, its title and the list of services. */
export default function AddSourceLoading() {
  return (
    <RecordroomShellWithPalette>
      <NamedPageLoadingSkeleton
        breadcrumbs={navTrail("/data-sources", { label: "Add a data source" })}
        label="the list of services"
        shape="none"
        title="Add a data source"
      >
        <AddSourceListSkeleton />
      </NamedPageLoadingSkeleton>
    </RecordroomShellWithPalette>
  );
}
