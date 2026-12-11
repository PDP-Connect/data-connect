// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { createElement } from "react";
import { SourceName } from "../../../components/source-name.tsx";
import { exploreSourceName } from "./explore-presentation.ts";

type BurstEntry = Pick<ExplorerFeedEntry, "connectionId" | "connectionDisplayName" | "sourceName" | "stream">;

export function ExploreBurstHeading({ entry, hideSource = false, kindOf }: {
  entry: BurstEntry | undefined;
  /** The list is limited to one data source, so the heading does not name it. */
  hideSource?: boolean;
  kindOf: (stream: string, connectionId: BurstEntry["connectionId"]) => string;
}) {
  const kindLabel = entry?.stream ? kindOf(entry.stream, entry.connectionId) : "Records";
  if (hideSource) return createElement("div", { className: "rr-x-burst__head" }, kindLabel);
  const sourceName = entry ? exploreSourceName(entry) : "Data source";
  return createElement("div", { className: "rr-x-burst__head" }, kindLabel, " · ", createElement(SourceName, { value: sourceName }));
}
