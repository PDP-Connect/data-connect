// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Presentation only; these declarations never change record access. */
export type FeedRole = "row" | "part" | "facet" | "account";

export interface FeedStream {
  cursor_field?: unknown;
  display?: { feed_role?: unknown };
  name: string;
  parent_streams?: unknown;
  query?: { expand?: Array<{ name: string }> };
  relationships?: Array<{ cardinality?: unknown; foreign_key?: unknown; name: string; stream?: string }>;
  schema?: { properties?: Record<string, unknown> };
}

export function parseFeedRole(value: unknown): FeedRole | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "row" || value === "part" || value === "facet" || value === "account") {
    return value;
  }
  throw new Error("display.feed_role must be row, part, facet or account");
}

export function streamFeedRole(stream: FeedStream, streams: readonly FeedStream[] = []): FeedRole {
  const explicit = parseFeedRole(stream.display?.feed_role);
  if (explicit) {
    return explicit;
  }
  const parents = declaredParents([...streams, stream]);
  const ancestors = (name: string): Set<string> => {
    const seen = new Set<string>();
    const pending = [name];
    while (pending.length) {
      const current = pending.pop();
      if (current === undefined || seen.has(current)) {
        continue;
      }
      seen.add(current);
      pending.push(...(parents.get(current) ?? []));
    }
    return seen;
  };
  // A cycle alone has no containing record. An ancestor outside it supplies one.
  for (const parent of ancestors(stream.name)) {
    if (parent !== stream.name && !ancestors(parent).has(stream.name)) {
      return "part";
    }
  }
  return "row";
}

/** Normalize both declaration forms into child-to-parent edges. */
function declaredParents(streams: readonly FeedStream[]): Map<string, Set<string>> {
  const parents = new Map<string, Set<string>>();
  for (const item of streams) {
    const declared = parents.get(item.name) ?? new Set<string>();
    for (const name of Array.isArray(item.parent_streams) ? item.parent_streams : []) {
      if (typeof name === "string" && name !== item.name) {
        declared.add(name);
      }
    }
    parents.set(item.name, declared);
    for (const expand of item.query?.expand ?? []) {
      const target = item.relationships?.find((relation) => relation.name === expand.name)?.stream;
      if (target && target !== item.name) {
        const childParents = parents.get(target) ?? new Set<string>();
        childParents.add(item.name);
        parents.set(target, childParents);
      }
    }
  }
  return parents;
}

/** A parent stream a stream declares itself to belong to, and the stream's own field that names the parent record. */
export interface BelongsTo {
  foreignKey: string;
  parent: string;
}

function hasField(stream: FeedStream | undefined, field: string): boolean {
  return stream?.schema?.properties !== undefined && Object.hasOwn(stream.schema.properties, field);
}

/**
 * The parents a stream belongs to, read from its declared `has_one` relationships. A relationship
 * says which side owns the key only through the schemas: when the key is a field of this stream and
 * not of the target, the target is the parent; when only the target has it, the target is a child
 * (Gmail messages declare their bodies this way). A key on both sides, or a target the manifest
 * does not declare, says nothing and yields no parent.
 */
export function streamBelongsTo(stream: FeedStream, streams: readonly FeedStream[] = []): BelongsTo[] {
  const parents: BelongsTo[] = [];
  for (const relation of stream.relationships ?? []) {
    const key = relation.foreign_key;
    const target = streams.find((candidate) => candidate.name === relation.stream);
    if (relation.cardinality !== "has_one" || typeof key !== "string" || !target || target.name === stream.name) {
      continue;
    }
    if (hasField(stream, key) && !hasField(target, key)) {
      parents.push({ foreignKey: key, parent: target.name });
    }
  }
  return parents;
}

/** Where an untitled record may borrow its name: the first record of a child stream that names it. */
export interface ChildTitleSource {
  foreignKey: string;
  orderField?: string;
  stream: string;
  titleField: string;
}

function declaredTitleField(stream: FeedStream | undefined): string | undefined {
  for (const [name, schema] of Object.entries(stream?.schema?.properties ?? {})) {
    if ((schema as { x_pdpp_role?: unknown } | null)?.x_pdpp_role === "primary-title") {
      return name;
    }
  }
  return undefined;
}

/**
 * For a stream that declares a title of its own, the first child stream (in manifest order) that
 * declares a title and belongs to it. A record of the stream whose own title is empty is named
 * from that child's earliest record. Nothing is returned when either side declares no title.
 */
export function streamTitleFromChild(
  stream: FeedStream,
  streams: readonly FeedStream[] = []
): ChildTitleSource | undefined {
  if (!declaredTitleField(stream)) {
    return undefined;
  }
  for (const child of streams) {
    const link = streamBelongsTo(child, streams).find((parent) => parent.parent === stream.name);
    const titleField = declaredTitleField(child);
    if (link && titleField) {
      return {
        foreignKey: link.foreignKey,
        ...(typeof child.cursor_field === "string" ? { orderField: child.cursor_field } : {}),
        stream: child.name,
        titleField,
      };
    }
  }
  return undefined;
}

/**
 * The role for a list of file references. Declared on a field, it means "this record has content even
 * with no text": a message that is only attachments is still a message.
 */
export const ATTACHMENTS_ROLE = "attachments";

/**
 * A field that lists attachments, and the key inside each item that names the file: the property of
 * the list's item schema that declares the role "primary-title". Absent for a list of bare ids.
 */
export interface AttachmentField {
  field: string;
  nameKey?: string;
}

/** Text, or text that may be null: `"string"` or `["string", "null"]` in either order. */
function isTextType(type: unknown): boolean {
  if (type === "string") {
    return true;
  }
  return Array.isArray(type) && type.length === 2 && type.includes("string") && type.includes("null");
}

/**
 * The property of a list's item schema that names the file: the one string property declaring role
 * "primary-title". With none, two, one that is not text, or any other role on an item property, the items
 * declare no name (the manifest validator refuses those shapes), and the files are counted.
 */
function attachmentNameKey(items: unknown): string | undefined {
  const properties = (items as { properties?: Record<string, unknown> } | null | undefined)?.properties;
  const roled = Object.entries(properties ?? {}).filter(
    ([, itemSchema]) => (itemSchema as { x_pdpp_role?: unknown } | null)?.x_pdpp_role !== undefined
  );
  const [only] = roled;
  if (roled.length !== 1 || !only) {
    return undefined;
  }
  const [name, schema] = only;
  const declared = schema as { type?: unknown; x_pdpp_role?: unknown };
  return declared.x_pdpp_role === "primary-title" && isTextType(declared.type) ? name : undefined;
}

/** The attachments fields among a stream's schema properties (a manifest's, or a read contract's per-field schemas). */
export function attachmentFields(properties: Record<string, unknown> | undefined): AttachmentField[] {
  const fields: AttachmentField[] = [];
  for (const [field, schema] of Object.entries(properties ?? {})) {
    const declared = (schema ?? {}) as Record<string, unknown>;
    if (declared.x_pdpp_role === ATTACHMENTS_ROLE) {
      const nameKey = attachmentNameKey(declared.items);
      fields.push(nameKey ? { field, nameKey } : { field });
    }
  }
  return fields;
}

/**
 * The fields that make up what a record itself says: a declared title, secondary text or amount, a
 * blob (a declared blob type or blob projection), and an attachments list. Read from declarations
 * only; a list that merely looks like attachments by its name or by a relationship says nothing.
 */
export function streamContentFields(stream: FeedStream): string[] {
  const fields: string[] = [];
  for (const [name, schema] of Object.entries(stream.schema?.properties ?? {})) {
    const declared = (schema ?? {}) as Record<string, unknown>;
    const role = declared.x_pdpp_role;
    if (
      role === "primary-title" ||
      role === "secondary" ||
      role === "amount" ||
      role === ATTACHMENTS_ROLE ||
      String(declared.x_pdpp_type).toLowerCase() === "blob" ||
      Object.keys(declared).some((key) => key.startsWith("x_pdpp_blob"))
    ) {
      fields.push(name);
    }
  }
  return fields;
}
