// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getMany, referenceQueries } from "../../lib/db.ts";
import { projectGrantConsentEvidence } from "../grant-consent-evidence.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";

type Row = {
  grant_id: string;
  approved_at: string | null;
  approval_review_revision: string | null;
  approval_review_json: unknown;
  direct_review: number;
  member_source_json: unknown;
};

export type GrantConsentRead =
  | { kind: "grant_not_found" }
  | { kind: "review_not_found" }
  | { kind: "review"; value: { object: "grant_consent"; grant_id: string; approved_at: string; evidence: Record<string, unknown> } };

function json(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function canonical(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, child) => {
    const row = object(child);
    return row ? Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])) : child;
  });
}

/** Exact retained membership identity only. Missing or ambiguous evidence is not re-created from a current grant. */
function sourceIndex(raw: unknown, memberSource: unknown): number | undefined {
  const review = object(json(raw));
  const source = object(json(memberSource));
  if (!review || !source || !Array.isArray(review.sources) || !Array.isArray(review.approved_source_indexes)) return undefined;
  const identity = canonical(source);
  const approved = review.approved_source_indexes;
  const matches = review.sources.map(object).filter(entry => {
    if (!entry || typeof entry.index !== "number" || !approved.includes(entry.index)) return false;
    const retained = object(entry.source);
    return retained !== null && canonical(retained) === identity;
  });
  return matches.length === 1 && typeof matches[0]?.index === "number" ? matches[0].index : undefined;
}

/**
 * The same owner constraint covers the grant, parent package, client and
 * retained pending row. A missing or ambiguous review does not fall back
 * to any mutable source. Revoked grants remain readable by their owner.
 */
export async function readOwnerGrantConsent(grantId: string, scope: PersonScope): Promise<GrantConsentRead> {
  const { personId } = requirePersonScope(scope);
  const query = referenceQueries.authGrantConsentEvidence;
  let rows: readonly Row[];
  if (isPostgresStorageBackend()) {
    let bind = 0;
    rows = (await postgresQuery<Row>(query.sql.replaceAll("?", () => `$${++bind}`), [grantId, personId, 3])).rows;
  } else {
    const page = getMany<Row>(query, [grantId, personId], { limit: 2 });
    if (page.truncated) return { kind: "review_not_found" };
    rows = page.rows;
  }
  if (!rows.length) return { kind: "grant_not_found" };
  // Multiple possible reviews are not proof of a single originally approved artifact.
  if (rows.length !== 1) return { kind: "review_not_found" };
  const row = rows[0]!;
  if (!row.approved_at || !row.approval_review_revision || !row.approval_review_json) return { kind: "review_not_found" };
  const member = row.direct_review === 1 ? undefined : sourceIndex(row.approval_review_json, row.member_source_json);
  if (row.direct_review !== 1 && member === undefined) return { kind: "review_not_found" };
  const evidence = projectGrantConsentEvidence({
    raw: row.approval_review_json, subjectId: personId, revision: row.approval_review_revision,
    ...(member === undefined ? {} : { sourceIndex: member }),
  });
  if (!evidence) return { kind: "review_not_found" };
  return { kind: "review", value: { object: "grant_consent", grant_id: row.grant_id, approved_at: row.approved_at, evidence } };
}
