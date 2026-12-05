// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { getRecord, queryRecords, type StreamRecord } from "../../lib/rs-client.ts";
import { optionalServerData } from "../../lib/server-read.ts";
import { loadReadingWindow, type ReadingEdge, type ReadingItem, readingEntries } from "./reading-view.ts";

export interface ReadingPage {
  items: ReadingItem[];
  /** The message the person opened, when it belongs to this record. */
  focusId?: string;
  earlierId: string | null;
  nextCursor: string | null;
}

/**
 * One page of a record's children for the reading view. Reading is a bonus on the record's page:
 * when the children cannot be read, the page is drawn without them, never as an error.
 */
export async function readReadingPage(args: {
  connectorId: string;
  connectionId: string;
  connectorInstanceId: string;
  edge: ReadingEdge;
  parentKey: string;
  around?: string | undefined;
  cursor?: string | undefined;
}): Promise<ReadingPage | null> {
  const { connectorId, connectionId, connectorInstanceId, edge, parentKey } = args;
  const scope = { connectionId, connectorInstanceId };
  try {
    const opened = args.around
      ? await optionalServerData(getRecord(connectorId, edge.childStream, args.around, scope))
      : null;
    // Only a child of this record can be opened inside it.
    const focus = opened && opened.data[edge.foreignKey] === parentKey ? opened : null;
    const orderValue = focus?.data[edge.orderField];
    const window = await loadReadingWindow<StreamRecord>({
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...(focus ? { around: { id: focus.id, orderValue: typeof orderValue === "string" ? orderValue : null } } : {}),
      edge,
      parentKey,
      query: (options) => queryRecords(connectorId, edge.childStream, { ...scope, count: "none", ...options }),
    });
    return {
      earlierId: window.earlierId,
      items: readingEntries(window.records, edge),
      ...(focus && window.found ? { focusId: focus.id } : {}),
      nextCursor: window.nextCursor,
    };
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}
