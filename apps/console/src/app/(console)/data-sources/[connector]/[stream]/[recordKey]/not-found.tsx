// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ThingPage } from "../../../../components/page-kinds.tsx";

export default function RecordNotFound() {
  return (
    <RecordroomShellWithPalette>
      <ThingPage title="This record wasn’t found.">
        <a href="/data-sources">Back to Data sources</a>
      </ThingPage>
    </RecordroomShellWithPalette>
  );
}
