"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { AddSourceTask } from "../../sources/add/add-source-header.tsx";
import { AddSourceLoadFailed } from "../../sources/add/add-source-list.tsx";

export default function AddSourceError({ retry }: { retry: () => void }) {
  return (
    <RecordroomShellWithPalette>
      <AddSourceTask>
        <AddSourceLoadFailed onRetry={retry} />
      </AddSourceTask>
    </RecordroomShellWithPalette>
  );
}
