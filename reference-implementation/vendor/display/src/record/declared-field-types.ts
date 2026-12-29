// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A read-only map of field wire keys to their declared presentation types.
 * This is presentation metadata only.
 */
export type DeclaredFieldTypes = Readonly<Record<string, string | { type: string; currency?: string | undefined; currencyField?: string | undefined }>>;

/** Make the scalar type of a nullable date union explicit without dropping its constraints.
 * Mixed formats and unions with other value types have no single spelling for a range bound.
 */
export function nullableTimeField(schema: unknown) {
  if (!schema || typeof schema !== "object" || !("anyOf" in schema) || !Array.isArray(schema.anyOf)) return;
  if ("type" in schema || "format" in schema || schema.anyOf.length !== 2) return;
  const [a, b] = schema.anyOf;
  const field = a?.type === "null" ? b : b?.type === "null" ? a : undefined;
  if (field?.type !== "string" || (field.format !== "date" && field.format !== "date-time")) return;
  return { ...schema, format: field.format as "date" | "date-time", type: ["string", "null"] };
}
