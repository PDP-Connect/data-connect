// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which of a record's other fields a person reads on the page, by the kind of value and what the
 * manifest declares about it. No field or connector is named here.
 *
 *   technical  an identifier, a structured value (an object, JSON, or a list that holds objects) or, where
 *              `leftoverIsTechnical`, a field the manifest gives no plain label: left to the technical details
 *              page, where every raw value is.
 *   yes-no     a true/false value: read as "Yes" or "No", its label without a leading "Is".
 *   plain      a date, a list of plain values, or a plain value the manifest labels: read as it is.
 *
 * An identifier is decided by declaration, never by the shape of a value: the stream's primary key,
 * the foreign key of a declared relationship, or a schema format of uuid.
 *
 * `leftoverIsTechnical` is for a page whose content is read elsewhere on it (a conversation), so a field
 * nobody labelled is a leftover. On a page whose fields are the content it is off: no shipped manifest
 * labels a field with a `title` (none of 3,506), so the rule would empty every such page.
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
  leftoverIsTechnical: boolean;
}): FieldPlacement {
  const { name, value, schema } = field;
  if (typeof value === "boolean") return "yes-no";
  if (typeof value === "object" && value !== null && !isPlainList(value)) return "technical";
  if (looksLikeCodeValue(name, value)) return "technical";
  const format = declared(schema, "format");
  if (field.identifiers.has(name) || format === "uuid") return "technical";
  const media = declared(schema, "contentMediaType");
  if (typeof media === "string" && /json/i.test(media)) return "technical";
  if (typeof value === "string" && (format === "date-time" || format === "date" || field.role === "event-time")) return "plain";
  return field.label || !field.leftoverIsTechnical ? "plain" : "technical";
}

/** A list of strings and numbers (labels, tags, names) reads as it is; a list holding objects does not. */
function isPlainList(value: object): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string" || typeof item === "number");
}

/**
 * A value that reads as a machine code rather than a plain fact: an ALL_CAPS_WITH_UNDERSCORES enum
 * token, a single camelCase/PascalCase token, a long hex or base64-like hash, or a number in a field
 * named for a machine counter (`rtime*`) or a hash (`*_hash`, `*Hash`). Such values belong in the
 * technical details, however the manifest labels them.
 */
export function looksLikeCodeValue(name: string, value: unknown): boolean {
  if (typeof value === "number") return /(^|_)rtime/i.test(name) || /hash$/i.test(name);
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text || /\s/.test(text)) return false;
  if (/^[A-Z0-9]+_[A-Z0-9]+(?:_[A-Z0-9]+)*$/.test(text)) return true; // PAYMENT_RECEIPTED
  if (/^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(text)) return true; // creditCard
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+$/.test(text)) return true; // CreditCard
  if (text.length >= 24 && /^[0-9a-f]+$/i.test(text)) return true; // a hex hash
  return text.length >= 24 && /^[A-Za-z0-9+/]+={0,2}$/.test(text); // a base64-like hash
}

export const yesNo = (value: boolean): string => (value ? "Yes" : "No");

/** "Is archived" reads "Archived": the answer is the Yes or No beside it. */
export function yesNoLabel(label: string): string {
  const rest = label.replace(/^is\s+/i, "");
  return rest === label || !rest ? label : rest.charAt(0).toUpperCase() + rest.slice(1);
}
