// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ATTACHMENTS_ROLE, parseFieldRole } from "./declared-field-roles.ts";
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
      (field.x_pdpp_role === ATTACHMENTS_ROLE && field.type === "array") ||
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

/** A child-declared relationship has no expansion name on its parent. */
interface ReadableChildRelationship {
  readonly name: string | null;
  readonly stream: string;
  readonly foreignKey: string;
}

function relationships(stream: Record<string, unknown>): readonly Record<string, unknown>[] {
  return Array.isArray(stream.relationships) ? stream.relationships.map(object) : [];
}

function readableForeignKey(child: unknown, foreignKey: string): boolean {
  return Object.hasOwn(object(object(object(child).schema).properties), foreignKey) &&
    ownRecordContentFields(child).length > 0;
}

/**
 * A readable child carries the foreign key and has content fields of its own.
 * Either the parent names a child stream or the child declares a has_one link
 * to the parent. A self-reference cannot supply children for this rule.
 */
export function readableChildRelationships(stream: unknown, streams: readonly unknown[]): readonly ReadableChildRelationship[] {
  const parent = object(stream);
  const parentName = parent.name;
  const found: ReadableChildRelationship[] = [];
  for (const relation of relationships(parent)) {
    const { stream: targetName, foreign_key: foreignKey } = relation;
    if (typeof targetName !== "string" || typeof foreignKey !== "string" || targetName === parentName) continue;
    const target = streams.find((candidate) => object(candidate).name === targetName);
    if (!readableForeignKey(target, foreignKey)) continue;
    found.push({ foreignKey, name: typeof relation.name === "string" ? relation.name : targetName, stream: targetName });
  }
  if (typeof parentName !== "string") return found;
  for (const child of streams.map(object)) {
    const childName = child.name;
    if (typeof childName !== "string" || childName === parentName) continue;
    for (const relation of relationships(child)) {
      const foreignKey = relation.foreign_key;
      if (relation.cardinality !== "has_one" || relation.stream !== parentName || typeof foreignKey !== "string") continue;
      if (!readableForeignKey(child, foreignKey) || found.some((edge) => edge.stream === childName && edge.foreignKey === foreignKey)) continue;
      found.push({ foreignKey, name: null, stream: childName });
    }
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

function hasActor(stream: unknown): boolean {
  return Object.values(object(object(object(stream).schema).properties)).some((field) => parseFieldRole(object(field).x_pdpp_role) === "actor");
}

/**
 * The fields that decide whether a list may say "No text" about a record. A session or conversation has no author
 * while its children have one: it is a header for them, and a missing title says nothing about its text. A message
 * stays judged by its own fields even when it can carry files.
 */
export function judgedRecordTextFields(stream: unknown, streams: readonly unknown[]): readonly string[] {
  const header = !hasActor(stream) && readableChildRelationships(stream, streams).some((edge) =>
    hasActor(streams.find((candidate) => object(candidate).name === edge.stream)));
  return header ? [] : ownRecordContentFields(stream);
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

/** Whether the record has a value in any field it is judged by; undefined when its stream has none. */
export function hasOwnRecordContent(stream: unknown, streams: readonly unknown[], data: Record<string, unknown>): boolean | undefined {
  const fields = judgedRecordTextFields(stream, streams);
  if (fields.length === 0) return undefined;
  return fields.some((field) => Object.hasOwn(data, field) && hasRecordContentValue(data[field]));
}
