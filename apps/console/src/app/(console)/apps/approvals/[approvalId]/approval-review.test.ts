// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { approvalConfirmFirst, approvalCopies, approvalHeldDataDisclosure, approvalHeldDataLabel, approvalLabels, approvalReviewNote, unverifiedAppWarning } from "@pdpp/display";
import * as hostedUi from "../../../../../../../../reference-implementation/server/hosted-ui.ts";
import { renderPendingGrantConsentHtml, type PendingGrant } from "../../../../../../../../reference-implementation/server/routes/as-consent-ui-helpers.ts";
import { APPROVAL_SECTION_ORDER } from "../../../../../../../../reference-implementation/vendor/display/src/identity/approval-words.ts";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApprovalReview, ConsentApprovalReview, PendingApprovalClient, SingleConsentApprovalArtifact } from "../../../lib/ref-client.ts";
import { ApprovalReview as ApprovalReviewView } from "./approval-review.tsx";
import { requestIdentityUnreadable } from "../../request-identity.ts";

(globalThis as { React?: typeof React }).React = React;

const APPROVAL_BUTTON_RE = /Allow<\/button>/;
const TICK_RE = /<input[^>]*name="confirm_reviewed_decision"[^>]*type="checkbox"|<input[^>]*type="checkbox"[^>]*name="confirm_reviewed_decision"/;
const APPROVAL_CONFIRMATION_RE = /name="approval_confirmation"[^>]*value="approve"/;
const APPROVAL_REVISION_RE =
  /name="approval_review_revision"[^>]*value="reference\.approval-review\.v1:sha256:reviewDigest"/;
const REQUEST_URI_RE = /name="request_uri"[^>]*value="urn:pdpp:pending-consent:dc_reviewed"/;
const NO_APPROVAL_BUTTON_RE = /<button[^>]*>Allow<\/button>/;
const NO_DEVICE_SECRET_RE = /device_code|user_code|params_json/;
const OWNER_DEVICE_CONTROL_RE = /wants full access to your data/;
const OWNER_DEVICE_WARNING_RE = /Allowing this lets it read and manage all your data in DataConnect, as you\./;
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

function render(detail: ApprovalReview, confirm = false, client?: PendingApprovalClient | null, identityUnreadable = false, technical = false, canAllow = true, requestedApprovalId?: string): string {
  return renderToStaticMarkup(React.createElement(ApprovalReviewView, { approveAction: noAction, client, identityUnreadable, confirm, denyAction: noAction, detail, person: { language: "en-US", zone: 0 }, technical, canAllow, requestedApprovalId, now: Date.parse("2026-08-11T12:00:00Z") }));
}

function visibleMarkup(html: string): string {
  return html.replace(/<details\b[\s\S]*?<\/details>/g, "");
}

test("the two approval renderers show one saved review in the same order", () => {
  const saved = artifact();
  const [stream] = saved.resolved_streams;
  assert.ok(stream);
  const review = artifact({ expires_at: null, resolved_streams: [{ ...stream, instance_ids: ["cin_music_primary"] }] });
  const display = { sourceName: "Spotify", streamLabels: { top_artists: "Top artists" }, allStreamsCount: null };
  const detail = consent({ approval_review: review, consent_display: display });
  const pending: PendingGrant = {
    request: { client: review.client },
    review: JSON.parse(JSON.stringify(review)) as PendingGrant["review"],
    reviewRevision: detail.approval_review_revision,
    consentDisplay: display,
  };
  const hosted = renderPendingGrantConsentHtml(pending, detail.request_uri, null, "csrf", "DataConnect", {
    ...hostedUi,
    renderResultState: ({ title, body }) => hostedUi.renderResultState({ title, body }),
  });
  const console = render(detail);
  const blocks = [
    approvalLabels.identity,
    approvalLabels.duration,
    approvalLabels.after,
    approvalHeldDataDisclosure("This app").summary[1]!,
    approvalHeldDataLabel,
    approvalLabels.read,
    approvalReviewNote,
    "Top artists",
    approvalLabels.technical,
    // Until the person ticks, both pages say why Allow waits; the line that sums up what Allow does comes after the tick.
    approvalConfirmFirst,
    `>${approvalLabels.allow}</button>`,
    `>${approvalLabels.deny}</button>`,
  ];
  for (const markup of [hosted, console]) {
    // One data source needs no "1 data source" caption above its list (the summary line still counts it).
    assert.doesNotMatch(markup, />1 data source</);
    let after = 0;
    for (const block of blocks) {
      const at = markup.indexOf(block, after);
      assert.ok(at >= 0, `missing or out of order after offset ${after}: ${block}`);
      after = at + block.length;
    }
  }
});

test("approval copy uses typographic apostrophes for the negative choice", () => {
  assert.equal(approvalLabels.deny, "Don’t allow");
  assert.match(approvalReviewNote, /or don’t allow it\.$/u);
});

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

/** The one checkbox a review has is the person's confirmation; the choices themselves are fixed. */
function withoutConfirmationTick(html: string): string {
  return html.replace(/<input[^>]*name="confirm_reviewed_decision"[^>]*>/g, "");
}

test("the Allow form carries the exact reviewed request uri and revision", () => {
  const html = render(consent());
  assert.match(html, APPROVAL_BUTTON_RE);
  assert.match(html, /An app wants to read Spotify/, "an app that proved nothing is not named in the headline");
  // The confirmation is the person's own tick, unticked as drawn; no hidden field stands in for it.
  assert.match(html, TICK_RE);
  assert.doesNotMatch(html, /name="confirm_reviewed_decision"[^>]*checked|checked[^>]*name="confirm_reviewed_decision"/);
  assert.doesNotMatch(html, APPROVAL_CONFIRMATION_RE);
  assert.doesNotMatch(html, /type="hidden"[^>]*name="confirm_reviewed_decision"|name="confirm_reviewed_decision"[^>]*type="hidden"/);
  assert.match(html, /This is what I want to share\./);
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

const OWNER_DEVICE_REQUEST: ApprovalReview = {
  approval_id: "apr_dev",
  client_id: "client_dev",
  created_at: "2026-08-11T12:00:00.000Z",
  expires_at: "2026-08-11T12:10:00.000Z",
  kind: "owner_device",
  object: "approval_review",
};
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const named = (name: string | null, verified: string | null = null): PendingApprovalClient => ({ display_name: name, registered_at: null, return_host: verified, verified_domain: verified });

// Risk: a device-control request always said "This app", so the owner allowed control of their device without
// knowing which app asked. Oracle: what two different pending requests render.
test("two owner-device requests render distinguishably, naming the app and its id", () => {
  const other: ApprovalReview = { ...OWNER_DEVICE_REQUEST, approval_id: "apr_2", client_id: "client_two" };
  const one = text(render(OWNER_DEVICE_REQUEST, false, named("Desk Helper")));
  const two = text(render(other, false, named("Phone Sync")));
  assert.match(one, /Desk Helper/);
  assert.match(one, /client_dev/);
  assert.match(two, /Phone Sync/);
  assert.match(two, /client_two/);
  assert.doesNotMatch(one, /Phone Sync|client_two/);
  // Two apps that gave the same name are told apart by their ids.
  assert.notEqual(text(render(OWNER_DEVICE_REQUEST, false, named("Desk Helper"))), text(render(other, false, named("Desk Helper"))));
  // An app that gave no name is not given one.
  assert.match(text(render(OWNER_DEVICE_REQUEST, false, named(null))), /gave no name/);
  // An owner-device request carries no app facts by design, so it is never "could not check", even when the list failed.
  assert.equal(requestIdentityUnreadable({ client: null, client_id: OWNER_DEVICE_REQUEST.client_id, kind: OWNER_DEVICE_REQUEST.kind }, true), false);
  const unread = text(render(OWNER_DEVICE_REQUEST, false, null, false));
  assert.match(unread, /An app that gave no name\./);
  assert.match(unread, /client_dev/);
});

test("an app’s own name is not shown as proof of who is asking; only a verified domain is", () => {
  assert.match(text(render(OWNER_DEVICE_REQUEST, false, named("Desk Helper"))), /Says it is Desk Helper\./);
  const verified = text(render(OWNER_DEVICE_REQUEST, false, named("Desk Helper", "desk.example")));
  assert.match(verified, /Desk Helper · verified at desk\.example/);
  assert.doesNotMatch(verified, /not checked/);
});

// Risk: the console learns no user code (the list never carries it), so the owner types the code their device
// shows; the server accepts the approval only when it matches. Oracle: the confirmation form the owner gets.
test("allowing an owner-device request asks for the code the device shows, and shows no code itself", () => {
  const first = render(OWNER_DEVICE_REQUEST, false, named("Desk Helper"));
  assert.match(first, /confirm=1/);
  assert.match(text(first), /Request expires Aug\s11\sat\s12:10\sPM\./, "a request that lives for minutes says the time");
  assert.doesNotMatch(first, /name="typed_code"/);
  const confirm = render(OWNER_DEVICE_REQUEST, true, named("Desk Helper"));
  assert.match(confirm, /<input(?=[^>]*name="typed_code")(?=[^>]*required)[^>]*>/);
  assert.match(text(confirm), /Code shown on your device/);
  assert.match(text(confirm), /Desk Helper will be able to read and manage all your data\./, "the last question says what the first page said");
  assert.match(confirm, /name="approval_id"[^>]*value="apr_dev"/);
  assert.doesNotMatch(confirm, /user_code/);
});

test("an owner-device request the page cannot tie to the one asked for cannot be allowed", () => {
  // The page always passes the id it was opened for; here that is the request it found.
  const opened = OWNER_DEVICE_REQUEST.approval_id;
  for (const html of [render(OWNER_DEVICE_REQUEST, false, named("Desk Helper"), false, false, false, opened), render(OWNER_DEVICE_REQUEST, true, named("Desk Helper"), false, false, false, opened)]) {
    assert.ok(!(/>Allow</.test(html) || /confirm=1/.test(html) || /name="typed_code"/.test(html)), "no way to allow");
    assert.match(text(html), /can’t confirm which request this is/);
    assert.match(text(html), new RegExp(approvalLabels.deny.replace("'", "['’]")));
    assert.match(html, new RegExp(`name="approval_id"[^>]*value="${opened}"`));
  }
  // Opened for a different request than the one found, with nothing to tell its kind: no way to answer it here.
  const other = render(OWNER_DEVICE_REQUEST, false, named("Desk Helper"), false, false, false, "apr_other");
  assert.ok(!(/>Allow</.test(other) || /confirm=1/.test(other)), "no way to allow");
  assert.doesNotMatch(text(other), new RegExp(approvalLabels.deny.replace("'", "['’]")));
  assert.doesNotMatch(other, /name="approval_id"/);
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
      person: { language: "en-US", zone: 0 },
      denyAction: noAction,
      detail: renamed,
      nameSource: () => "Spotify Music",
      now: Date.parse("2026-08-11T12:00:00Z"),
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
      registered_at: "2026-08-11T11:57:00Z",
      return_host: "tools.example",
      verified_domain: null,
    })
  );
  assert.match(html, /After you approve, you go back to tools\.example\./);
  assert.doesNotMatch(html, /Registered 3 minutes ago/);
  assert.doesNotMatch(html, /not verified/);
  assert.doesNotMatch(html, /\/cb|code=|state=/);
});

test("when who is asking cannot be read, the review page says so instead of guessing", () => {
  const nameless = consent({
    approval_review: artifact({ client: { client_display: null, client_id: "cli_unknown", registration_mode: "dynamic" } }),
  });
  assert.match(visibleMarkup(render(nameless, false, null, true)), /DataConnect can’t tell where you go after you approve\./);
  assert.doesNotMatch(visibleMarkup(render(nameless, false, null, false)), /can’t tell where you go/);
});

test("the review headline names the service and the decision bar counts the accounts", () => {
  const [stream] = artifact().resolved_streams;
  assert.ok(stream);
  assert.deepEqual(stream.instance_ids, ["cin_music_primary", "cin_music_backup"]);
  const oneAccount = consent({ approval_review: artifact({ resolved_streams: [{ ...stream, instance_ids: ["cin_music_primary"] }] }) });
  assert.match(render(oneAccount), /<h1[^>]*>An app wants to read Spotify<\/h1>/);
  assert.match(render(consent()), /<h1[^>]*>An app wants to read Spotify<\/h1>/);
  assert.match(render(consent()), /data-approval-summary="[^"]*">2 data sources/);
});

test("a single-source review whose client could not be read states the name only as what the app says it is", () => {
  // The saved review still holds the name the request gave; it is not a successful read of who is asking now.
  const html = visibleMarkup(render(consent(), false, null, true));
  assert.match(html, /Says it is Concert Finder\./);
  assert.match(html, /DataConnect can’t tell where you go after you approve\./);
  assert.match(html, /Approve only if you started this yourself a moment ago\./);
  assert.doesNotMatch(html, /Could not check who is asking|No address given|go back to|verified at/);
  // Nothing else on the page presents the request's own name as if it had been checked: headline, purpose, copies, retention.
  assert.doesNotMatch(html.replace(/Says it is Concert Finder\./g, ""), /Concert Finder/, "the claimed name appears only in 'Says it is'");
  assert.match(html, /<h1[^>]*>An app wants to read Spotify<\/h1>/, "the headline names no app");
  const withApp = render(consent(), false, null, false);
  assert.match(withApp, /<h1[^>]*>An app wants to read Spotify<\/h1>/, "a checked request from an app that proved nothing still names no app in the headline");
  assert.match(visibleMarkup(withApp), /Says it is Concert Finder\./, "its claimed name stays in Who is asking");
  // The button says Allow in every state; the app's name is never on it.
  for (const markup of [withApp, render(consent(), false, null, true)]) {
    assert.doesNotMatch(markup, /aria-label="Allow /, "Allow carries no label of its own");
    assert.match(markup, />Allow</, "Allow says Allow");
  }
});

// Risk: a name an app gave about itself became the headline DataConnect states, with a smaller section under it saying the
// name was not verified. Oracle: the headline of the review page, for an app that proved nothing and one whose identity
// document DataConnect fetched from its own address.
test("the review headline names an app only when DataConnect verified its address", () => {
  const original = artifact();
  const verified = consent({
    approval_review: artifact({ client: { ...original.client, client_id: "https://concert.example/id.json", registration_mode: "client_id_metadata_document" } }),
  });
  assert.match(render(verified, false, named("Concert Finder", "concert.example")), /<h1[^>]*>Concert Finder wants to read Spotify<\/h1>/);
  assert.match(render(verified, false, named("Concert Finder")), /<h1[^>]*>An app wants to read Spotify<\/h1>/, "no address was verified");
  assert.match(render(verified, false, named("Concert Finder", "concert.example"), true), /<h1[^>]*>An app wants to read Spotify<\/h1>/, "the request could not be checked");
  // The purpose sentence has the same subject as the headline: the name only when it is vouched for.
  assert.match(visibleMarkup(render(verified, false, named("Concert Finder", "concert.example"))), /Concert Finder says: “Train a concert-ranking model\.”/);
  const unproven = visibleMarkup(render(verified, false, named("Concert Finder")));
  assert.match(unproven, /This app says: “Train a concert-ranking model\.”/);
  assert.doesNotMatch(unproven, /Concert Finder says/);
});

test("the reason who is asking was not checked, and the name the app gave, go in technical details", () => {
  const unchecked = visibleMarkup(render(consent(), false, null, true, true));
  assert.match(unchecked, /could not be read, so who is asking was not checked/);
  assert.match(unchecked, /Concert Finder/, "the claimed name is under technical details");
  assert.doesNotMatch(visibleMarkup(render(consent(), false, null, false, true)), /who is asking was not checked/);
  assert.doesNotMatch(visibleMarkup(render(consent(), false, null, true)), /could not be read/);
});

test("the review page does not label the app website as a return destination", () => {
  const original = artifact();
  const detail = consent({
    approval_review: artifact({
      client: { ...original.client, client_display: { name: "Concert Finder", uri: "https://website.example.test" } },
    }),
  });
  const visible = visibleMarkup(render(detail));
  assert.equal(visible.includes("After you approve, you go back to website.example.test"), false);
});

test("a verified domain the server sends is not shown when the request’s own client id is not an https address", () => {
  const dynamic = consent({
    approval_review: artifact({ client: { client_display: null, client_id: "cli_unknown", registration_mode: "dynamic" } }),
  });
  const claimed = { display_name: null, registered_at: null, return_host: "tools.example", verified_domain: "claude.ai" };
  const html = visibleMarkup(render(dynamic, false, claimed));
  assert.doesNotMatch(html, /verified domain/);
  assert.match(html, /After you approve, you go back to tools\.example\./);
  assert.match(html, /Approve only if you started this yourself a moment ago/);
});

test("an HTTPS display id without verification evidence retains the identity warning", () => {
  const original = artifact();
  const detail = consent({ approval_review: artifact({ client: { ...original.client, client_id: "https://app.example/client.json" } }) });
  for (const confirm of [false, true]) {
    const visible = visibleMarkup(render(detail, confirm));
    assert.doesNotMatch(visible, /not verified/);
    assert.match(visible, /Approve only if you started this yourself a moment ago/);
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
  for (const fact of [/Concert Finder/, /Spotify/, /Top artists/, /Until Aug\s11,\s2026,\s12:10\sPM\sUTC\./, /may keep what it has already read/]) {
    assert.match(visible, fact, `${fact}`);
  }
  assert.match(visible, /2 specific records/);
  assert.match(visible, /Fields: Name, Popularity/);
  assert.match(visible, /Jan\u00a01,\u00a02026/);
  assert.ok(visible.includes("What it can read"));
  assert.ok(visible.includes(approvalLabels.duration));
  assert.ok(visible.includes(approvalCopies("This app")), "an app that proved nothing is \"this app\" in the sentences, as it is \"An app\" in the headline");
  assert.ok(visible.includes(unverifiedAppWarning));
});

test("review mode shows the choices as made: no ticks, no select-all, no filter box for a small request", () => {
  const html = withoutConfirmationTick(visibleMarkup(render(consent())));
  assert.doesNotMatch(html, /type="checkbox"|Select all|Find a data source/);
  assert.match(html, /What it can read/);
  // The terms come before the sources, so the pinned Allow never comes before them.
  const expected = APPROVAL_SECTION_ORDER.map(section => approvalLabels[section]);
  const headings = Array.from(html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g), ([, heading]) => heading)
    .filter(heading => heading !== undefined && expected.includes(heading));
  assert.deepEqual(headings, expected);
  assert.ok(html.indexOf(approvalLabels.read) < html.indexOf("Allow</button>"));
});

test("a review of more than 12 data sources gets a filter box and still no ticks", () => {
  const ids = Array.from({ length: 13 }, (_, index) => `cin_${index}`);
  const base = artifact();
  const detail = consent({
    approval_review: artifact({ resolved_streams: [{ ...base.resolved_streams[0]!, instance_ids: ids }] }),
  });
  const html = withoutConfirmationTick(visibleMarkup(render(detail)));
  assert.match(html, /Find a data source/);
  assert.match(html, /13 data sources/);
  assert.doesNotMatch(html, /type="checkbox"|Select all/);
});

test("a request for one named account shows the Data sources name", () => {
  const base = artifact();
  const detail = consent({
    approval_review: artifact({ resolved_streams: [{ ...base.resolved_streams[0]!, instance_ids: ["cin_music_primary"] }] }),
    consent_display: { accounts: ["Spotify · work@example.com"], sourceName: "Spotify", streamLabels: {} },
  });
  const html = visibleMarkup(render(detail));
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    const label = [...doc.querySelectorAll("bdi")].find((node) => node.textContent === "Spotify · work@example.com");
    assert.ok(label, "the visible account name remains intact");
    assert.equal(label.querySelector("[data-source-address]")?.textContent, "work@example.com");
    assert.equal(label.querySelectorAll("wbr").length, 0);
    // React adds an inline script for forms; the check is on what a person can read, so script elements are left out.
    for (const script of doc.querySelectorAll("script")) script.remove();
    assert.doesNotMatch(doc.body.textContent ?? "", /cin_music_primary|javascript:|data:text\/html/u);
    assert.equal(doc.querySelector('a[href^="javascript:"], a[href^="data:"]'), null);
  } finally {
    dom.window.close();
  }
});

// Risk: the registered time on the technical page was worded in UTC and en-US whatever the viewer's clock said.
test("the registered time on the technical page is worded in the viewer’s own day and language", () => {
  const technicalFor = (person: { language: string; zone: string | number }, registered_at: string) =>
    visibleMarkup(renderToStaticMarkup(React.createElement(ApprovalReviewView, {
      approveAction: noAction,
      client: { display_name: null, registered_at, return_host: "tools.example", verified_domain: null },
      confirm: false,
      denyAction: noAction,
      detail: consent(),
      now: Date.parse("2026-12-08T20:00:00Z"),
      person,
      technical: true,
    }))).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  assert.match(technicalFor({ language: "en-US", zone: "America/Los_Angeles" }, "2026-11-30T03:00:00Z"), /Registered Nov 29/);
  assert.match(technicalFor({ language: "en-US", zone: 0 }, "2026-11-30T03:00:00Z"), /Registered Nov 30/);
  assert.match(technicalFor({ language: "en-GB", zone: "Asia/Tokyo" }, "2026-11-30T20:00:00Z"), /Registered 1 Dec/);
});

test("a return place that cannot be read is said in words on the review and shown as sent only under Technical details", () => {
  const client: PendingApprovalClient = { display_name: "Notes", registered_at: null, return_host: "exa mple.com", verified_domain: null };
  const review = render(consent(), false, client);
  assert.ok(review.includes("DataConnect can’t tell where you go after you approve.") || review.includes("DataConnect can&#39;t tell where you go after you approve."));
  assert.doesNotMatch(review, /exa mple|No address given/, "the review’s words never show the text as sent");
  const technical = render(consent(), false, client, false, true);
  assert.match(technical, /<p>Return host as sent: <bdi>exa mple\.com<\/bdi><\/p>/, "under Technical details, as plain text");
  assert.doesNotMatch(technical, /href="[^"]*exa mple/, "never a link");
});
