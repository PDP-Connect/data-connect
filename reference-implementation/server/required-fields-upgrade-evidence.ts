// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { coreSchemaRequiredFields } from "./core-source-authorization.ts";
import { requireSourceDeclaration } from "./source-declaration.ts";
import { upgradeGrantRequiredFields } from "./required-fields-upgrade.ts";

export const GRANT_REQUIRED_FIELDS_MIGRATION_ID = "grant_required_fields_v1";
// Same authority constraints as queries/spine/get-issued-grant-declaration.sql.
export const GRANT_REQUIRED_FIELDS_ISSUANCE_SQL = `
  SELECT s.data_json FROM spine_events s JOIN grants g
    ON s.grant_id = g.grant_id AND s.subject_id = g.subject_id AND s.client_id = g.client_id
  WHERE g.grant_id = ? AND s.event_type = 'grant.issued' AND s.object_id = g.grant_id
    AND s.object_type = 'grant' AND s.status = 'succeeded'
  ORDER BY s.occurred_at, s.recorded_at LIMIT 1`;

export const GRANT_REQUIRED_FIELDS_EVIDENCE_SQL = `
  SELECT pc.params_json, pc.approval_review_json,
         CASE WHEN pc.grant_id = g.grant_id THEN 1 ELSE 0 END AS direct_review,
         CASE WHEN p.package_id IS NOT NULL THEN m.source_json ELSE NULL END AS member_source_json
  FROM grants g
  LEFT JOIN grant_package_members m ON m.grant_id = g.grant_id
  LEFT JOIN grant_packages p ON p.package_id = m.package_id
    AND p.subject_id = g.subject_id AND p.client_id = g.client_id
  JOIN pending_consents pc ON pc.subject_id = g.subject_id
    AND (pc.grant_id = g.grant_id OR pc.grant_id = p.package_id)
    AND pc.status = 'approved' AND pc.approved_at IS NOT NULL
  WHERE g.grant_id = ?
  LIMIT 2`;

export interface GrantRequiredFieldsEvidence {
  params_json: unknown;
  approval_review_json: unknown;
  direct_review: number;
  member_source_json: unknown;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function data(value: unknown): Record<string, unknown> | undefined {
  try { return object(typeof value === "string" ? JSON.parse(value) : value); } catch { return undefined; }
}

function canonical(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, child: unknown) => {
    const row = object(child);
    return row ? Object.fromEntries(Object.keys(row).sort().map((key) => [key, row[key]])) : child;
  });
}

type FieldsFor = (streamName: string) => readonly string[] | undefined;

/** The authority is the approved consent's retained declaration, never a live source or current revision. */
export function retainedFieldsFor(
  grantText: string,
  evidence: readonly GrantRequiredFieldsEvidence[],
  issueData?: unknown,
): FieldsFor {
  const grant = data(grantText);
  const issued = object(data(issueData)?.source_declaration_snapshot);
  const proof = evidence.length === 1 ? evidence[0] : undefined;
  const params = data(proof?.params_json);
  let request = params;
  if (!issued && proof && proof.direct_review !== 1) {
    const review = data(proof.approval_review_json);
    const member = data(proof.member_source_json);
    const indexes = review?.approved_source_indexes;
    const sources = review?.sources;
    const entries = params?.entries;
    if (!member || !Array.isArray(indexes) || !Array.isArray(sources) || !Array.isArray(entries)) return () => undefined;
    const identity = canonical(member);
    const matches = sources.map(object).filter((candidate) =>
      typeof candidate?.index === "number" && indexes.includes(candidate.index) && canonical(candidate.source) === identity);
    const index = matches.length === 1 ? matches[0]?.index : undefined;
    request = typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? object(entries[index]) : undefined;
  }
  const snapshot = issued ?? object(request?.source_declaration_snapshot);
  const source = object(grant?.source);
  const retainedSource = object(snapshot?.source);
  const version = object(grant?.source_declaration)?.version;
  if (!snapshot || snapshot.snapshot_version !== "reference.source-declaration-snapshot.v1" ||
      typeof source?.id !== "string" || typeof version !== "string" ||
      retainedSource?.id !== source.id || retainedSource?.kind !== source.kind || snapshot.declaration_version !== version) {
    return () => undefined;
  }
  try {
    const declaration = requireSourceDeclaration(snapshot.declaration);
    if (declaration.source.id !== source.id || declaration.source.kind !== source.kind ||
        declaration.declaration_version !== version) return () => undefined;
    const byName = new Map(declaration.streams.map((stream) => [stream.name, coreSchemaRequiredFields(stream)]));
    return (name) => byName.get(name);
  } catch {
    return () => undefined;
  }
}

/** Only edit a replay copy of this exact grant. Partial or unrelated cached envelopes stay untouched. */
export function upgradeGrantReplayCopy(text: string | null, grantId: string, requiredFor: FieldsFor): string | undefined {
  return text !== null && data(text)?.grant_id === grantId ? upgradeGrantRequiredFields(text, requiredFor) : undefined;
}

/** A stored token response wraps a grant; its other fields and their original bytes do not change. */
export function upgradeGrantReplayResponse(text: string | null, grantId: string, requiredFor: FieldsFor): string | undefined {
  if (text === null || object(data(text)?.grant)?.grant_id !== grantId) return undefined;
  let depth = 0;
  let nextIsGrant = false;
  let start: number | undefined;
  let end: number | undefined;
  for (const token of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/gu)) {
    const at = token.index;
    if (at === undefined) return undefined;
    const char = token[0];
    if (char[0] === '"') {
      nextIsGrant = depth === 1 && JSON.parse(char) === "grant" && /^\s*:/u.test(text.slice(at + char.length));
    } else if (char === "{" || char === "[") {
      if (char === "{" && depth === 1 && nextIsGrant) {
        if (start !== undefined) return undefined;
        start = at;
      }
      nextIsGrant = false;
      depth += 1;
    } else if (char === "}" || char === "]") {
      if (depth === 2 && start !== undefined && end === undefined) end = at + 1;
      depth -= 1;
    } else if (char === ",") {
      nextIsGrant = false;
    }
  }
  if (start === undefined || end === undefined) return undefined;
  const upgraded = upgradeGrantReplayCopy(text.slice(start, end), grantId, requiredFor);
  return upgraded === undefined ? undefined : text.slice(0, start) + upgraded + text.slice(end);
}
