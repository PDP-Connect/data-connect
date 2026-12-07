// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseFieldRole } from "./declared-field-roles.ts";
import { isMonetaryDeclaredType } from "./record-format.ts";

// Same set as String.prototype.trim. The SQL backends use it explicitly too.
export const RECORD_TEXT_SPACE = "\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The stream's own content fields, ignoring its relationships. */
export function ownRecordContentFields(stream: unknown): readonly string[] {
  const properties = Object.entries(object(object(object(stream).schema).properties));
  const content = new Set(properties.flatMap(([key, raw]) => {
    const field = object(raw);
    const role = parseFieldRole(field.x_pdpp_role);
    return role === "primary-title" || role === "secondary" || role === "amount" ||
      isMonetaryDeclaredType(field.x_pdpp_type) ||
      (typeof field.contentMediaType === "string" && field.contentMediaType.trim() !== "") ? [key] : [];
  }));
  const textFields = new Set(content);
  for (const [key, raw] of properties) {
    const projection = object(raw).x_pdpp_blob_projects_field;
    if (typeof projection === "string" && textFields.has(projection)) {
      content.add(key);
    }
  }
  return [...content];
}

export interface ReadableChildRelationship {
  readonly cardinality: "has_one" | "has_many";
  /** The child stream's own content fields, in schema order. */
  readonly contentFields: readonly string[];
  readonly foreignKey: string;
  readonly name: string;
  readonly stream: string;
}

/**
 * The streams whose records are readable children of `stream`. A relationship names children only when its
 * foreign key is a property of the target stream (message_attachments.message_id); a foreign key on the
 * declaring stream is a link up to a parent (messages.conversation_id) and never counts. A target counts
 * when it declares at least one content field. Where both streams carry the key, the target counts: when
 * the app cannot prove a record has nothing to read, it is shown.
 */
export function readableChildRelationships(stream: unknown, streams: readonly unknown[]): readonly ReadableChildRelationship[] {
  const declaring = object(stream);
  const relationships = Array.isArray(declaring.relationships) ? declaring.relationships : [];
  const found: ReadableChildRelationship[] = [];
  for (const raw of relationships) {
    const relationship = object(raw);
    const targetName = relationship.stream;
    const foreignKey = relationship.foreign_key;
    if (typeof targetName !== "string" || typeof foreignKey !== "string" || targetName === declaring.name) continue;
    const target = streams.find((candidate) => object(candidate).name === targetName);
    if (!target || !Object.hasOwn(object(object(object(target).schema).properties), foreignKey)) continue;
    if (ownRecordContentFields(target).length === 0) continue;
    found.push({
      cardinality: relationship.cardinality === "has_one" ? "has_one" : "has_many",
      contentFields: ownRecordContentFields(target),
      foreignKey,
      name: typeof relationship.name === "string" ? relationship.name : targetName,
      stream: targetName,
    });
  }
  return found;
}

/**
 * The declaration is the sole source of content membership. No declaration means unknown, not textless, and a
 * stream with readable children has no content filter at all: its record may be only a header for them.
 */
export function declaredRecordContentFields(stream: unknown, streams: readonly unknown[]): readonly string[] {
  return readableChildRelationships(stream, streams).length > 0 ? [] : ownRecordContentFields(stream);
}

/** Numbers (including zero), true, and nonempty containers convey information. */
export function hasRecordContentValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return value;
  return value !== null && typeof value === "object" && Object.keys(value).length > 0;
}

export function isContentlessRecord(stream: unknown, streams: readonly unknown[], data: Record<string, unknown>): boolean {
  const fields = declaredRecordContentFields(stream, streams);
  return fields.length > 0 && fields.every((field) => {
    const value = Object.hasOwn(data, field) ? data[field] : undefined;
    return !hasRecordContentValue(value);
  });
}

/** Whether the record has a value in any of its stream's own content fields; undefined when the stream declares none. */
export function hasOwnRecordContent(stream: unknown, data: Record<string, unknown>): boolean | undefined {
  const fields = ownRecordContentFields(stream);
  if (fields.length === 0) return undefined;
  return fields.some((field) => Object.hasOwn(data, field) && hasRecordContentValue(data[field]));
}
