// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { ConsentApprovalReview, SingleConsentApprovalArtifact } from "../(console)/lib/ref-client.ts";
import { reviewedConsent } from "../(console)/apps/approvals/[approvalId]/review-consent-model.ts";

let operatorApprovals: Promise<typeof import("../(console)/lib/operator-approvals.ts")> | null = null;

function loadOperatorApprovals(): Promise<typeof import("../(console)/lib/operator-approvals.ts")> {
  operatorApprovals ??= (async () => {
    mock.module("server-only", { exports: {} });
    mock.module(new URL("../(console)/lib/owner-token.ts", import.meta.url).href, {
      exports: {
        referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
        getAsInternalUrl: () => "http://as.example.test",
        withOwnerSessionCookie: async (init: RequestInit = {}) => init,
        ReferenceServerUnreachableError: class extends Error {},
      },
    });
    return import("../(console)/lib/operator-approvals.ts");
  })();
  return operatorApprovals;
}

test("Allow after the request was re-staged with a broader scope is refused and nothing is granted", async (t) => {
  const approvals = await loadOperatorApprovals();
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    paths.push(path);
    if (path === "/consent/review") {
      // Re-staged since the page rendered: broader scope, new revision.
      return Response.json({
        approval_review: { client: { client_id: "client-staged" } },
        approval_review_revision: "revision-broader",
        request_uri: "urn:request:staged",
      });
    }
    return Response.json({ ok: true });
  });
  await assert.rejects(
    approvals.approveConsentRequest("urn:request:staged", true, "revision-shown"),
    /changed since you reviewed it/,
  );
  assert.deepEqual(paths, ["/consent/review"], "no approval was sent, so nothing was granted");
  // The revision that was shown still approves.
  assert.deepEqual(await approvals.approveConsentRequest("urn:request:staged", true, "revision-broader"), { ok: true });
});

const ARTIFACT: SingleConsentApprovalArtifact = {
  access_mode: "continuous",
  ai_training_consented: false,
  client: {
    client_display: { name: "Concert Finder", policy_uri: null, tos_uri: null },
    client_id: "concert_finder",
    registration_mode: "pre_registered_public",
  },
  client_claims: null,
  expires_at: "2026-08-11T12:10:00.000Z",
  purpose_code: "https://pdpp.dev/purpose/ai_training",
  purpose_description: "Train a concert-ranking model.",
  resolved_streams: [{ fields: ["name"], instance_ids: ["cin_primary", "cin_backup"], name: "top_artists" }],
  retention: { max_duration: "P30D", on_expiry: "delete" },
  selection_preset: null,
  source: { id: "spotify", kind: "connector" },
  source_declaration: { digest: "sha256:sourceDigest", version: "reference.source-declaration.v1" },
  subject: { id: "owner_local" },
  version: "reference.approval-review.v1",
};

function detailWithAccounts(accounts: NonNullable<ConsentApprovalReview["consent_display"]>["accounts"]): ConsentApprovalReview {
  return {
    approval_id: "apr_binding",
    approval_review: ARTIFACT,
    approval_review_revision: "reference.approval-review.v1:sha256:reviewDigest",
    batch: false,
    consent_display: { accounts, sourceName: "Spotify", streamLabels: {} },
    kind: "consent",
    object: "approval_review",
    request_uri: "urn:pdpp:pending-consent:dc_binding",
  };
}

test("two accounts whose display order differs from stream order are labelled by account id", () => {
  const detail = detailWithAccounts([
    { name: "Spotify", accountLabel: "Backup", connectionId: "cin_backup" },
    { name: "Spotify", accountLabel: "Primary", connectionId: "cin_primary" },
  ]);
  const review = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Spotify" });
  assert.deepEqual(
    review?.model.sources.map((source) => [source.connectionId, source.accountLabel]),
    [["cin_primary", "Primary"], ["cin_backup", "Backup"]],
  );
});

test("a label whose account id matches no resolved account is dropped, not reassigned", () => {
  const detail = detailWithAccounts([
    { name: "Spotify", accountLabel: "Stranger", connectionId: "cin_other" },
    { name: "Spotify", accountLabel: "Backup", connectionId: "cin_backup" },
  ]);
  const review = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Spotify" });
  assert.deepEqual(
    review?.model.sources.map((source) => [source.connectionId, source.accountLabel]),
    [["cin_primary", ""], ["cin_backup", "Backup"]],
  );
});

test("legacy accounts carrying no connectionId are not labelled by position across several accounts", () => {
  const detail = detailWithAccounts([
    { name: "Spotify", accountLabel: "Backup" },
    { name: "Spotify", accountLabel: "Primary" },
  ]);
  const review = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Spotify" });
  assert.deepEqual(
    review?.model.sources.map((source) => [source.connectionId, source.accountLabel]),
    [["cin_primary", ""], ["cin_backup", ""]],
    "no label is guessed for either account",
  );
});

test("a legacy account carrying no connectionId keeps its label for a single account", () => {
  const detail = detailWithAccounts([{ name: "Spotify", accountLabel: "Primary" }]);
  detail.approval_review = {
    ...ARTIFACT,
    resolved_streams: [{ fields: ["name"], instance_ids: ["cin_primary"], name: "top_artists" }],
  };
  const review = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Spotify" });
  assert.deepEqual(
    review?.model.sources.map((source) => [source.connectionId, source.accountLabel]),
    [["cin_primary", "Primary"]],
  );
});

const STAGED = {
  accessMode: "single_use",
  clientId: "client-staged",
  connectionId: "",
  fields: "name",
  purposeCode: "https://pdpp.dev/purpose/financial_planning",
  purposeDescription: "Compare personal data across providers.",
  retention: "P30D",
  retentionOnExpiry: "delete",
  sourceId: "spotify",
  sourceKind: "connector",
  streamName: "top_artists",
};

function stagedReviewArtifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access_mode: "single_use",
    ai_training_consented: null,
    client: { client_id: "client-staged" },
    purpose_code: STAGED.purposeCode,
    purpose_description: STAGED.purposeDescription,
    resolved_streams: [{ fields: ["id", "name"], instance_ids: ["cin_primary"], name: "top_artists" }],
    retention: { max_duration: "P30D", on_expiry: "delete" },
    selection_preset: null,
    source: { id: "spotify", kind: "connector" },
    version: "reference.approval-review.v1",
    ...overrides,
  };
}

test("a review re-staged broader than the staged snapshot does not match it", async () => {
  const approvals = await loadOperatorApprovals();
  assert.equal(approvals.consentReviewMatchesStagedRequest(stagedReviewArtifact(), STAGED), true);
  const broader = stagedReviewArtifact({
    resolved_streams: [
      { fields: ["name"], instance_ids: ["cin_primary"], name: "top_artists" },
      { fields: ["name"], instance_ids: ["cin_primary"], name: "saved_tracks" },
    ],
  });
  assert.equal(approvals.consentReviewMatchesStagedRequest(broader, STAGED), false);
  assert.equal(
    approvals.consentReviewMatchesStagedRequest(stagedReviewArtifact({ access_mode: "ongoing" }), STAGED),
    false,
  );
});

test("Allow is refused when the fetched review no longer matches the staged snapshot shown", async (t) => {
  const approvals = await loadOperatorApprovals();
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    paths.push(path);
    if (path === "/consent/review") {
      return Response.json({
        approval_review: stagedReviewArtifact({ access_mode: "ongoing" }),
        approval_review_revision: "revision-broader",
        request_uri: "urn:request:staged",
      });
    }
    return Response.json({ ok: true });
  });
  // Even carrying the fetched revision itself, approval refuses: that
  // revision was never the request the staged snapshot showed.
  await assert.rejects(
    approvals.approveConsentRequest("urn:request:staged", true, "revision-broader", STAGED),
    /changed since you reviewed it/,
  );
  assert.deepEqual(paths, ["/consent/review"], "no approval was sent, so nothing was granted");
  const staged = await approvals.getStagedConsentReviewRevision("urn:request:staged", STAGED);
  assert.deepEqual(staged, { changed: true, revision: "" });
});
