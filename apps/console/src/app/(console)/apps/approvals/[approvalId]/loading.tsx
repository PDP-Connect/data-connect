// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { TaskPage } from "../../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import { LoadingRegion } from "../../../components/route-loading.tsx";

export default function ApprovalLoading() {
  return (
    <RecordroomShellWithPalette>
      <LoadingRegion label="request" showSlowLoad>
        <TaskPage mark={<span className="size-full rounded bg-muted" aria-hidden="true" />} title="Review request">
          <p className="rr-g-second">Loading request…</p>
        </TaskPage>
      </LoadingRegion>
    </RecordroomShellWithPalette>
  );
}
