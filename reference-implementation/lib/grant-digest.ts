// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The check value of a stored grant (Core "Grant integrity": a grant is tamper-sensitive).
 *
 * `grants.grant_digest` is written with the grant and read back with it, so a stored grant that was damaged or edited on
 * its own is refused instead of served. It is not a signature: whoever can write the database can write both columns.
 *
 * Rule for a writer that changes `grant_json`: set `grant_digest` to NULL in the same statement, then call
 * `fillGrantDigests` of the backend in the same transaction. NULL means "not recorded yet" and is not checked; startup
 * fills what an older version left.
 */
import { createHash } from "node:crypto";

export const UNRECORDED_GRANTS_SQL = "SELECT grant_id, grant_json FROM grants WHERE grant_digest IS NULL";

// PostgreSQL's JSONB gives members back in its own order, so the digest is over members sorted by name.
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const members = value as Record<string, unknown>;
    return `{${Object.keys(members).sort().map((name) => `${JSON.stringify(name)}:${canonical(members[name])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The digest of a grant document, given as stored text or as a value. A value counts as it would be stored. */
export function grantDigest(stored: unknown): string {
  const document: unknown = JSON.parse(typeof stored === "string" ? stored : JSON.stringify(stored));
  return createHash("sha256").update(canonical(document)).digest("hex");
}

/** The digest for a row to be filled in; a document that is not JSON has none, and its reader refuses it already. */
export function grantDigestOrNull(stored: unknown): string | null {
  try {
    return grantDigest(stored);
  } catch {
    return null;
  }
}
