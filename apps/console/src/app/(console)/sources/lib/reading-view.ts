// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { attachmentFields, attachmentsText, type DeclaredAttachment, parseTimestampValue } from "@pdpp/display";
import { isNotADisplayName } from "../../../../../../../reference-implementation/vendor/display/src/record/record-preview.ts";
import { humanTitleText } from "../../explore/explore-presentation.ts";
// #1245 owns the display package's index; the role-name type is read from its file until that lands.
import type { DeclaredFieldRoleName } from "../../../../../../../reference-implementation/vendor/display/src/record/declared-field-roles.ts";

/**
 * The reading view: a record whose children are text somebody wrote, read in order.
 *
 * Everything here comes from what a manifest declares, never from a connector's name:
 *   - the relation: a child stream's `relationships[]` entry with `cardinality: has_one` to the parent;
 *   - who wrote it: the child field declaring `x_pdpp_role: actor`;
 *   - the text: the child field declaring `x_pdpp_role: primary-title`;
 *   - the order: the child stream's `cursor_field`, the field the resource server sorts a list by;
 *   - who the actor values are: the actor field's `x_pdpp_actor_values`, lists of actor values by class:
 *     `self` (the owner: "You"), `service` (the data source: its own name), `other` (shown as written)
 *     and `step` (system or tool rows, not shown by themselves). Without it a safe, tidied sender name may be shown;
 *   - when it was written: the child field declaring `x_pdpp_role: event-time`;
 *   - the path: a boolean child field declaring `x_pdpp_role: reading-path`. A child where it is false is
 *     an alternative (a regenerated reply) and is left out. A source that emits alternatives and does not
 *     declare the field would have them interleaved, so the manifest must declare it.
 * A child stream that lacks an author, a body or an order is not read this way, so a ledger's
 * transactions never turn their account into a conversation.
 */

export interface ReadingStream {
  name: string;
  cursor_field?: string;
  query?: { range_filters?: Record<string, readonly string[] | undefined> };
  relationships?: Array<{ name?: string; stream?: string; foreign_key?: string; cardinality?: string }>;
  schema?: {
    properties?: Record<string, { type?: unknown; items?: unknown; contentMediaType?: unknown; format?: unknown; x_pdpp_role?: unknown; x_pdpp_text_encoding?: unknown; x_pdpp_actor_values?: unknown } | undefined>;
  };
}

export type ActorClass = "self" | "service" | "other" | "step";
const ACTOR_CLASSES: readonly ActorClass[] = ["self", "service", "other", "step"];

/**
 * The declared lists turned into a value-to-class map. A list that is not an array is ignored, as is a
 * value that is not a non-empty string, and a value listed under two classes, so a malformed
 * declaration names nobody rather than the wrong person.
 */
export function declaredActorValues(declared: unknown): Record<string, ActorClass> | undefined {
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) {
    return undefined;
  }
  const classes = new Map<string, ActorClass | null>();
  for (const actorClass of ACTOR_CLASSES) {
    const list = (declared as Record<string, unknown>)[actorClass];
    for (const value of Array.isArray(list) ? list : []) {
      if (typeof value === "string" && value) {
        const existing = classes.get(value);
        classes.set(value, existing === undefined || existing === actorClass ? actorClass : null);
      }
    }
  }
  const known = [...classes].filter((entry): entry is [string, ActorClass] => entry[1] !== null);
  return known.length ? Object.fromEntries(known) : undefined;
}

export interface ReadingEdge {
  childStream: string;
  foreignKey: string;
  /** The child field the list is ordered by. */
  orderField: string;
  /** The schema format of the order field (date-time), when the manifest declares one. */
  orderFormat?: string;
  /** A date-time the source explicitly declares as the event time. */
  eventTimeField?: string;
  /** The child field declaring who wrote it. */
  actorField: string;
  /** The child field holding the text. */
  bodyField: string;
  /** The text encoding the manifest declares for the body, when it declares one. */
  bodyEncoding?: string;
  /** Explicitly declared CommonMark body; bare strings are literal. */
  bodyMarkdown?: true;
  /** Which class each actor value is (the owner, the service, other, a step), when the manifest declares it. */
  actorValues?: Record<string, ActorClass>;
  /** A present but unusable declaration must not fall back to exposing actor values. */
  actorValuesDeclared?: true;
  attachments?: readonly DeclaredAttachment[];
  /** The boolean child field that is true on the path to read, when the manifest declares one. */
  pathField?: string;
}

function fieldWithRole(stream: ReadingStream, role: DeclaredFieldRoleName): string | undefined {
  return Object.entries(stream.schema?.properties ?? {}).find(([, property]) => property?.x_pdpp_role === role)?.[0];
}

function edgeFor(child: ReadingStream, parentStream: string): ReadingEdge | null {
  const relation = (child.relationships ?? []).find(
    (item) => item.cardinality === "has_one" && item.stream === parentStream && item.foreign_key,
  );
  // A child with an explicit amount is a record row, not prose, even when it
  // also declares an actor and a primary title.
  if (fieldWithRole(child, "amount")) return null;
  const actorField = fieldWithRole(child, "actor");
  const bodyField = fieldWithRole(child, "primary-title");
  // A window around one child needs to bound the order field, so the manifest must declare that it can be.
  const bounds = child.cursor_field ? child.query?.range_filters?.[child.cursor_field] : undefined;
  if (!(relation?.foreign_key && child.cursor_field && actorField && bodyField && bounds?.includes("gte") && bounds.includes("lt"))) {
    return null;
  }
  const pathField = fieldWithRole(child, "reading-path");
  const actorProperty = child.schema?.properties?.[actorField];
  const actorValues = declaredActorValues(actorProperty?.x_pdpp_actor_values);
  const actorValuesDeclared = actorProperty !== undefined && Object.hasOwn(actorProperty, "x_pdpp_actor_values");
  const properties = child.schema?.properties ?? {};
  const attachments = attachmentFields(properties);
  const isEventTime = (field: string) => properties[field]?.x_pdpp_role === "event-time" && properties[field]?.format === "date-time";
  const eventTimeField = isEventTime(child.cursor_field) ? child.cursor_field : Object.keys(properties).find(isEventTime);
  const body = child.schema?.properties?.[bodyField];
  const encoding = body?.x_pdpp_text_encoding;
  const orderFormat = child.schema?.properties?.[child.cursor_field]?.format;
  return {
    actorField,
    ...(attachments.length ? { attachments } : {}),
    ...(actorValues ? { actorValues } : actorValuesDeclared ? { actorValuesDeclared: true as const } : {}),
    ...(typeof encoding === "string" ? { bodyEncoding: encoding } : {}),
    bodyField,
    ...(body?.contentMediaType === "text/markdown" ? { bodyMarkdown: true as const } : {}),
    childStream: child.name,
    ...(eventTimeField ? { eventTimeField } : {}),
    foreignKey: relation.foreign_key,
    orderField: child.cursor_field,
    ...(typeof orderFormat === "string" ? { orderFormat } : {}),
    ...(pathField ? { pathField } : {}),
  };
}

/** The child stream read in order on a `parentStream` record's page, or null when there is none. */
export function readingViewEdge(streams: readonly ReadingStream[], parentStream: string): ReadingEdge | null {
  for (const child of streams) {
    const edge = child.name === parentStream ? null : edgeFor(child, parentStream);
    if (edge) {
      return edge;
    }
  }
  return null;
}

/**
 * Whether the reading view can draw this child: on the declared path, with a time to place it by, and
 * something to read. A child it cannot draw stays on its own record page, so a person who opens it sees it.
 */
export function isReadableChild(edge: ReadingEdge, record: { id: string; data: Record<string, unknown> }): boolean {
  const order = record.data[edge.orderField];
  return (!edge.pathField || record.data[edge.pathField] === true) && typeof order === "string" && order !== "" && readingEntries([record], edge).length > 0;
}

/** The parent a child record is read inside, from the declared foreign key. Null when it has none. */
export function readingParentOf(
  streams: readonly ReadingStream[],
  childStream: string,
  data: Record<string, unknown>,
): { parentStream: string; parentKey: string; /** False when the reading view cannot draw this record (see `isReadableChild`). */ readable: boolean } | null {
  const child = streams.find((stream) => stream.name === childStream);
  for (const relation of child?.relationships ?? []) {
    // A stream related to itself has no parent to read inside, and following it could loop.
    if (relation.cardinality !== "has_one" || !relation.stream || !relation.foreign_key || relation.stream === childStream) {
      continue;
    }
    const key = data[relation.foreign_key];
    const edge = typeof key === "string" && key ? edgeFor(child as ReadingStream, relation.stream) : null;
    if (typeof key === "string" && edge) {
      // The reading query keeps only records where the path field is true, so only those are found in it.
      return { parentKey: key, parentStream: relation.stream, readable: isReadableChild(edge, { data, id: key }) };
    }
  }
  return null;
}

/** A kind's list name as one thing, for a link back to it: "Your conversations" becomes "conversation". */
export function singularKind(label: string): string {
  const plain = label.replace(/^your\s+/i, "").trim().toLowerCase();
  return /s$/.test(plain) && !/ss$/.test(plain) ? plain.slice(0, -1) : plain;
}

// Only these code units are ever written as \uXXXX escapes by the safe-escape encoding.
const SAFE_ESCAPE = /\\u([0-9A-F]{4})/g;
function isEscapedUnit(unit: number): boolean {
  return (
    unit === 0x5c ||
    (unit <= 0x1f && unit !== 0x09 && unit !== 0x0a && unit !== 0x0d) ||
    (unit >= 0x7f && unit <= 0x9f) ||
    (unit >= 0xd800 && unit <= 0xdfff)
  );
}

/** Undo the text encoding a manifest declares for a field. An encoding nobody declared is left as written. */
export function decodeDeclaredText(text: string, encoding: string | undefined): string {
  if (encoding !== "pdpp-safe-escape-v1") {
    return text;
  }
  return text.replace(SAFE_ESCAPE, (whole, hex: string) => {
    const unit = Number.parseInt(hex, 16);
    return isEscapedUnit(unit) ? String.fromCharCode(unit) : whole;
  });
}

/** The owner, the data source, or another actor whose declared value is shown as written. */
export type ReadingAuthor = { who: "self" } | { who: "service" } | { who: "other"; name: string };

// Controls and invisible format marks (bidi overrides, zero-width, BOM) can disguise a name.
const HIDDEN_MARK = /[\p{Cc}\p{Cf}]/u;

/**
 * The one rule for a sender the manifest does not classify: whether it may be shown and how it reads.
 * Hidden characters are checked on the value as stored, before any trimming; addresses, links and opaque
 * ids are refused by the same checks that refuse them as titles. Never extracts an address.
 */
export function undeclaredActorDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string" || HIDDEN_MARK.test(value)) return undefined;
  const name = humanTitleText(value, true);
  if (!name || isNotADisplayName(name)) return undefined;
  const [first, ...rest] = Array.from(name);
  return first ? first.toUpperCase() + rest.join("") : undefined;
}

/** The sender line, unless the title already reads "From <sender>" (compared without regard to capitals). */
export function senderNotInTitle(title: string | undefined, sender: string | undefined): string | undefined {
  return sender && title?.toLowerCase() !== `from ${sender}`.toLowerCase() ? sender : undefined;
}

/** Use a declared class when available; only an absent declaration permits a plain sender name. */
export function readingAuthorOf(actorValues: Record<string, ActorClass> | undefined, actor: unknown, actorValuesDeclared = false): ReadingAuthor | null {
  if (!actorValues && !actorValuesDeclared) {
    const name = undeclaredActorDisplayName(actor);
    return name === undefined ? null : { name, who: "other" };
  }
  const actorClass = typeof actor === "string" ? actorValues?.[actor] : undefined;
  if (actorClass === "other" && typeof actor === "string") {
    return { name: actor, who: "other" };
  }
  return actorClass === "self" || actorClass === "service" ? { who: actorClass } : null;
}

/** How an author is named to the reader: the owner "You", the service by the source's name, another as written. */
export function readingAuthorLabel(by: ReadingAuthor, sourceName: string): string {
  return by.who === "self" ? "You" : by.who === "service" ? sourceName : by.name;
}

/** A message to read, or a run of steps between messages that is not read unless opened. */
export type ReadingItem =
  | { kind: "message"; id: string; /** Who wrote it, when the manifest says which actor values are whom. */ by: ReadingAuthor | null; text: string; markdown?: true; eventAt?: string }
  | { kind: "steps"; id: string; steps: { id: string; text: string }[] };

/**
 * The records with something to read. A record with no text is not a row. A record whose actor the
 * manifest declares a `step` joins the run of steps around it. An undeclared sender is never a step.
 */
export function readingEntries(
  records: readonly { id: string; data: Record<string, unknown> }[],
  edge: ReadingEdge,
): ReadingItem[] {
  const items: ReadingItem[] = [];
  for (const record of records) {
    const raw = record.data[edge.bodyField];
    const body = typeof raw === "string" ? decodeDeclaredText(raw, edge.bodyEncoding) : "";
    const hasBody = Boolean(body.trim());
    const text = hasBody ? body : attachmentsText(record.data, edge.attachments ?? []) ?? "";
    if (!text) {
      continue;
    }
    const actor = record.data[edge.actorField];
    const actorClass = typeof actor === "string" ? edge.actorValues?.[actor] : undefined;
    const last = items.at(-1);
    if (actorClass === "step") {
      if (last?.kind === "steps") {
        last.steps.push({ id: record.id, text });
      } else {
        items.push({ id: record.id, kind: "steps", steps: [{ id: record.id, text }] });
      }
    } else {
      const by = readingAuthorOf(edge.actorValues, actor, edge.actorValuesDeclared);
      const rawTime = edge.eventTimeField ? record.data[edge.eventTimeField] : undefined;
      const time = typeof rawTime === "string" ? parseTimestampValue(rawTime) : null;
      items.push({ by, id: record.id, kind: "message", text, ...(time?.kind === "instant" ? { eventAt: time.dateTime } : {}), ...(hasBody && edge.bodyMarkdown ? { markdown: true as const } : {}) });
    }
  }
  return items;
}

type RangeOps = { gt?: string; gte?: string; lt?: string; lte?: string };

/** The one read the window needs: a filtered, ordered, bounded page of the child stream. */
export type ReadingQuery = (options: {
  filter: Record<string, string>;
  range?: Record<string, RangeOps>;
  order: "asc" | "desc";
  limit: number;
  cursor?: string;
}) => Promise<{ data: { id: string; data: Record<string, unknown> }[]; has_more?: boolean; next_cursor?: string }>;

export const READING_PAGE_SIZE = 40;

/**
 * Whether a bound carried in a link can be what a window was issued under: a date where the manifest declares the
 * order field a date, a short plain string otherwise. A link that fails this is not trusted with a cursor.
 */
export function validReadingBound(edge: ReadingEdge, value: string | undefined): value is string {
  if (typeof value !== "string" || !value || value.length > 64) {
    return false;
  }
  return edge.orderFormat === "date-time" || edge.orderFormat === "date" ? /^\d{4}-\d{2}-\d{2}/.test(value) && !Number.isNaN(Date.parse(value)) : true;
}
// How many messages before the one a person opened are shown with it.
const READING_LEAD = 12;

export interface ReadingWindow<T> {
  records: T[];
  /** The server cursor for the next page, when there is one. */
  nextCursor: string | null;

  /** The record to read around to go further back, when there is anything earlier. */
  earlierId: string | null;
  /** False when a record to read around was asked for and is not among the children read; then nothing else is read. */
  found: boolean;
  /**
   * The order value the next cursor was issued under (a window's lower bound), to carry beside the cursor. A cursor
   * belongs to the query that issued it, and the record the window was opened at may be gone or changed by then.
   */
  bound: string | null;
  /** With `found` false: true when the scan stopped at its limit with records left, which proves the record is further in. */
  far: boolean;
}

// A timestamp can hold more records than a page. Reads past the first stop here, so a pathological
// timestamp ends the search instead of reading a whole conversation.
const READING_SCAN_PAGES = 8;

/**
 * One page of a parent's children, oldest first. Never the whole conversation: a page from the
 * start, a page after a server cursor, or a page around one child (a few before it, the rest from
 * it on). `size` caps every read.
 *
 * The server orders by the order field and then by record id, and a range filter can only bound the
 * order field, so a window around one child starts at the first record with its order value and
 * reads on, by the server's cursor, until it reaches the child. That keeps the child in the window
 * however many records share its order value.
 */
export async function loadReadingWindow<T extends { id: string; data: Record<string, unknown> }>(args: {
  edge: ReadingEdge;
  parentKey: string;
  query: (options: Parameters<ReadingQuery>[0]) => Promise<{ data: T[]; has_more?: boolean; next_cursor?: string }>;
  size?: number;
  cursor?: string;
  /** With `cursor`: the bound the cursor was issued under (the `bound` of the window before it). */
  bound?: string;
  around?: { id: string; orderValue: string | null };
}): Promise<ReadingWindow<T>> {
  const { edge, parentKey, query } = args;
  const size = args.size ?? READING_PAGE_SIZE;
  const filter = { [edge.foreignKey]: parentKey, ...(edge.pathField ? { [edge.pathField]: "true" } : {}) };
  const orderValue = args.around?.orderValue ?? null;

  if (args.around && orderValue && !args.cursor) {
    const lead = Math.min(READING_LEAD, size - 1);
    const bound = { [edge.orderField]: { gte: orderValue } };
    const from: T[] = [];
    // The server cursor that continues after `at` records of `from`: every page boundary read so far.
    const boundaries: { at: number; cursor: string }[] = [];
    let last = await query({ filter, limit: size - lead, order: "asc", range: bound });
    from.push(...last.data);
    let at = from.findIndex((record) => record.id === args.around?.id);
    for (let pages = 1; at < 0 && last.has_more && last.next_cursor && pages < READING_SCAN_PAGES; pages++) {
      boundaries.push({ at: from.length, cursor: last.next_cursor });
      last = await query({ cursor: last.next_cursor, filter, limit: size, order: "asc", range: bound });
      from.push(...last.data);
      at = from.findIndex((record) => record.id === args.around?.id);
    }
    // Past the scan: nothing is read for the child, and no cursor is offered, since a cursor belongs to the
    // query that issued it. The caller shows the child it already holds and a link to a plain first page.
    if (at < 0) {
      return { bound: null, earlierId: null, far: Boolean(last.has_more && last.next_cursor), found: false, nextCursor: null, records: [] };
    }
    // Records before it that share its order value are already read; fewer earlier ones are needed.
    const start = Math.max(0, at - lead);
    const wanted = at >= lead ? 0 : Math.max(1, lead - at);
    const before = wanted ? await query({ filter, limit: wanted, order: "desc", range: { [edge.orderField]: { lt: orderValue } } }) : null;
    const earlier = before ? [...before.data].reverse() : [];
    const end = start + (size - earlier.length);
    // The window ends at `end`, and its next cursor must continue from exactly there. Both come from one read: read
    // on to it, or read the page that holds the end again from the boundary before it, and take the records past
    // that boundary and the cursor from that read, so records that came or went since cannot shift the one from
    // the other.
    let nextCursor: string | null;
    if (from.length < end) {
      const more = last.has_more && last.next_cursor ? last.next_cursor : null;
      if (more) {
        const rest = await query({ cursor: more, filter, limit: end - from.length, order: "asc", range: bound });
        from.push(...rest.data);
        nextCursor = rest.has_more ? (rest.next_cursor ?? null) : null;
      } else {
        nextCursor = null;
      }
    } else if (from.length === end) {
      nextCursor = last.has_more ? (last.next_cursor ?? null) : null;
    } else {
      const boundary = boundaries.filter((item) => item.at <= end).at(-1);
      if (boundary?.at === end) {
        nextCursor = boundary.cursor;
      } else {
        const cut = await query({ ...(boundary ? { cursor: boundary.cursor } : {}), filter, limit: end - (boundary?.at ?? 0), order: "asc", range: bound });
        from.length = boundary?.at ?? 0;
        from.push(...cut.data);
        nextCursor = cut.has_more ? (cut.next_cursor ?? null) : null;
      }
    }
    // Records can move between the reads: a message read before the boundary may have been re-sorted into the tail.
    // Show each once, the first time it is read, and show the opened message only if it is on the page.
    const seen = new Set<string>();
    const records = [...earlier, ...from.slice(start, end)].filter((record) => !seen.has(record.id) && seen.add(record.id));
    if (!seen.has(args.around.id)) {
      return { bound: null, earlierId: null, far: false, found: false, nextCursor: null, records: [] };
    }
    const earlierExists = before ? before.has_more === true || (before.has_more === undefined && earlier.length === wanted) : true;
    return {
      bound: orderValue,
      earlierId: earlierExists ? (records[0]?.id ?? null) : null,
      far: false,
      found: true,
      nextCursor,
      records,
    };
  }

  // A cursor belongs to the query that issued it: after a window around one child, the same bound applies,
  // the one the window carried, not one worked out again from a record that may have changed since.
  const range = args.cursor && args.bound ? { [edge.orderField]: { gte: args.bound } } : undefined;
  const page = await query({ cursor: args.cursor, filter, limit: size, order: "asc", ...(range ? { range } : {}) });
  return {
    bound: range ? (args.bound ?? null) : null,
    earlierId: args.cursor ? (page.data[0]?.id ?? null) : null,
    far: false,
    found: true,
    nextCursor: page.has_more ? (page.next_cursor ?? null) : null,
    records: page.data,
  };
}
