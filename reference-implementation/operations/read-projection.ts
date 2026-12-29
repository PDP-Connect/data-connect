// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export function normalizeProjectionFields(value: unknown): string[] | null {
  // biome-ignore lint/style/noNestedTernary: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const fields = raw
    .flatMap((entry) => String(entry).split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
  return fields.length > 0 ? [...new Set(fields)] : null;
}

/** A StreamGrant as the projection sees it: any object; `instance_ids` marks a resolved client grant. */
export type GrantStreamFloor = object;

/**
 * Core "Effective projection": for a client token the required field set R is the StreamGrant's `required_fields`,
 * frozen at issuance; the RS includes R in every client record projection and never derives it from a current
 * declaration. A grant stored before the member existed has no R: this function is the one place that decides what
 * such a grant reads as. It reads as it always did, which is nothing added for a client grant (it carries
 * `instance_ids`) and the current schema's required list for an owner read-grant (it does not). The owner of the
 * deployment decides whether those grants are refused, backfilled or kept (see the pull request).
 */
export function requiredFieldsOfGrantWithoutFloor(
  streamGrant: GrantStreamFloor | null | undefined,
  schemaRequired: readonly string[]
): readonly string[] {
  return streamGrant && Object.hasOwn(streamGrant, "instance_ids") ? [] : schemaRequired;
}

/** The required field set to add to a record projection for this StreamGrant (owner read-grants pass the schema). */
export function projectionRequiredFields(
  streamGrant: GrantStreamFloor | null | undefined,
  schemaRequired: readonly string[]
): readonly string[] {
  const frozen = (streamGrant as { required_fields?: unknown } | null | undefined)?.required_fields;
  if (Array.isArray(frozen)) {
    return frozen.filter((field): field is string => typeof field === "string");
  }
  return requiredFieldsOfGrantWithoutFloor(streamGrant, schemaRequired);
}

/**
 * Fields whose change makes a record eligible for a changes session, as opposed to the fields delivered.
 * A client (app) grant freezes its granted fields and `required_fields` at issuance, so a change in any of
 * them is reported even when the request asked for a subset; delivery still uses the requested projection.
 * An owner read-grant carries neither frozen set, so eligibility is the effective request projection, as
 * before. A client grant with no field list is unrestricted: eligibility is null (any field).
 */
export function changeEligibilityFields(
  streamGrant: GrantStreamFloor | null | undefined,
  deliveryFields: string[] | null
): string[] | null {
  if (!(streamGrant && Object.hasOwn(streamGrant, "instance_ids"))) {
    return deliveryFields;
  }
  const granted = (streamGrant as { fields?: unknown }).fields;
  if (!Array.isArray(granted)) {
    return null;
  }
  return [
    ...new Set([
      ...granted.filter((field): field is string => typeof field === "string"),
      ...projectionRequiredFields(streamGrant, []),
    ]),
  ];
}

/**
 * spec-core §8 `fields`: "Schema-required fields are always included." An owner read consults current serving
 * metadata, so the current schema's required list joins any sparse projection. A client read adds the grant's frozen
 * `required_fields`. A null projection (full read) stays null.
 */
export function withRequiredFields(
  fields: string[] | null,
  actorKind: "owner" | "client",
  schemaRequired: unknown,
  streamGrant?: GrantStreamFloor | null
): string[] | null {
  if (fields === null) {
    return fields;
  }
  const schema = Array.isArray(schemaRequired)
    ? schemaRequired.filter((field): field is string => typeof field === "string")
    : [];
  if (actorKind === "owner") {
    return [...new Set([...fields, ...schema])];
  }
  // A client read adds only the grant's frozen set; a grant without one adds nothing (the current schema is never used).
  return [...new Set([...fields, ...projectionRequiredFields(streamGrant, [])])];
}

export function projectRecordEnvelope<T extends Record<string, unknown>>(
  record: T,
  fields: readonly string[] | null | undefined
): T {
  if (!fields || fields.length === 0) {
    return record;
  }
  // spec-core §4 "Tombstones": a tombstone is the record envelope with
  // `deleted: true` and no `data`. Sparse fields select data fields, so a
  // tombstone has nothing to project and its envelope must stay whole.
  if (isTombstone(record)) {
    return record;
  }
  if (record.data && typeof record.data === "object" && !Array.isArray(record.data)) {
    return {
      ...record,
      data: projectRecordFields(record.data as Record<string, unknown>, fields),
    };
  }
  return projectRecordFields(record, fields) as T;
}

// Blob-ref decoration can leave an own `data: undefined` key on a tombstone,
// which JSON serialization drops; test the value, not key presence.
function isTombstone(record: Record<string, unknown>): boolean {
  return record.object === "record" && record.deleted === true && record.data === undefined;
}

/** Define own data properties even for field names such as __proto__ that have an inherited setter. */
export function projectRecordFields(source: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(source, field)).map((field) => [field, source[field]]));
}
