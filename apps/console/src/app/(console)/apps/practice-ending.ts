// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalEndingTerms, approvalRetention } from "@pdpp/display";
import type { AccessEndingGrant, EndAccessResult } from "../lib/ref-client.ts";
import type { AppAccess } from "./app-access.ts";

/** What the server would list for a made-up app: everything it can read now. Its first client id holds it all. */
export function practiceEndingReview(app: Pick<AppAccess, "clientIds" | "name" | "sourceAccess">) {
  const terms = approvalEndingTerms(app.name, [approvalRetention(app.name, null)], null);
  const grants = app.sourceAccess.filter((source) => source.in_force).map((source, index): AccessEndingGrant => ({
    grant_id: `practice-${app.clientIds[0]}-${index}`,
    source_id: source.source.id,
    issued_at: source.first_issued_at,
    access_mode: "continuous",
    read_state: "active",
    ended_at: null,
    effect: "end",
    disposition_required: true,
    stage: "offered",
    options: { keep: { statements: terms.keep }, delete: { statements: terms.delete } },
  }));
  return async (clientId: string) => ({ grants: clientId === app.clientIds[0] ? grants : [] });
}

export const practiceEnding = async (): Promise<EndAccessResult> => ({ complete: true, grants: [] });
