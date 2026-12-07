// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseFieldRole } from "./declared-field-roles.ts";
import { isMonetaryDeclaredType } from "./record-format.ts";

// Same set as String.prototype.trim. The SQL backends use it explicitly too.
export const RECORD_TEXT_SPACE = "\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The declaration is the sole source of content membership. No declaration means unknown, not textless. */
export function declaredRecordContentFields(stream: unknown): readonly string[] {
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

/** Numbers (including zero), true, and nonempty containers convey information. */
export function hasRecordContentValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return value;
  return value !== null && typeof value === "object" && Object.keys(value).length > 0;
}

export function isContentlessRecord(stream: unknown, data: Record<string, unknown>): boolean {
  const fields = declaredRecordContentFields(stream);
  return fields.length > 0 && fields.every((field) => {
    const value = Object.hasOwn(data, field) ? data[field] : undefined;
    return !hasRecordContentValue(value);
  });
}
