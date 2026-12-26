// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { projectGrantConsentEvidence, REQUEST_TERMS_ID } from "../server/grant-consent-evidence.ts";

const review = {
  version: "reference.approval-review.v1",
  subject: { id: "person-a" },
  client: { client_id: "app-a", client_display: { name: "An app" } },
  client_claims: { commitments: ["  Exactly as approved.  ", "Second commitment"] },
  resolved_streams: [{ name: "notes", fields: ["id"], instance_ids: ["instance-a"], required_fields: ["id"], time_constraint: { type: "date", since: "2026-01-01", field: "date" } }],
};
const input = { raw: JSON.stringify(review), revision: "review-a", subjectId: "person-a" };

test("owner evidence omits missing client display values without mutating retained review", () => {
  const raw = {
    ...review,
    client: { ...review.client, client_display: { name: "An app", uri: null, policy_uri: undefined, tos_uri: "https://app.example/terms" } },
  };
  const before = JSON.stringify(raw);
  const shown = projectGrantConsentEvidence({ ...input, raw });
  assert.deepEqual(shown?.displayed, {
    client: { client_id: "app-a", display: { name: "An app", tos_uri: "https://app.example/terms" }, display_name: "An app" },
  });
  assert.equal(shown?.review_digest, input.revision);
  assert.equal(JSON.stringify(raw), before);
  assert.equal(Object.hasOwn(raw.client.client_display, "policy_uri"), true);
});

test("saved approval projects the original policy and terms URLs", () => {
  const client_display = {
    name: "An app",
    policy_uri: "https://app.example/privacy?lang=en&notice=1",
    tos_uri: "https://app.example/terms",
  };
  const raw = JSON.stringify({ ...review, client: { ...review.client, client_display } });
  const evidence = projectGrantConsentEvidence({ ...input, raw });
  assert.equal(evidence?.review_digest, input.revision);
  assert.deepEqual(evidence?.displayed, {
    client: { client_id: review.client.client_id, display: client_display, display_name: client_display.name },
  });
});

test("consent projection uses retained claims, revision and stream terms only", () => {
  assert.deepEqual(projectGrantConsentEvidence(input), {
    review_digest: "review-a",
    streams: [{ name: "notes", fields: ["id"], instance_ids: ["instance-a"], required_fields: ["id"], time_window: { type: "date", since: "2026-01-01" } }],
    client_claims: { commitments: ["  Exactly as approved.  ", "Second commitment"], attributed_to: "An app" },
    displayed: { client: { client_id: "app-a", display: { name: "An app" }, display_name: "An app" } },
  });
  assert.equal(projectGrantConsentEvidence({ ...input, subjectId: "person-b" }), null);
  const noClaims = projectGrantConsentEvidence({ ...input, raw: { ...review, client_claims: null } });
  assert.ok(noClaims);
  assert.equal(Object.hasOwn(noClaims, "client_claims"), false);
});

test("an old review without a floor or declaration binding stays readable", () => {
  const [stream] = review.resolved_streams;
  assert.ok(stream);
  const legacy: Partial<typeof stream> = { ...stream };
  delete legacy.required_fields;
  const evidence = projectGrantConsentEvidence({ ...input, raw: { ...review, resolved_streams: [legacy] } });
  assert.ok(evidence);
  assert.equal(evidence.review_digest, input.revision);
  assert.equal(Object.hasOwn((evidence.streams as JsonRecord[])[0] ?? {}, "required_fields"), false);
  assert.equal(Object.hasOwn(evidence, "declaration"), false);
});

type JsonRecord = Record<string, unknown>;

test("two approved sources project only their own declaration and schema floor", () => {
  const sources = [
    { index: 0, source: { id: "source-a" }, source_declaration: { version: "1", digest: "sha256:fixture-a" },
      resolved_streams: [{ name: "notes", fields: ["id"], required_fields: ["id"] }] },
    { index: 1, source: { id: "source-b" }, source_declaration: { version: "2", digest: "sha256:fixture-b" },
      resolved_streams: [{ name: "notes", fields: ["label"], required_fields: [] }] },
  ];
  const raw = { ...review, version: "reference.batch-approval-review.v1", approved_source_indexes: [0, 1], sources };
  for (const entry of sources) {
    const evidence = projectGrantConsentEvidence({ ...input, raw, sourceIndex: entry.index });
    assert.deepEqual(evidence?.declaration, { source_id: entry.source.id, ...entry.source_declaration });
    assert.deepEqual(evidence?.streams, entry.resolved_streams);
  }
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
    displayed: { client: { client_id: "app-a", display: { name: "An app" }, display_name: "An app" } },
  });
});

test("the declaration text the owner saw is returned as the review bound it, and is absent when the review has none", () => {
  const display_values = [{ id: "display.name", language: "es", value: "Notas" }];
  const earlier_display_values = [{ id: "streams[tasks].display.label", language: null, value: "Tasks" }];
  const shown = projectGrantConsentEvidence({ ...input, raw: { ...review, display_values, earlier_display_values } });
  assert.deepEqual([shown?.display_values, shown?.earlier_display_values], [display_values, earlier_display_values]);
  assert.equal(Object.hasOwn(projectGrantConsentEvidence(input) ?? {}, "display_values"), false);
});

test("the purpose and retention terms the app asked under are kept with their version", () => {
  const raw = {
    ...review,
    source_declaration: { version: "3" },
    purpose_code: "https://purposes.example/budget",
    purpose_description: "Build a budget",
    retention: { max_duration: "P30D", on_expiry: "delete" },
  };
  assert.deepEqual(projectGrantConsentEvidence({ ...input, raw })?.recipient_terms, {
    id: REQUEST_TERMS_ID,
    version: "3",
    purpose_code: raw.purpose_code,
    purpose_description: raw.purpose_description,
    retention: raw.retention,
  });
  assert.equal(Object.hasOwn(projectGrantConsentEvidence(input) ?? {}, "recipient_terms"), false);
});

test("a purpose that this server wrote is kept as the server's, never as the app's", () => {
  const raw = { ...review, source_declaration: { version: "3" }, purpose_code: "https://purposes.example/budget", purpose_set_by: "server" };
  const terms = projectGrantConsentEvidence({ ...input, raw })?.recipient_terms as JsonRecord;
  assert.equal(terms.purpose_set_by, "server");
  const stated = projectGrantConsentEvidence({ ...input, raw: { ...raw, purpose_set_by: undefined } })?.recipient_terms as JsonRecord;
  assert.equal(stated.purpose_set_by, undefined);
});
