// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConsentApprovalReview, SingleConsentApprovalArtifact } from "./(console)/lib/ref-client.ts";

(globalThis as { React?: typeof React }).React = React;

const ARTIFACT: SingleConsentApprovalArtifact = {
  access_mode: "continuous",
  ai_training_consented: false,
  client: {
    client_display: { name: "Concert Finder", policy_uri: "https://concert.example/policy", tos_uri: "https://concert.example/terms" },
    client_id: "concert_finder",
    registration_mode: "pre_registered_public",
  },
  client_claims: null,
  expires_at: "2026-08-11T12:10:00.000Z",
  purpose_code: "https://pdpp.dev/purpose/ai_training",
  purpose_description: "Train a concert-ranking model.",
  resolved_streams: [{ fields: ["name"], instance_ids: ["cin_music_backup"], name: "top_artists" }],
  retention: { max_duration: "P30D", on_expiry: "delete" },
  selection_preset: null,
  source: { id: "spotify", kind: "connector" },
  source_declaration: { digest: "sha256:sourceDigest", version: "reference.source-declaration.v1" },
  subject: { id: "owner_local" },
  version: "reference.approval-review.v1",
};

const DETAIL: ConsentApprovalReview = {
  approval_id: "apr_review_safe",
  approval_review: ARTIFACT,
  approval_review_revision: "reference.approval-review.v1:sha256:reviewDigest",
  batch: false,
  kind: "consent",
  object: "approval_review",
  request_uri: "urn:pdpp:pending-consent:dc_reviewed",
};

function noAction(): void {}

async function reviewFor(listedRequest: { approval_id: string; kind: "owner_device" } | null, approval_id: string) {
  const { ApprovalReview } = await import("./(console)/apps/approvals/[approvalId]/approval-review.tsx");
  return renderToStaticMarkup(React.createElement(ApprovalReview, {
    approveAction: noAction, denyAction: noAction, detail: { ...DETAIL, approval_id },
    canAllow: false, requestedApprovalId: "apr_opened", listedRequest,
    now: Date.parse("2026-08-11T12:00:00Z"), person: { language: "en-US", zone: 0 },
  }));
}

test("the exact pending row supplies the kind even when the review reports a different kind", async () => {
  const html = await reviewFor({ approval_id: "apr_opened", kind: "owner_device" }, "apr_opened");
  assert.match(html, /name="kind"[^>]*value="owner_device"/);
  assert.match(html, /name="approval_id"[^>]*value="apr_opened"/);
  assert.doesNotMatch(html, /name="kind"[^>]*value="consent"/);
});

test("no matching id and kind leave only a way to retry or go back", async () => {
  const html = await reviewFor({ approval_id: "apr_wrong_list", kind: "owner_device" }, "apr_wrong_review");
  assert.doesNotMatch(html, /name="deny_confirmation"|name="kind"|name="approval_id"/);
  assert.match(html, /Try again/i);
  assert.match(html, />Back</);
});
