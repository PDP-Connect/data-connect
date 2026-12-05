// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { approvalCopies, approvalLabels, unverifiedAppWarning } from "@pdpp/display";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApprovalReview, ConsentApprovalReview, PendingApprovalClient, SingleConsentApprovalArtifact } from "../../../lib/ref-client.ts";
import { ApprovalReview as ApprovalReviewView } from "./approval-review.tsx";

(globalThis as { React?: typeof React }).React = React;

const APPROVAL_BUTTON_RE = /Allow<\/button>/;
const APPROVAL_CONFIRMATION_RE = /name="approval_confirmation"[^>]*value="approve"/;
const APPROVAL_REVISION_RE =
  /name="approval_review_revision"[^>]*value="reference\.approval-review\.v1:sha256:reviewDigest"/;
const REQUEST_URI_RE = /name="request_uri"[^>]*value="urn:pdpp:pending-consent:dc_reviewed"/;
const NO_APPROVAL_BUTTON_RE = /<button[^>]*>Allow<\/button>/;
const NO_DEVICE_SECRET_RE = /device_code|user_code|params_json/;
const OWNER_DEVICE_CONTROL_RE = /Owner device control/;
const OWNER_DEVICE_WARNING_RE = /There is no data access to review/;
const BATCH_REVIEW_LINK_RE = /href="\/consent\?approval_id=apr_review_safe">Review what to share/;
const BATCH_APPROVAL_NOTICE_RE = /Open this request in the hosted approval page/;
const BATCH_ARTIFACT_VERSION_RE = /reference\.batch-approval-review\.v1/;
const NO_APPROVAL_ID_RE = /name="approval_id"[^>]*value="dc_/;
const NO_MUTABLE_CONSENT_RE = /name="subject_id"|name="ai_training_consented"/;
const NO_OWNER_DEVICE_SCOPE_RE = /Resolved streams|Purpose/;

function noAction(): void {
  // Rendering proof only.
}

function artifact(overrides: Partial<SingleConsentApprovalArtifact> = {}): SingleConsentApprovalArtifact {
  return {
    access_mode: "continuous",
    ai_training_consented: true,
    client: {
      client_display: {
        name: "Concert Finder",
        policy_uri: "https://concert.example/policy",
        tos_uri: "data:text/html,owned",
        uri: "javascript:alert(1)",
      },
      client_id: "concert_finder",
      registration_mode: "pre_registered_public",
    },
    expires_at: "2026-08-11T12:10:00.000Z",
    client_claims: { commitments: ["Use only for concert recommendations"] },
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
    ],
    retention: { max_duration: "P30D", on_expiry: "delete" },
    selection_preset: "music-profile",
    source: { id: "spotify", kind: "connector" },
    source_declaration: {
      accepted_revision_reference: "accepted-rev-1",
      digest: "sha256:sourceDigest",
      publisher_attribution: { id: "https://publishers.pdpp.test/fixtures", status: "unverified" },
      resource_authority: { authority_binding: "https://spotify.example/pdpp", status: "verified" },
      version: "reference.source-declaration.v1",
    },
    subject: { id: "owner_local" },
    version: "reference.approval-review.v1",
    ...overrides,
  };
}

function consent(overrides: Partial<ConsentApprovalReview> = {}): ConsentApprovalReview {
  return {
    approval_id: "apr_review_safe",
    approval_review: artifact(),
    approval_review_revision: "reference.approval-review.v1:sha256:reviewDigest",
    batch: false,
    kind: "consent",
    object: "approval_review",
    request_uri: "urn:pdpp:pending-consent:dc_reviewed",
    ...overrides,
  };
}

function render(detail: ApprovalReview, confirm = false, client?: PendingApprovalClient | null, clientUnreadable = false, technical = false, userCode?: string | null): string {
  return renderToStaticMarkup(React.createElement(ApprovalReviewView, { approveAction: noAction, client, clientUnreadable, confirm, denyAction: noAction, detail, technical, userCode }));
}

function visibleMarkup(html: string): string {
  return html.replace(/<details\b[\s\S]*?<\/details>/g, "");
}

test("single consent review links authority evidence and offers Allow in one step", () => {
  const html = render(consent());
  const technical = render(consent(), false, null, false, true);
  assert.match(html, /href="[^"]*\?technical=1"[^>]*>Technical details/);
  assert.doesNotMatch(html, /Exact reviewed artifact|owner_local/);
  assert.doesNotMatch(technical, APPROVAL_BUTTON_RE);
  // RAISE-RULES 4: system facts remain available in Details while the visible request uses plain words.
  for (const label of [
    "reference.approval-review.v1",
    "owner_local",
    "Concert Finder",
    "concert_finder",
    "spotify",
    "reference.source-declaration.v1 / sha256:sourceDigest",
    "accepted revision accepted-rev-1",
    "publisher https://publishers.pdpp.test/fixtures (unverified)",
    "resource authority verified: https://spotify.example/pdpp",
    "Use only for concert recommendations",
    "music-profile",
    "Train a concert-ranking model.",
    "continuous",
    "true",
    "P30D",
    "cin_music_primary, cin_music_backup",
    "name, popularity",
    "artist_1, artist_2",
    "played_at: 2026-01-01 to 2026-02-01",
    "Exact reviewed artifact",
  ]) {
    assert.match(technical, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  // One design: the review is the consent screen with its choices fixed, so Allow is one step.
  assert.match(html, APPROVAL_BUTTON_RE);
  assert.doesNotMatch(html, /confirm=1/);
  assert.doesNotMatch(html, NO_DEVICE_SECRET_RE);
});

test("the Allow form carries the exact reviewed request uri and revision", () => {
  const html = render(consent());
  assert.match(html, APPROVAL_BUTTON_RE);
  assert.match(html, /Concert Finder wants to read Spotify/);
  assert.match(html, APPROVAL_CONFIRMATION_RE);
  assert.match(html, APPROVAL_REVISION_RE);
  assert.match(html, REQUEST_URI_RE);
  assert.doesNotMatch(html, NO_APPROVAL_ID_RE);
  assert.doesNotMatch(html, NO_MUTABLE_CONSENT_RE);
});

test("batch review links to the hosted page without a local Allow button", () => {
  const detail = consent({
      approval_review: {
        access_mode: null,
        approved_source_indexes: [0],
        client: artifact().client,
        expires_at: "2026-08-11T12:10:00.000Z",
        parent_package_id: "pkg_1",
        source_narrowing: { "0": { streams: ["top_artists"] } },
        sources: [
          {
            access_mode: "continuous",
            client_claims: { commitments: ["Only use this approved source for batch recommendations"] },
            index: 0,
            purpose_code: "https://pdpp.dev/purpose/ai_training",
            purpose_description: "Train a concert-ranking model.",
            resolved_streams: artifact().resolved_streams,
            retention: { max_duration: "P30D" },
            selection_preset: "music-profile",
            source: { id: "spotify", kind: "connector" },
            source_declaration: { digest: "sha256:sourceDigest", version: "reference.source-declaration.v1" },
          },
        ],
        subject: { id: "owner_local" },
        version: "reference.batch-approval-review.v1",
      },
      batch: true,
    });
  const html = render(detail, true);
  assert.match(render(detail, false, null, false, true), BATCH_ARTIFACT_VERSION_RE);
  // RAISE-RULES 4: batch review says where to decide it in plain words.
  assert.match(html, BATCH_APPROVAL_NOTICE_RE);
  assert.match(html, BATCH_REVIEW_LINK_RE);
  assert.doesNotMatch(html, NO_APPROVAL_BUTTON_RE);
});

test("owner-device review explains the device request without exposing system terms", () => {
  const html = render({
    approval_id: "apr_owner",
    client_id: "owner_cli",
    created_at: "2026-08-11T12:00:00.000Z",
    expires_at: "2026-08-11T12:10:00.000Z",
    kind: "owner_device",
    object: "approval_review",
  });
  assert.match(html, OWNER_DEVICE_CONTROL_RE);
  assert.match(html, OWNER_DEVICE_WARNING_RE);
  assert.doesNotMatch(html, NO_OWNER_DEVICE_SCOPE_RE);
});

// Risk: a device-control request always said "This app", so the owner allowed control of their device without
// knowing which app or device asked. Oracle: what two different pending requests render, before and after Allow.
test("two owner-device requests render distinguishably, naming the app and the device", () => {
  const request = (id: string, clientId: string): ApprovalReview => ({
    approval_id: id,
    client_id: clientId,
    created_at: "2026-08-11T12:00:00.000Z",
    expires_at: "2026-08-11T12:10:00.000Z",
    kind: "owner_device",
    object: "approval_review",
  });
  const named = (name: string | null): PendingApprovalClient => ({ display_name: name, registered_at: null, return_host: null, verified_domain: null });
  const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

  const one = render(request("apr_1", "client_one"), false, named("Desk Helper"), false, false, "WDJB-MJHT");
  const two = render(request("apr_2", "client_two"), false, named("Phone Sync"), false, false, "QXRK-LPNV");
  assert.match(text(one), /Desk Helper/);
  assert.match(text(one), /WDJB-MJHT/);
  assert.match(text(two), /Phone Sync/);
  assert.match(text(two), /QXRK-LPNV/);
  assert.doesNotMatch(text(one), /Phone Sync|QXRK-LPNV/);
  assert.doesNotMatch(text(two), /Desk Helper|WDJB-MJHT/);
  // The confirmation step still names them.
  assert.match(text(render(request("apr_1", "client_one"), true, named("Desk Helper"), false, false, "WDJB-MJHT")), /Desk Helper will be able to control this device/);

  // Two apps that gave the same name are told apart by the device code.
  const same = (code: string) => text(render(request("apr_x", "client_x"), false, named("Desk Helper"), false, false, code));
  assert.notEqual(same("AAAA-BBBB"), same("CCCC-DDDD"));

  // An app that gave no name is not given one: the page says so and shows its id instead.
  const unnamed = text(render(request("apr_3", "client_three"), false, named(null), false, false, "ZZZZ-YYYY"));
  assert.match(unnamed, /gave no name/);
  assert.match(unnamed, /client_three/);
});

// Risk: when the pending-list lookup failed or missed the request, the device code and the asking app's name
// vanished but Allow stayed, so the owner allowed control of their device without being able to check who asked.
// Oracle: what the page renders (Allow, or no Allow) for each way the lookup can end.
test("an owner-device request is not offered for Allow unless the device code can be shown", () => {
  const request: ApprovalReview = {
    approval_id: "apr_dev",
    client_id: "client_dev",
    created_at: "2026-08-11T12:00:00.000Z",
    expires_at: "2026-08-11T12:10:00.000Z",
    kind: "owner_device",
    object: "approval_review",
  };
  const named: PendingApprovalClient = { display_name: "Desk Helper", registered_at: null, return_host: null, verified_domain: null };
  const offersAllow = (html: string) => />Allow</.test(html) || /confirm=1/.test(html);
  const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

  // The list lookup missed the request, or failed.
  for (const html of [render(request), render(request, false, null, true), render(request, true, null, true)]) {
    assert.ok(!offersAllow(html), "no Allow without a device code");
    assert.match(text(html), /can't show which device is asking/);
    assert.match(text(html), new RegExp(approvalLabels.deny.replace("'", "['’]")));
  }
  // A name alone, with no code, is not enough: two apps can give the same name.
  for (const html of [render(request, false, named), render(request, true, named)]) {
    assert.ok(!offersAllow(html), "no Allow on a name alone");
    assert.match(text(html), /can't show which device is asking/);
  }
  // With the code, Allow is offered and the owner is told to match it.
  const withCode = render(request, false, named, false, false, "WDJB-MJHT");
  assert.ok(offersAllow(withCode));
  assert.match(text(withCode), /Match this code with the one on your device/);
  assert.match(text(withCode), /WDJB-MJHT/);
});

test("an app's own name on an owner-device request is not shown as proof of who is asking", () => {
  const request: ApprovalReview = {
    approval_id: "apr_dev",
    client_id: "client_dev",
    created_at: "2026-08-11T12:00:00.000Z",
    expires_at: "2026-08-11T12:10:00.000Z",
    kind: "owner_device",
    object: "approval_review",
  };
  const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
  const supplied = text(render(request, false, { display_name: "Desk Helper", registered_at: null, return_host: null, verified_domain: null }, false, false, "WDJB-MJHT"));
  assert.match(supplied, /Desk Helper \(the app's own name, not checked\)/);
  assert.match(supplied, /client_dev/);
  const verified = text(render(request, false, { display_name: "Desk Helper", registered_at: null, return_host: "desk.example", verified_domain: "desk.example" }, false, false, "WDJB-MJHT"));
  assert.match(verified, /Desk Helper \(verified: desk\.example\)/);
  assert.doesNotMatch(verified, /not checked/);
});

test("visible approval copy avoids system words in review and confirmation states", () => {
  const banned = /\b(grant|bearer|scope|manifest|stream|connector|OAuth|PKCE|DCR|JWKS)\b/i;
  // RAISE-RULES 4: technical evidence is folded into Details; visible copy stays plain.
  // The copy is the text a person reads; class names (a source's mark is `pdpp-connector-icon`) are not copy.
  const text = (html: string) => visibleMarkup(html).replace(/<[^>]*>/g, " ");
  assert.doesNotMatch(text(render(consent())), banned);
  assert.doesNotMatch(text(render(consent(), true)), banned);
});

test("reviewed requests humanize record kinds and connector names", () => {
  const html = render(consent());
  const visible = visibleMarkup(html).replace(/<[^>]*>/g, " ");
  const details = render(consent(), false, null, false, true);
  // DIRECTION.md, PAGE-RULES 6: the reviewed request uses the connector's display name.
  assert.match(visible, /Spotify/);
  // DIRECTION.md, PAGE-RULES 6: kind names use the shared humanizer inside Details.
  assert.match(details, /Top artists/);
  // DIRECTION.md, PAGE-RULES 6: raw connector and kind names do not appear outside Details.
  assert.doesNotMatch(visible, /top_artists|spotify/);
});

test("the headline names the source with the current manifest name, not a stale stored sourceName", () => {
  const renamed = consent({
    consent_display: { sourceName: "Spotify (old name)", streamLabels: {} },
  });
  const html = renderToStaticMarkup(
    React.createElement(ApprovalReviewView, {
      approveAction: noAction,
      confirm: false,
      denyAction: noAction,
      detail: renamed,
      nameSource: () => "Spotify Music",
    })
  );
  assert.match(visibleMarkup(html), /Spotify Music/);
  assert.doesNotMatch(html, /old name/);
});

test("a request from an app that gave no name says who it is on the review page too", () => {
  const nameless = consent({
    approval_review: artifact({ client: { client_display: null, client_id: "cli_unknown", registration_mode: "dynamic" } }),
  });
  const html = visibleMarkup(
    render(nameless, false, {
      display_name: null,
      registered_at: new Date(Date.now() - 3 * 60_000).toISOString(),
      return_host: "tools.example",
      verified_domain: null,
    })
  );
  assert.match(html, /Sends you back to tools\.example/);
  assert.match(html, />Registered 3 minutes ago</);
  assert.doesNotMatch(html, /not verified/);
  assert.doesNotMatch(html, /\/cb|code=|state=/);
});

test("when who is asking cannot be read, the review page says so instead of guessing", () => {
  const nameless = consent({
    approval_review: artifact({ client: { client_display: null, client_id: "cli_unknown", registration_mode: "dynamic" } }),
  });
  assert.match(visibleMarkup(render(nameless, false, null, true)), /Could not check who is asking\./);
  assert.doesNotMatch(visibleMarkup(render(nameless, false, null, false)), /Could not check who is asking/);
});

test("the review page does not label the app website as a return destination", () => {
  const original = artifact();
  const detail = consent({
    approval_review: artifact({
      client: { ...original.client, client_display: { name: "Concert Finder", uri: "https://website.example.test" } },
    }),
  });
  const visible = visibleMarkup(render(detail));
  assert.equal(visible.includes("Sends you back to website.example.test"), false);
});

test("a verified domain the server sends is not shown when the request's own client id is not an https address", () => {
  const dynamic = consent({
    approval_review: artifact({ client: { client_display: null, client_id: "cli_unknown", registration_mode: "dynamic" } }),
  });
  const claimed = { display_name: null, registered_at: null, return_host: "tools.example", verified_domain: "claude.ai" };
  const html = visibleMarkup(render(dynamic, false, claimed));
  assert.doesNotMatch(html, /verified domain/);
  assert.match(html, /Sends you back to tools\.example/);
  assert.match(html, /could not confirm who runs this app/);
});

test("an HTTPS display id without verification evidence retains the identity warning", () => {
  const original = artifact();
  const detail = consent({ approval_review: artifact({ client: { ...original.client, client_id: "https://app.example/client.json" } }) });
  for (const confirm of [false, true]) {
    const visible = visibleMarkup(render(detail, confirm));
    assert.doesNotMatch(visible, /not verified/);
    assert.match(visible, /DataConnect could not confirm who runs this app/);
  }
});

test("the review page for a damaged request offers Dismiss and no Allow control", async () => {
  const { DamagedRequestPage } = await import("../../damaged-request.tsx");
  const html = renderToStaticMarkup(React.createElement(DamagedRequestPage, { approvalId: "apr_damaged", denyAction: noAction }));
  assert.match(html, /Dismiss<\/button>/);
  assert.match(html, /This request is damaged/);
  assert.match(html, /name="approval_id"[^>]*value="apr_damaged"/);
  assert.doesNotMatch(html, /Allow|approval_confirmation|approval_review_revision|request_uri/);
});

test("the Allow control follows the facts the owner is deciding on", () => {
  const beforeAllow = visibleMarkup(render(consent())).split(/<button[^>]*>Allow<\/button>/);
  assert.equal(beforeAllow.length, 2);
  const visible = beforeAllow[0]!.replace(/<[^>]*>/g, " ");
  for (const fact of [/Concert Finder/, /Spotify/, /Top artists/, /Until 11 Aug 2026, 12:10 UTC\./, /may keep what it has already read/]) {
    assert.match(visible, fact, `${fact}`);
  }
  assert.match(visible, /2 specific records/);
  assert.match(visible, /Fields: Name, Popularity/);
  assert.match(visible, /1 Jan 2026/);
  assert.ok(visible.includes("What it can read"));
  assert.ok(visible.includes(approvalLabels.duration));
  assert.ok(visible.includes(approvalCopies("Concert Finder")));
  assert.ok(visible.includes(unverifiedAppWarning));
});

test("review mode shows the choices as made: no ticks, no select-all, no filter box for a small request", () => {
  const html = visibleMarkup(render(consent()));
  assert.doesNotMatch(html, /type="checkbox"|Select all|Find a data source/);
  assert.match(html, /What it can read/);
  // The terms come before the sources, so the pinned Allow never comes before them.
  assert.ok(html.indexOf("For how long") < html.indexOf("After you allow"));
  assert.ok(html.indexOf("After you allow") < html.indexOf("What it can read"));
  assert.ok(html.indexOf("What it can read") < html.indexOf("Allow</button>"));
});

test("a review of more than 12 data sources gets a filter box and still no ticks", () => {
  const ids = Array.from({ length: 13 }, (_, index) => `cin_${index}`);
  const base = artifact();
  const detail = consent({
    approval_review: artifact({ resolved_streams: [{ ...base.resolved_streams[0]!, instance_ids: ids }] }),
  });
  const html = visibleMarkup(render(detail));
  assert.match(html, /Find a data source/);
  assert.match(html, /13 data sources/);
  assert.doesNotMatch(html, /type="checkbox"|Select all/);
});

test("a request for one named account shows that account under the source name", () => {
  const base = artifact();
  const detail = consent({
    approval_review: artifact({ resolved_streams: [{ ...base.resolved_streams[0]!, instance_ids: ["cin_music_primary"] }] }),
    consent_display: { accounts: ["Spotify · work@example.com"], sourceName: "Spotify", streamLabels: {} },
  });
  const html = visibleMarkup(render(detail));
  assert.match(html, /work@example\.com/);
});
