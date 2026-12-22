// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { projectGrantConsentEvidence } from "../server/grant-consent-evidence.ts";

const review = {
  version: "reference.approval-review.v1",
  subject: { id: "person-a" },
  client: { client_id: "app-a", client_display: { name: "An app" } },
  client_claims: { commitments: ["  Exactly as approved.  ", "Second commitment"] },
  resolved_streams: [{ name: "notes", fields: ["id"], instance_ids: ["instance-a"], required_fields: ["id"], time_constraint: { type: "date", since: "2026-01-01", field: "date" } }],
};
const input = { raw: JSON.stringify(review), revision: "review-a", subjectId: "person-a" };

test("consent projection uses retained claims, revision and stream terms only", () => {
  assert.deepEqual(projectGrantConsentEvidence(input), {
    review_digest: "review-a",
    streams: [{ name: "notes", fields: ["id"], instance_ids: ["instance-a"], required_fields: ["id"], time_window: { type: "date", since: "2026-01-01" } }],
    client_claims: { commitments: ["  Exactly as approved.  ", "Second commitment"], attributed_to: "An app" },
  });
  assert.equal(projectGrantConsentEvidence({ ...input, subjectId: "person-b" }), null);
  const noClaims = projectGrantConsentEvidence({ ...input, raw: { ...review, client_claims: null } });
  assert.ok(noClaims);
  assert.equal(Object.hasOwn(noClaims, "client_claims"), false);
});

test("batch evidence contains only the verified approved member", () => {
  const raw = {
    ...review,
    version: "reference.batch-approval-review.v1",
    approved_source_indexes: [2, 4],
    sources: [
      { index: 2, client_claims: { commitments: ["First source"] } },
      { index: 4, client_claims: { commitments: ["Second source"] } },
    ],
  };
  assert.equal(projectGrantConsentEvidence({ ...input, raw }), null);
  assert.equal(projectGrantConsentEvidence({ ...input, raw, sourceIndex: 3 }), null);
  assert.deepEqual(projectGrantConsentEvidence({ ...input, raw, sourceIndex: 4 }), {
    review_digest: "review-a",
    client_claims: { commitments: ["Second source"], attributed_to: "An app" },
  });
});
