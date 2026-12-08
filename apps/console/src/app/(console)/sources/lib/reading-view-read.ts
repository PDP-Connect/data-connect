// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { fieldPolicyOf, omitWithheldFields } from "@pdpp/operator-ui/components/views/explorer-utils";
import { getRecord, getStreamMetadata, queryRecords, type StreamRecord } from "../../lib/rs-client.ts";
import { optionalServerData } from "../../lib/server-read.ts";
import { isReadableChild, loadReadingWindow, type ReadingEdge, type ReadingItem, readingEntries, validReadingBound } from "./reading-view.ts";

export interface ReadingPage {
  items: ReadingItem[];
  /** The message the person opened, when it belongs to this record. */
  focusId?: string;
  earlierId: string | null;
  nextCursor: string | null;
  /** The window's lower bound, to carry in the link to the next page. */
  bound: string | null;
  /** The opened message is proven to be past what the page could scan to: it is shown alone, with a way to the start. */
  farIn: boolean;
  /** The opened message could be drawn but was not found in the order: the person is sent to its own page. */
  unplaced: boolean;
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
  /** With `cursor`: the bound the cursor was issued under. */
  from?: string | undefined;
}): Promise<ReadingPage | null> {
  const { connectorId, connectionId, connectorInstanceId, edge, parentKey } = args;
  const scope = { connectionId, connectorInstanceId };
  try {
    // Each message is drawn from its own stream's permissions; when they cannot be read, nothing is read in order.
    const policy = fieldPolicyOf(await optionalServerData(getStreamMetadata(connectorId, edge.childStream, scope)));
    if (!policy) {
      return null;
    }
    const visible = <T extends { data: Record<string, unknown> }>(record: T): T => ({ ...record, data: omitWithheldFields(record.data, policy) ?? {} });
    // A cursor is sent only with the bound it was issued under. A bound that is not valid, or an old link that has
    // the opened message and a cursor but no bound, is not trusted: the cursor is dropped and the window starts
    // again, at the opened message when the link names one, else at the start.
    const bound = validReadingBound(edge, args.from) ? args.from : undefined;
    const restart = Boolean(args.cursor && (args.from !== undefined ? !bound : args.around));
    const cursor = args.cursor && !restart ? args.cursor : undefined;
    const openedRaw = args.around && !cursor
      ? await optionalServerData(getRecord(connectorId, edge.childStream, args.around, scope))
      : null;
    const opened = openedRaw ? visible(openedRaw) : null;
    // Only a child of this record that the reading view can draw can be opened inside it.
    const focus = opened && opened.data[edge.foreignKey] === parentKey && isReadableChild(edge, opened) ? opened : null;
    const orderValue = focus?.data[edge.orderField];
    const window = await loadReadingWindow<StreamRecord>({
      ...(cursor ? { cursor } : {}),
      ...(cursor && bound ? { bound } : {}),
      ...(focus ? { around: { id: focus.id, orderValue: typeof orderValue === "string" ? orderValue : null } } : {}),
      edge,
      parentKey,
      query: async (options) => {
        const page = await queryRecords(connectorId, edge.childStream, { ...scope, count: "none", ...options });
        return { ...page, data: page.data.map(visible) };
      },
    });
    const farIn = Boolean(focus && !window.found && window.far);
    const items = readingEntries(farIn && focus ? [focus] : window.records, edge);
    // Children with nothing to read leave nothing to draw: the page keeps its plain list of them.
    if (!items.length && !(focus && !window.found && !window.far)) {
      return null;
    }
    return {
      bound: window.bound,
      earlierId: window.earlierId,
      farIn,
      unplaced: Boolean(focus && !window.found && !window.far),
      items,
      ...(focus ? { focusId: focus.id } : {}),
      nextCursor: window.nextCursor,
    };
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}
