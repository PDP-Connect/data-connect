// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ConsentApprovalReview, SingleConsentApprovalArtifact } from "../../../lib/ref-client.ts";
import { reviewedConsent } from "./review-consent-model.ts";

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
  resolved_streams: [
    {
      fields: ["name", "popularity"],
      instance_ids: ["cin_music_primary", "cin_music_backup"],
      name: "top_artists",
      resources: ["artist_1", "artist_2"],
      time_constraint: { field: "played_at", since: "2026-01-01", until: "2026-02-01" },
    },
    { fields: ["title"], instance_ids: ["cin_music_primary"], name: "playlists" },
  ],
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

const mapped = () => {
  const reviewed = reviewedConsent({ connectorIcons: {}, detail: DETAIL, nameSource: () => "Spotify" });
  assert.ok(reviewed);
  return reviewed;
};

test("every resolved stream of the review reaches the screen model in the account it belongs to", () => {
  const { model } = mapped();
  assert.deepEqual(model.sources.map((source) => source.connectionId), ["cin_music_primary", "cin_music_backup"]);
  for (const stream of ARTIFACT.resolved_streams) {
    for (const account of stream.instance_ids) {
      const source = model.sources.find((candidate) => candidate.connectionId === account);
      const shown = source?.streams.find((candidate) => candidate.name === stream.name);
      assert.ok(shown, `${stream.name} for ${account} was dropped`);
      assert.deepEqual(shown.fields.map((field) => field.name), stream.fields, `${stream.name} fields were changed`);
      assert.equal(shown.selected, true);
    }
  }
});

test("the exact fields, records and date limits of each kind are stated for the owner", () => {
  const { facts, model } = mapped();
  const topArtists = model.sources[0]!.streams.find((stream) => stream.name === "top_artists")!;
  const limits = facts.limits[topArtists.id] ?? "";
  for (const fact of ["Name", "Popularity", "2 specific records", "Jan\u00a01,\u00a02026"]) {
    assert.ok(limits.includes(fact), `${fact} is missing from "${limits}"`);
  }
  assert.ok(topArtists.timePhrase);
});

test("the request, the revision, who is asking, the purpose claim, the promise and the end are carried", () => {
  const { facts, model } = mapped();
  assert.equal(model.reviewDigest, DETAIL.approval_review_revision);
  assert.equal(facts.requestUri, DETAIL.request_uri);
  assert.equal(facts.approvalId, DETAIL.approval_id);
  assert.equal(facts.accessMode, "continuous");
  assert.equal(facts.expiresAt, ARTIFACT.expires_at);
  assert.equal(model.client.name, "Concert Finder");
  assert.equal(model.client.id, "concert_finder");
  assert.equal(model.client.trust, "unverified");
  assert.equal(model.purpose.declared, true);
  assert.equal(model.purpose.description, "Train a concert-ranking model.");
  assert.ok(model.retention.length > 0);
  assert.deepEqual(model.client.policyLinks.map((link) => link.href), ["https://concert.example/policy", "https://concert.example/terms"]);
});

test("a verified domain claimed by the approvals list is not shown as verified", () => {
  const { model } = reviewedConsent({
    client: { display_name: null, registered_at: null, return_host: "tools.example", verified_domain: "claude.ai" },
    connectorIcons: {},
    detail: DETAIL,
    nameSource: () => "Spotify",
  })!;
  assert.equal(model.client.trust, "unverified");
  assert.equal(model.client.domain, null);
  assert.equal(model.client.returnTo, "tools.example");
});

test("a batch review is left for the hosted page", () => {
  const batch = { ...DETAIL, batch: true, approval_review: { ...ARTIFACT, version: "reference.batch-approval-review.v1" } } as unknown as ConsentApprovalReview;
  assert.equal(reviewedConsent({ connectorIcons: {}, detail: batch, nameSource: () => "Spotify" }), null);
});

test("a review with one selected account keeps its label from the full picker", () => {
  const detail: ConsentApprovalReview = {
    ...DETAIL,
    approval_review: {
      ...ARTIFACT,
      resolved_streams: [{ name: "top_artists", fields: [], instance_ids: ["cin_music_backup"] }],
    },
    consent_display: {
      accounts: [{ name: "Spotify · Personal · Account 2", accountLabel: "Personal · Account 2" }],
      sourceName: "Spotify",
      streamLabels: {},
    },
  };
  const review = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Spotify" });
  assert.deepEqual(review?.model.sources.map(source => source.accountLabel), ["Personal · Account 2"]);
});

test("a request for only the second of three Steam accounts never derives a number from the request", () => {
  const detail: ConsentApprovalReview = {
    ...DETAIL,
    approval_review: {
      ...ARTIFACT,
      source: { id: "steam", kind: "connector" },
      resolved_streams: [{ name: "owned_games", fields: [], instance_ids: ["cin_steam_second"] }],
    },
    consent_display: { accounts: [{ name: "Steam" }], sourceName: "Steam", streamLabels: {} },
  };
  assert.equal(reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Steam" })?.model.sources[0]?.presentationName, "Steam");
  detail.consent_display!.accounts = [{ name: "Steam", presentationName: "Steam · Account 2" }];
  assert.equal(reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Steam" })?.model.sources[0]?.presentationName, "Steam · Account 2");
});

test("two requested accounts out of three do not get numbers when the server sends none", () => {
  const detail: ConsentApprovalReview = {
    ...DETAIL,
    approval_review: {
      ...ARTIFACT,
      source: { id: "steam", kind: "connector" },
      resolved_streams: [{ name: "owned_games", fields: [], instance_ids: ["cin_steam_second", "cin_steam_third"] }],
    },
    consent_display: { accounts: [{ name: "Steam" }, { name: "Steam" }], sourceName: "Steam", streamLabels: {} },
  };
  const review = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Steam" });
  assert.deepEqual(review?.model.sources.map(source => source.presentationName), ["Steam", "Steam"]);
});

test("legacy labels without account ids are not guessed by position across two accounts", () => {
  const detail: ConsentApprovalReview = {
    ...DETAIL,
    approval_review: {
      ...ARTIFACT,
      source: { id: "steam", kind: "connector" },
      resolved_streams: [{ name: "owned_games", fields: [], instance_ids: ["cin_steam_first", "cin_steam_second"] }],
    },
    consent_display: {
      accounts: [{ name: "Steam · Home", accountLabel: "Home" }, { name: "Steam", accountLabel: "" }],
      sourceName: "Steam",
      streamLabels: {},
    },
  };
  const review = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Steam" });
  assert.deepEqual(review?.model.sources.map(source => source.presentationName), ["Steam", "Steam"]);
});

test("a purpose that the server wrote is stated as the server's", () => {
  const detail: ConsentApprovalReview = {
    ...DETAIL,
    approval_review: { ...ARTIFACT, purpose_description: "Give this assistant the data you choose.", purpose_set_by: "server" },
  };
  const { model } = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Spotify" })!;
  assert.equal(model.purpose.authorship, "server");
  assert.equal(model.purpose.declared, false);
  assert.equal(
    model.purpose.statement,
    "This app did not say what it wants your data for. DataConnect recorded this purpose: “Give this assistant the data you choose.”"
  );
});
