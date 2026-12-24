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
function reviewedConnectionId(entry: Record<string, unknown>, source: Record<string, unknown>): string | undefined {
  if (typeof source.connection_id === "string") return source.connection_id;
  // Older reviews retain the resolved accounts on their streams, not on the source.
  const streams = Array.isArray(entry.resolved_streams) ? entry.resolved_streams : [];
  const ids = new Set<string>();
  for (const value of streams) {
    const stream = object(value);
    if (!Array.isArray(stream?.instance_ids)) continue;
    for (const id of stream.instance_ids) if (typeof id === "string" && id) ids.add(id);
  }
  return ids.size === 1 ? ids.values().next().value : undefined;
}

/** Match private retained membership only. A bad stored index must never fall back. */
function sourceIndex(raw: unknown, memberSource: unknown): number | undefined {
  const review = object(json(raw));
  const source = object(json(memberSource));
  if (!review || !source || !Array.isArray(review.sources) || !Array.isArray(review.approved_source_indexes)) return undefined;
  if (typeof source.id !== "string" || (source.kind !== "connector" && source.kind !== "provider_native")) return undefined;
  const approved = review.approved_source_indexes;
  const matches = (value: unknown): number | undefined => {
    const entry = object(value);
    if (!entry || typeof entry.index !== "number" || !Number.isSafeInteger(entry.index) ||
        entry.index < 0 || !approved.includes(entry.index)) return undefined;
    const retained = object(entry.source);
    if (!retained || retained.id !== source.id || retained.kind !== source.kind) return undefined;
    const connectionId = reviewedConnectionId(entry, retained);
    if (connectionId !== undefined && connectionId !== source.connection_id) return undefined;
    return entry.index;
  };

  if (Object.hasOwn(source, "review_member_index")) {
    const index = source.review_member_index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= review.sources.length) {
      return undefined;
    }
    return matches(review.sources[index]);
  }

  const candidates = review.sources.map(matches).filter((index): index is number => index !== undefined);
  return candidates.length === 1 ? candidates[0] : undefined;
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
