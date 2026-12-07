// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Presentation only; these declarations never change record access. */
export type FeedRole = "row" | "part" | "facet" | "account";

export interface FeedStream {
  cursor_field?: unknown;
  display?: { feed_role?: unknown; label?: string };
  name: string;
  parent_streams?: unknown;
  query?: { expand?: Array<{ name: string }> };
  relationships?: Array<{ cardinality?: unknown; foreign_key?: unknown; name: string; stream?: string }>;
  schema?: { properties?: Record<string, unknown> };
  /** What one record of the stream is called ("Your exported photo or video"). Top-level, beside `display`. */
  singular_label?: string;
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

/** Validate the optional authored singular label without changing its words. */
export function parseStreamSingularLabel(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("singular_label must be a non-empty string");
  }
  return value;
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
