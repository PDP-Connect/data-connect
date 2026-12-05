// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which of a record's other fields a person reads on the page, by the kind of value and what the
 * manifest declares about it. No field or connector is named here.
 *
 *   technical  an identifier, a structured value (object, array, JSON) or a field the manifest gives no
 *              plain label: left to the technical details page, where every raw value is.
 *   yes-no     a true/false value: read as "Yes" or "No", its label without a leading "Is".
 *   plain      a date, or a plain value the manifest labels: read as it is.
 *
 * An identifier is decided by declaration, never by the shape of a value: the stream's primary key,
 * the foreign key of a declared relationship, or a schema format of uuid.
 */
export type FieldPlacement = "technical" | "yes-no" | "plain";

type Stream = { primary_key?: unknown; relationships?: unknown } | null | undefined;

/** The field names a manifest declares to be identifiers: its primary key and its relationships' foreign keys. */
export function declaredIdentifiers(stream: Stream): ReadonlySet<string> {
  const names = new Set<string>();
  const key = stream?.primary_key;
  for (const name of Array.isArray(key) ? key : [key]) {
    if (typeof name === "string" && name) names.add(name);
  }
  if (Array.isArray(stream?.relationships)) {
    for (const relation of stream.relationships as { foreign_key?: unknown }[]) {
      if (typeof relation?.foreign_key === "string" && relation.foreign_key) names.add(relation.foreign_key);
    }
  }
  return names;
}

function declared(schema: unknown, key: string): unknown {
  return schema && typeof schema === "object" ? (schema as Record<string, unknown>)[key] : undefined;
}

export function fieldPlacement(field: {
  name: string;
  value: unknown;
  /** The manifest's schema for the field. */
  schema?: unknown;
  /** The declared presentation role, when there is one. */
  role?: string | undefined;
  /** The plain label the manifest declares, when it declares one. */
  label?: string | undefined;
  identifiers: ReadonlySet<string>;
}): FieldPlacement {
  const { name, value, schema } = field;
  if (typeof value === "boolean") return "yes-no";
  if (typeof value === "object" && value !== null) return "technical";
  const format = declared(schema, "format");
  if (field.identifiers.has(name) || format === "uuid") return "technical";
  const media = declared(schema, "contentMediaType");
  if (typeof media === "string" && /json/i.test(media)) return "technical";
  if (typeof value === "string" && (format === "date-time" || format === "date" || field.role === "event-time")) return "plain";
  return field.label ? "plain" : "technical";
}

export const yesNo = (value: boolean): string => (value ? "Yes" : "No");

/** "Is archived" reads "Archived": the answer is the Yes or No beside it. */
export function yesNoLabel(label: string): string {
  const rest = label.replace(/^is\s+/i, "");
  return rest === label || !rest ? label : rest.charAt(0).toUpperCase() + rest.slice(1);
}
