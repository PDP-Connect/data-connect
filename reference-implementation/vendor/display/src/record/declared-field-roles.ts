// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Declared presentation-ROLE seam (design.md §5.2, §5.3).
 *
 * TYPE (`field_capabilities[].type`: timestamp / currency / text / person / …)
 * says what a value IS. ROLE says which card SLOT a field fills: which `text`
 * field is the primary title vs the body, which timestamp is the event-time,
 * which field is the actor, which is the amount. TYPE never implies ROLE — two
 * `text` fields give no way to know which is the title — so a renderer that
 * promotes a field to a slot because of its type is guessing.
 *
 * This module is the CONSUMPTION SEAM, not the declaration source. It defines:
 *
 *   - `DeclaredFieldRoles` — a field-name → role map the renderer reads BEFORE
 *     any field-name heuristic, so a manifest-declared title/body/actor/amount
 *     wins by declaration.
 *   - `EMPTY_DECLARED_FIELD_ROLES` — the default a stream resolves to when it
 *     declares NO roles. The `x_pdpp_role` vocabulary is LIVE (review-approved
 *     2026-06-21): a manifest declares it via `schema.properties[field].x_pdpp_role`,
 *     the server surfaces it as `field_capabilities[].role`, and the assembler's
 *     `declaredRolesFromCapabilities` parses it (via `parseFieldRole`) into a
 *     `DeclaredFieldRoles` map. A stream with no declared roles resolves to this
 *     empty map, so the renderer falls to the honest generic key/value card for
 *     undeclared records. `parseFieldRole` validates the map: a typed card
 *     renders only from a declaration, never a field-name guess.
 *
 * It deliberately does NOT read any manifest surface or add any schema field —
 * it only types the read side of the contract so the rest of the presentation
 * layer is written against declared roles.
 */

export const ATTACHMENTS_ROLE = "attachments";

/** Canonical x_pdpp_role vocabulary. True denotes an existing card slot. */
export const VALID_FIELD_ROLES = Object.freeze({
  "primary-title": true, // The field that names or titles the record.
  secondary: true, // Supporting body or subtitle text.
  "event-time": true, // The timestamp of the event represented by the record.
  actor: true, // The person, service, or other party associated with the event.
  amount: true, // The amount shown by the monetary card, with the declared type governing formatting.
  media: false, // A field linking to record media, such as a product image URL.
  "blob-reference": false, // A stored blob ID, such as the blob backing a message attachment.
  [ATTACHMENTS_ROLE]: false, // An array of a record's attached files, shown as a list rather than a card slot.
  "reading-path": false, // A boolean marking a child as part of the parent's main reading order.
} as const);

export type DeclaredFieldRoleName = keyof typeof VALID_FIELD_ROLES;
export type FieldRole = {
  [Role in DeclaredFieldRoleName]: (typeof VALID_FIELD_ROLES)[Role] extends true ? Role : never;
}[DeclaredFieldRoleName];

/**
 * A map of field name → declared presentation role for a stream. Read-only and
 * presentation-only: a renderer consults it to place fields into card slots,
 * never to alter filter, grant, or retrieval semantics. Only fields the
 * manifest declares a role for appear here; everything else falls to the
 * generic key/value table.
 */
export type DeclaredFieldRoles = Readonly<Record<string, FieldRole>>;

/**
 * The default: no declared roles. Until the role-declaration vocabulary lands
 * AND a manifest declares roles, this is what every stream resolves to, so the
 * renderer takes the honest generic fallback path for undeclared records.
 */
export const EMPTY_DECLARED_FIELD_ROLES: DeclaredFieldRoles = Object.freeze({});

/**
 * The first field in `data` whose declared role matches `role`, in declared
 * order. Conflict resolution per design.md §5.2: when two fields declare the
 * same role, the declared (object key) order decides; if NONE is declared,
 * `undefined` (the caller does NOT guess a fallback from field names — that is
 * the whole point of the seam).
 */
export function fieldForRole(roles: DeclaredFieldRoles, role: FieldRole): string | undefined {
  for (const [name, declared] of Object.entries(roles)) {
    if (declared === role) {
      return name;
    }
  }
  // biome-ignore lint/complexity/noUselessUndefined: Explicit undefined is required by noImplicitReturns and documents the public absent-result contract.
  return undefined;
}

/** True when the map declares at least one role (i.e. typed slots are available). */
export function hasDeclaredRoles(roles: DeclaredFieldRoles | null | undefined): boolean {
  return roles !== null && roles !== undefined && Object.keys(roles).length > 0;
}

/**
 * Other field extensions are not roles. In particular:
 *   - `x_pdpp_actor_values` (on a field declaring `actor`): lists of the field's values by class, `self`
 *     (the owner), `service` (the data source), `other` (anyone else) and `step` (system or tool rows
 *     that are not shown by themselves). The console's reading view shows `self` as "You", `service` as
 *     the source's name, `other` as written, and folds `step` rows into "N steps not shown". Lists are
 *     non-empty arrays of non-empty strings and no value is in two lists; a malformed list is ignored.
 *     With no declaration no author is named.
 */

/**
 * Parse an existing card-slot role. Unknown names and known non-slot annotations
 * return null (the field then falls to the generic fallback, NOT a guess —
 * review constraint #2: unknown/absent roles degrade to the honest generic fallback,
 * never field-name guessing). Presentation-only; never affects retrieval semantics.
 */
export function parseFieldRole(raw: unknown): FieldRole | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return Object.hasOwn(VALID_FIELD_ROLES, trimmed) && VALID_FIELD_ROLES[trimmed as DeclaredFieldRoleName]
    ? (trimmed as FieldRole)
    : null;
}
