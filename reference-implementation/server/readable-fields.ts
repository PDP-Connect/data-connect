// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The field names a caller may read on a stream, and the sentence that tells a
 * caller who named a wrong field which names are right.
 *
 * One source for the names: the list `GET /v1/schema` prints as
 * `field_capabilities` (see `buildStreamMetadataEntry`). A caller with a grant
 * sees the grant's fields; the owner sees the stream's declared fields. An
 * error never lists a name the schema tool would not.
 */

const MAX_LISTED_FIELDS = 40;

interface GrantFields {
  readonly fields?: unknown;
}

/** A manifest stream in any of the shapes the server passes around; only `schema.properties` is read. */
type DeclaredFields = object;

/** The string field names a grant stream carries. */
export function grantFieldNames(streamGrant: GrantFields): string[] {
  return Array.isArray(streamGrant.fields)
    ? streamGrant.fields.filter((field): field is string => typeof field === "string")
    : [];
}

/** A client without a matching stream grant has no readable field names. */
export function clientReadableFieldNames(streamGrant: GrantFields | null | undefined): string[] {
  return streamGrant ? grantFieldNames(streamGrant) : [];
}

/** The names the schema tool lists for this caller: grant fields, or the declared fields for the owner. */
export function readableFieldNames(
  manifestStream: DeclaredFields | null | undefined,
  streamGrant: GrantFields | null | undefined
): string[] {
  if (streamGrant) {
    return grantFieldNames(streamGrant);
  }
  const schema = (manifestStream as { schema?: unknown } | null | undefined)?.schema as
    | { properties?: Record<string, unknown> }
    | null
    | undefined;
  return Object.keys(schema?.properties ?? {});
}

/** The names a read may return: its effective projection, or every declared field when the projection is open. */
export function readableFieldNamesOfScope(
  effectiveFields: readonly string[] | null | undefined,
  manifestStream: DeclaredFields | null | undefined
): string[] {
  return Array.isArray(effectiveFields) ? [...effectiveFields] : readableFieldNames(manifestStream, null);
}

/** The sentence added to an error that names a wrong field. Empty when there are no readable names to list. */
export function readableFieldsHint(readable: readonly string[]): string {
  if (readable.length === 0) {
    return "";
  }
  const shown = readable.slice(0, MAX_LISTED_FIELDS).join(", ");
  const more =
    readable.length > MAX_LISTED_FIELDS ? ` and ${readable.length - MAX_LISTED_FIELDS} more; call schema` : "";
  return ` This stream's readable fields: ${shown}${more}. Use only these names, spelled exactly as printed after "fields=" in the schema result; parameter names such as sort, expand or limit are not fields.`;
}

/** `Unknown field: a, b.` plus the readable names. */
export function unknownFieldMessage(unknown: readonly string[], readable: readonly string[]): string {
  return `Unknown field: ${unknown.join(", ")}.${readableFieldsHint(readable)}`;
}

/** A generic refusal plus only the names the client may read. */
export function fieldsNotInGrantMessage(readable: readonly string[]): string {
  return `Fields are not in this grant.${readableFieldsHint(readable)}`;
}

/**
 * Core "Effective projection": a client `fields` request that names anything outside the grant is refused whole with
 * 403 `field_not_granted`, `param: fields`, and a message that names exactly the requested names the grant lacks.
 * The comparison uses the request and the grant alone, so the answer is the same whether a name exists in the
 * stream's schema or was invented. Returns null for a request that is well formed and fully granted, and for a
 * request whose syntax is not a list of names (its own error is raised where the syntax is checked).
 */
export function ungrantedFieldsError(
  requested: unknown,
  granted: readonly string[]
): (Error & { code: string; param: string }) | null {
  const raw = Array.isArray(requested) ? requested : typeof requested === "string" ? [requested] : null;
  if (raw === null || !raw.every((item) => typeof item === "string")) {
    return null;
  }
  const names = raw
    .flatMap((item) => String(item).split(","))
    .map((item) => item.trim())
    .filter(Boolean);
  const allowed = new Set(granted);
  const denied = [...new Set(names.filter((name) => !allowed.has(name)))];
  if (denied.length === 0) {
    return null;
  }
  return Object.assign(new Error(`Fields are not in this grant: ${denied.join(", ")}.`), {
    code: "field_not_granted",
    param: "fields",
  });
}
