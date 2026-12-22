// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { exec, referenceQueries } from "../../lib/db.ts";
import type { VerifiedLifecycleAssertion } from "../oauth-client-auth.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";

/** Call only after signature, client/issuer and assertion lifetime have been verified. */
export async function claimLifecycleClientAssertionJti(
  clientId: string,
  assertion: VerifiedLifecycleAssertion,
  nowSeconds: number,
): Promise<boolean> {
  if (!(Number.isSafeInteger(nowSeconds) && Number.isSafeInteger(assertion.validUntilSeconds)) ||
    assertion.validUntilSeconds <= nowSeconds) return false;
  const digest = createHash("sha256").update(assertion.jti).digest("hex");
  const query = referenceQueries.authGrantLifecycleClaimAssertionJti;
  const args = [clientId, digest, assertion.validUntilSeconds, nowSeconds];
  if (isPostgresStorageBackend()) {
    let position = 0;
    const sql = query.sql.replaceAll("?", () => `$${++position}`);
    const result = await postgresQuery(sql, args);
    return result.rowCount === 1;
  }
  return exec(query, args).changes === 1;
}
