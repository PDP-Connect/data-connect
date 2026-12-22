// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getOne, referenceQueries } from "../../lib/db.ts";
import type { FrozenLifecycleRecoveryApproval } from "./lifecycle-recovery.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import type { ConsentUiRenderer } from "../routes/as-consent-ui-helpers.ts";

type StoredRecoveryRow = Record<
  "grantId" | "issuedAt" | "source" | "purposeCode" | "purposeDescription" |
  "storedId" | "storedOwner" | "storedClient" | "storedIssuedAt", unknown
>;
type DisclosureGrant = FrozenLifecycleRecoveryApproval["grants"][number] & { readonly purposeDescription?: string };
export type LifecycleRecoveryReview = Omit<FrozenLifecycleRecoveryApproval, "grants"> & { readonly grants: readonly DisclosureGrant[] };

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** The caller must authenticate the owner. All requested identities are tested together; a mismatch is deliberately unspecific. */
export async function readLifecycleRecoveryReview(
  scope: PersonScope,
  clientId: string,
  grantIds: readonly string[],
): Promise<LifecycleRecoveryReview | undefined> {
  const { personId } = requirePersonScope(scope);
  if (!text(clientId) || grantIds.length === 0 || !grantIds.every(text) || new Set(grantIds).size !== grantIds.length) return undefined;
  let rows: readonly StoredRecoveryRow[];
  if (isPostgresStorageBackend()) {
    rows = (await postgresQuery<StoredRecoveryRow>(
      `SELECT grant_id AS "grantId", issued_at AS "issuedAt", grant_json #>> '{source,id}' AS "source",
          grant_json->>'purpose_code' AS "purposeCode", grant_json->>'purpose_description' AS "purposeDescription",
          grant_json->>'grant_id' AS "storedId", grant_json #>> '{subject,id}' AS "storedOwner",
          grant_json #>> '{client,client_id}' AS "storedClient", grant_json->>'issued_at' AS "storedIssuedAt"
        FROM grants WHERE subject_id = $1 AND client_id = $2 AND grant_id = ANY($3::text[])`,
      [personId, clientId, [...grantIds]]
    )).rows;
  } else {
    const held = getOne<{ rows_json: string }>(referenceQueries.authGrantLifecycleRecoveryReview, [personId, clientId, JSON.stringify(grantIds)]);
    rows = held ? JSON.parse(held.rows_json) as StoredRecoveryRow[] : [];
  }
  if (rows.length !== grantIds.length) return undefined;
  const byId = new Map(rows.map((row) => [row.grantId, row]));
  const grants: DisclosureGrant[] = [];
  for (const grantId of grantIds) {
    const r = byId.get(grantId);
    if (!r || r.storedId !== grantId || r.storedOwner !== personId || r.storedClient !== clientId ||
      !text(r.issuedAt) || r.storedIssuedAt !== r.issuedAt || !Number.isFinite(Date.parse(r.issuedAt)) ||
      !text(r.source) || !text(r.purposeCode)) return undefined;
    grants.push({
      grantId, source: r.source, purposeCode: r.purposeCode, issuedAt: r.issuedAt,
      ...(text(r.purposeDescription) && { purposeDescription: r.purposeDescription }),
    });
  }
  return { subjectId: personId, clientId, grants };
}

const RECOVERY_STATEMENT =
  "This lets the app look up whether the permissions below have ended, report that it erased the data, and send in an erasure request for them. It gives no read or processing authority: the app can't see or use any of your data through it.";

/** The same review for a caller that draws its own page. */
export function lifecycleRecoveryReviewJson(review: LifecycleRecoveryReview) {
  return {
    recovery: {
      client_id: review.clientId,
      grants: review.grants.map((grant) => ({
        client_id: review.clientId,
        grant_id: grant.grantId,
        issued_at: grant.issuedAt,
        purpose_code: grant.purposeCode,
        // Null, not absent, so a caller can read each member as one list across the grants.
        purpose_description: grant.purposeDescription ?? null,
        source_id: grant.source,
      })),
      statement: RECOVERY_STATEMENT,
    },
  };
}

/** Renders real disclosure only: it presents no approval button or action of its own. */
export function renderLifecycleRecoveryDisclosure(
  review: LifecycleRecoveryReview,
  ui: Pick<ConsentUiRenderer, "escapeHtml" | "renderPageIntro" | "renderSurface">,
): string {
  const e = (value: string) => ui.escapeHtml(value);
  const fact = (label: string, value: string) => `<dt>${label}</dt><dd><bdi>${e(value)}</bdi></dd>`;
  const grants = review.grants.map((grant) =>
    `<li data-lifecycle-recovery-grant><dl>${fact("Grant", grant.grantId)}${fact("Source", grant.source)}${fact("Purpose", grant.purposeDescription ?? grant.purposeCode)}<dt>Issued</dt><dd><time datetime="${e(grant.issuedAt)}">${e(grant.issuedAt)}</time></dd></dl></li>`
  );
  return ui.renderPageIntro({ eyebrow: "Grant lifecycle recovery", title: "Restore access to grant history" }) +
    ui.renderSurface({
      surface: "human",
      ariaLabel: "Grant lifecycle recovery",
      children: `<dl>${fact("Client", review.clientId)}</dl><p data-lifecycle-recovery-statement>${e(RECOVERY_STATEMENT)}</p><ul>${grants.join("")}</ul>`,
    });
}
