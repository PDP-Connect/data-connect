// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { fieldPolicyOf, omitWithheldFields } from "@pdpp/operator-ui/components/views/explorer-utils";
import { RELATED_RECORD_READ_LIMIT_MS, readRelatedActorNames } from "@pdpp/operator-ui/lib/related-actor-names";
import { getRecord, getStreamMetadata, queryRecords, type StreamRecord } from "../../lib/rs-client.ts";
import { optionalServerData } from "../../lib/server-read.ts";
import { isStaleExploreCursorError } from "../../explore/explore-cursor-restart.ts";
import { readReadingFileSummaries } from "./reading-view-files.ts";
import { isReadableChild, loadReadingWindow, type ReadingEdge, type ReadingItem, type ReadingQuery, readingEntries, validReadingBound } from "./reading-view.ts";

export interface ReadingPage {
  items: ReadingItem[];
  /** The message the person opened, when it belongs to this record. */
  focusId?: string;
  earlierId: string | null;
  earlierCursor: string | null;
  fromStart: boolean;
  nextCursor: string | null;
  /** More records exist, but no verified reading-order link may be sent to the browser. */
  continuationUnavailable: boolean;
  /** The window's lower bound, to carry in the link to the next page. */
  bound: string | null;
  /** The opened message could be drawn but was not found in the order: the person is sent to its own page. */
  unplaced: boolean;
}

/** An exhausted continuation still needs a way to the child stream, unlike a blank first page. */
type ReadingPageResult = ReadingPage | "open_full_list" | null;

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
  before?: string | undefined;
  start?: boolean | undefined;
  /** With `cursor`: the bound the cursor was issued under. */
  from?: string | undefined;
}): Promise<ReadingPageResult> {
  const { around, connectorId, connectionId, connectorInstanceId, edge, parentKey } = args;
  const scope = { connectionId, connectorInstanceId };
  const controller = new AbortController();
  const { signal } = controller;
  let deadlineAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A slow required read does not consume the time for finding more messages or naming the ones we have.
  function startOptionalReads(): number {
    if (deadlineAt === undefined) {
      deadlineAt = Date.now() + RELATED_RECORD_READ_LIMIT_MS;
      timer = setTimeout(() => controller.abort(), RELATED_RECORD_READ_LIMIT_MS);
    }
    return deadlineAt;
  }
  const timeout = new DOMException("The conversation read took too long", "TimeoutError");
  function withinDeadline<T>(read: () => Promise<T>): Promise<T> {
    if (signal.aborted || Date.now() >= startOptionalReads()) return Promise.reject(timeout);
    return new Promise((resolve, reject) => {
      const expired = () => reject(timeout);
      signal.addEventListener("abort", expired, { once: true });
      read().then(resolve, reject).finally(() => signal.removeEventListener("abort", expired));
    });
  }
  // The resource server keeps the position behind this random, query-bound token.
  const opaqueCursor = (token: string | null): token is string => typeof token === "string" && /^pdc_[A-Za-z0-9_-]{32}$/.test(token);
  try {
    // Each message is drawn from its own stream's permissions; when they cannot be read, nothing is read in order.
    const metadata = await optionalServerData(getStreamMetadata(connectorId, edge.childStream, scope));
    const policy = fieldPolicyOf(metadata);
    if (!policy) {
      return null;
    }
    const visible = <T extends { data: Record<string, unknown> }>(record: T): T => ({ ...record, data: omitWithheldFields(record.data, policy) ?? {} });
    // The owner list cursor can contain its terminal row's order and primary
    // key values. Only positive grants from this exact stream can authorize
    // publishing that position. Leave unproven cursors on the server.
    const keys: unknown = metadata?.primary_key;
    const positionFields = metadata?.cursor_field === edge.orderField &&
      Array.isArray(keys) && keys.length > 0 && keys.every((key): key is string => typeof key === "string" && key.length > 0)
      ? [edge.orderField, ...keys] : null;
    const canSendPosition = positionFields !== null && positionFields.every(field =>
      metadata?.field_capabilities?.[field]?.granted === true);
    const isVisiblePosition = (row: StreamRecord) => canSendPosition &&
      row.data[edge.foreignKey] === parentKey && isReadableChild(edge, row) &&
      positionFields?.every(field => {
        const value = row.data[field];
        return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
      }) === true;
    type PageQuery = Parameters<ReadingQuery>[0];
    const pagesByCursor = new Map<string, { options: PageQuery; data: StreamRecord[] }>();
    const readPage = async (options: PageQuery, optional = false) => {
      const read = () => queryRecords(connectorId, edge.childStream, {
        ...scope, ...(optional && { signal }), count: "none", ...options,
      });
      const page = await (optional ? withinDeadline(read) : read());
      return { ...page, data: page.data.map(visible) };
    };
    async function cursorForShownRecords(token: string | null, shown: ReadonlySet<StreamRecord>): Promise<string | null> {
      if (opaqueCursor(token)) return token;
      if (!(token && canSendPosition && positionFields)) return null;
      const observed = pagesByCursor.get(token);
      const terminal = observed?.data.at(-1);
      if (!(observed && terminal)) return null;
      if (shown.has(terminal)) return isVisiblePosition(terminal) ? token : null;

      // A legacy cursor can expose an undrawn position. Ask the same bounded
      // query for a cursor ending on its last drawn row.
      // Keep the original page if that prefix moved; never inspect the cursor.
      const lastShown = observed.data.findLastIndex(row => shown.has(row));
      const last = observed.data[lastShown];
      if (!(last && isVisiblePosition(last)) || observed.data.slice(lastShown + 1).some(row => isReadableChild(edge, row))) return null;
      const prefix = observed.data.slice(0, lastShown + 1);
      try {
        const candidate = await readPage({ ...observed.options, limit: prefix.length }, true);
        if (!candidate.has_more || typeof candidate.next_cursor !== "string" || !candidate.next_cursor ||
          candidate.data.length !== prefix.length) return null;
        const stable = prefix.every((row, index) => {
          const read = candidate.data[index];
          return read?.id === row.id && positionFields.every(field => Object.is(row.data[field], read.data[field]));
        });
        const end = candidate.data.at(-1);
        return stable && end && isVisiblePosition(end) ? candidate.next_cursor : null;
      } catch (error) {
        unstable_rethrow(error);
        return null;
      }
    }
    // A cursor is sent only with the bound it was issued under. A bound that is not valid, or an old link that has
    // the opened message and a cursor but no bound, is not trusted: the cursor is dropped and the window starts
    // again, at the opened message when the link names one, else at the start.
    const bound = validReadingBound(edge, args.from) ? args.from : undefined;
    const restart = Boolean(args.cursor && (args.from !== undefined ? !bound : args.around));
    const cursor = args.cursor && !restart ? args.cursor : undefined;
    const atPlainAddress = !args.around && !args.cursor && !args.from && !args.start;
    const openedRaw = around && !cursor
      ? await optionalServerData(getRecord(connectorId, edge.childStream, around, scope))
      : null;
    const opened = openedRaw ? visible(openedRaw) : null;
    // Only a child of this record that the reading view can draw can be opened inside it.
    const focus = opened && opened.data[edge.foreignKey] === parentKey && isReadableChild(edge, opened) ? opened : null;
    const orderValue = focus?.data[edge.orderField];
    const pageCursor = cursor ?? (atPlainAddress ? args.before : undefined);
    const readWindow = (position?: string) => loadReadingWindow<StreamRecord>({
      ...(position ? { cursor: position } : {}),
      ...(atPlainAddress && { backwards: true }),
      ...(position && cursor && bound ? { bound } : {}),
      ...(!pageCursor && focus ? { around: { id: focus.id, orderValue: typeof orderValue === "string" ? orderValue : null } } : {}),
      edge,
      parentKey,
      isBlankPage: rows => readingEntries(rows, edge).length === 0,
      onOptionalReadFailure: unstable_rethrow,
      query: async (options, phase) => {
        const page = await readPage(options, phase === "past_blank");
        if (canSendPosition && typeof page.next_cursor === "string") {
          pagesByCursor.set(page.next_cursor, { options, data: page.data });
        }
        return page;
      },
    });
    let window;
    try {
      window = await readWindow(pageCursor);
    } catch (error) {
      if (!pageCursor || !isStaleExploreCursorError(error)) throw error;
      window = await readWindow();
    }
    const farIn = Boolean(focus && !window.found && window.far);
    const displayed = farIn && focus ? [focus] : window.records;
    const items = readingEntries(displayed, edge);
    // Only an opaque token can continue from a page whose positions were all undrawn.
    if (!items.length && !opaqueCursor(window.nextCursor) && !window.backwards && !(focus && !window.found && !window.far)) {
      return cursor ? "open_full_list" : null;
    }
    const relatedReadDeadline = startOptionalReads();
    const unnamed = new Set(items.flatMap(item => item.kind === "message" && !item.by ? [item.id] : []));
    const fileKeys = items.flatMap(item => item.kind === "message" && item.needsFileSummary ? [item.id] : []);
    const canReadRelated = !signal.aborted && Date.now() < relatedReadDeadline;
    const fileSummaries = canReadRelated && edge.readableChildren?.length && fileKeys.length
      ? readReadingFileSummaries(connectorId, scope, edge.readableChildren, fileKeys, relatedReadDeadline)
      : null;
    const actorStream = edge.actorTarget;
    const actorNames = canReadRelated && actorStream && unnamed.size ? readRelatedActorNames(displayed.flatMap(({ id, data }) => {
      const actorId = data[edge.actorField];
      return unnamed.has(id) && typeof actorId === "string"
        ? [{ key: id, actorId, connectionId, connectorId, stream: actorStream }]
        : [];
    }), { getStreamMetadata, queryRecords }, relatedReadDeadline) : null;
    const shownIds = new Set(items.flatMap(item => item.kind === "steps" ? item.steps.map(step => step.id) : [item.id]));
    // Use the row actually shown, not a same-id row from an overlapping read.
    const shown = new Set(window.records.filter(row => shownIds.has(row.id)));
    const continuation = await cursorForShownRecords(window.nextCursor, shown);
    const nextCursor = window.backwards ? null : continuation;
    // The first raw row can be blank. An Earlier link can instead open at the
    // first drawn, authorized row before the focus, but must not open itself.
    const focusIndex = focus ? window.records.findIndex(row => row.id === focus.id) : -1;
    const earlier = window.earlierId ? window.records.find((row, index) =>
      (focusIndex === -1 || index < focusIndex) && shown.has(row) && isVisiblePosition(row)) : undefined;
    const [names, files] = await Promise.all([actorNames, fileSummaries]);
    for (const item of items) {
      if (item.kind !== "message") continue;
      const name = names?.get(item.id);
      if (name) item.by = { who: "other", name };
      const summary = files?.get(item.id);
      if (summary) item.text = summary;
    }
    return {
      bound: nextCursor ? window.bound : null,
      continuationUnavailable: Boolean(((window.nextCursor || window.backwards?.hasEarlier) && !continuation) || (window.earlierId && !earlier)),
      earlierId: earlier?.id ?? null,
      earlierCursor: window.backwards ? continuation : null,
      fromStart: Boolean(window.backwards) || farIn,
      unplaced: Boolean(focus && !window.found && !window.far),
      items,
      ...(focus ? { focusId: focus.id } : {}),
      nextCursor,
    };
  } catch (error) {
    unstable_rethrow(error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
