// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

type JsonRecord = Record<string, unknown>;

/** Names purpose and retention terms taken from the request itself; this server keeps no standing terms for an app. */
export const REQUEST_TERMS_ID = "urn:pdpp:recipient-terms:selection-request";

function record(value: unknown): JsonRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null ? value as JsonRecord : undefined;
}

function pick(value: JsonRecord, keys: readonly string[]): JsonRecord {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}

/**
 * Project only the reviewed evidence. The caller must first establish ownership
 * of the grant and its retained pending-consent row in the same person scope;
 * for a batch, sourceIndex must be established from the persisted package
 * membership (never a request parameter or current client declaration).
 * This helper performs no lookup and is deliberately not a route.
 */
export function projectGrantConsentEvidence(input: {
  raw: unknown;
  subjectId: string;
  revision: string;
  sourceIndex?: number;
}): JsonRecord | null {
  let parsed: unknown = input.raw;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  const review = record(parsed);
  if (!review || record(review.subject)?.id !== input.subjectId || !input.revision) return null;
  let selected = review;
  if (review.version === "reference.batch-approval-review.v1") {
    if (input.sourceIndex === undefined || !Array.isArray(review.approved_source_indexes) ||
        !review.approved_source_indexes.includes(input.sourceIndex) || !Array.isArray(review.sources)) return null;
    const matches = review.sources.map(record).filter(source => source?.index === input.sourceIndex);
    if (matches.length !== 1 || !matches[0]) return null;
    selected = matches[0];
  } else if (review.version !== "reference.approval-review.v1" || input.sourceIndex !== undefined) {
    return null;
  }

  const evidence: JsonRecord = { review_digest: input.revision };
  if (Array.isArray(selected.resolved_streams)) {
    evidence.streams = selected.resolved_streams.flatMap(value => {
      const stream = record(value);
      if (!stream) return [];
      const result = pick(stream, ["name", "fields", "instance_ids", "required_fields"]);
      const time = record(stream.time_constraint);
      if (time) result.time_window = pick(time, ["type", "since", "until"]);
      return [result];
    });
  }
  const claims = record(selected.client_claims);
  const client = record(review.client);
  const display = record(client?.client_display);
  const displayAnswer = display && Object.fromEntries(Object.entries(display).filter(([, value]) => value !== null && value !== undefined));
  const attribution = typeof display?.name === "string" && display.name.trim() ? display.name : client?.client_id;
  if (Array.isArray(claims?.commitments) && claims.commitments.length > 0 &&
      claims.commitments.every(value => typeof value === "string") && typeof attribution === "string") {
    evidence.client_claims = { commitments: [...claims.commitments], attributed_to: attribution };
  }
  // Who asked, as the review presented them.
  if (client) {
    evidence.displayed = {
      client: {
        ...pick(client, ["client_id"]),
        ...(displayAnswer && { display: displayAnswer }),
        ...(typeof display?.name === "string" && { display_name: display.name }),
      },
    };
  }
  // The recipient accepted these terms by sending the request, so the request is what names them (Core 1274). The
  // declaration revision is their version: the same request is read against exactly one revision.
  const declaration = record(selected.source_declaration);
  const source = record(selected.source);
  if (typeof source?.id === "string" && typeof declaration?.version === "string" && typeof declaration.digest === "string") {
    evidence.declaration = { source_id: source.id, version: declaration.version, digest: declaration.digest };
  }
  if (typeof declaration?.version === "string") {
    evidence.recipient_terms = {
      id: REQUEST_TERMS_ID,
      version: declaration.version,
      ...pick(selected, ["purpose_code", "purpose_description", "purpose_set_by", "retention"]),
    };
  }
  // The declaration text the owner saw, exactly as the review bound it. A review saved before the server recorded it
  // has none; do not backfill it from a current declaration or registration.
  for (const member of ["display_values", "earlier_display_values"]) {
    const rows = selected[member];
    if (Array.isArray(rows)) {
      evidence[member] = rows.flatMap(value => {
        const row = record(value);
        return row ? [pick(row, ["id", "language", "value"])] : [];
      });
    }
  }
  return evidence;
}
