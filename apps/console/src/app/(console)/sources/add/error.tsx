"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { AddSourceTask } from "./add-source-header.tsx";
import { ADD_SOURCE_COPY } from "./add-source-list-model.ts";
import { Button } from "../../components/button.tsx";

export default function AddSourceError({ reset }: { reset: () => void }) {
  return (
    <RecordroomShellWithPalette>
      <AddSourceTask>
        <div className="rr-g-stack">
          <p role="alert">{ADD_SOURCE_COPY.loadFailed}</p>
          <div><Button tone="outlined" onClick={reset} type="button">{ADD_SOURCE_COPY.retry}</Button></div>
        </div>
      </AddSourceTask>
    </RecordroomShellWithPalette>
  );
}
