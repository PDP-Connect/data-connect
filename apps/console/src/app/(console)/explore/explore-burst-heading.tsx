// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { createElement } from "react";
import { SourceName } from "../../../components/source-name.tsx";
import { exploreSourceName } from "./explore-presentation.ts";

type BurstEntry = Pick<ExplorerFeedEntry, "connectionId" | "connectionDisplayName" | "sourceName" | "stream">;

export function ExploreBurstHeading({ entry, kindOf }: {
  entry: BurstEntry | undefined;
  kindOf: (stream: string, connectionId: BurstEntry["connectionId"]) => string;
}) {
  const kindLabel = entry?.stream ? kindOf(entry.stream, entry.connectionId) : "Records";
  const sourceName = entry ? exploreSourceName(entry) : "Data source";
  return createElement("div", { className: "rr-x-burst__head" }, kindLabel, " · ", createElement(SourceName, { value: sourceName }));
}
