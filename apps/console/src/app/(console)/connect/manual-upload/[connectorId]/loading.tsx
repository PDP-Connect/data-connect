// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../../components/navigation-trail.ts";
import { TaskPage } from "../../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import { LoadingRegion } from "../../../components/route-loading.tsx";

export default function ManualUploadLoading() {
  return (
    <RecordroomShellWithPalette>
      <LoadingRegion label="data source setup">
        <TaskPage
          mark={<span aria-hidden="true" className="block animate-pulse rounded bg-muted" />}
          title="Add a data source"
          trail={navTrail("/data-sources", { href: "/data-sources/add", label: "Add a data source" })}
        />
      </LoadingRegion>
    </RecordroomShellWithPalette>
  );
}
