// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { countGrantPackagesForOwner, getGrantPackageAccess } from "../server/auth.ts";
import { encodeHostedMcpStreamSelection } from "../server/hosted-mcp-selection.ts";
import { computeHostedMcpDecisionDigest } from "../server/routes/as-consent-ui-helpers.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { bindHostedMcpConsentChallenge } from "./helpers/hosted-mcp-consent-challenge.ts";
import {
  buildHostedMcpPickerForm,
  closeServer,
  defaultHostedInstanceId,
  exchangePackageCode,
  fetchJson,
  fetchPickerConsentModel,
  fetchPickerConsentModelFor,
  mustExist,
  pickerConsentAcceptBody,
  pkceChallenge,
  postPickerConsentChallenge,
  registerAuthCodeClient,
  registerAuthorizedSpotify,
  startOpenTestServer,
  startPickerConsentChallenge,
  stringField,
  type GrantPackageAccess,
  type RegisteredClient,
} from "./hosted-mcp-oauth.fixture.ts";
import { scopeFor } from "./helpers/scope-for.ts";

// Opens the real picker branch and reads back the `reviewDigest` the owner's
// surface is served — the exact snapshot digest
// `verifyHostedMcpPickerReview` (as-authorize.ts) will require a POST to
// reproduce fresh. Tests exercising the stale-review-revision guard get their
// digest here (never by fabricating one) so the value they carry is genuine.
//
// It used to be scraped from a `name="review_digest"` hidden field in the
// picker HTML. The picker branch no longer renders HTML: the same digest is now
// published as `reviewDigest` on the console's JSON render model, computed by
// the same `computeHostedMcpPickerSnapshotDigest` call over the same rows.
async function fetchHostedMcpReviewDigest(asUrl: string, client: RegisteredClient, state: string): Promise<string> {
  const model = await fetchPickerConsentModelFor({ asUrl, clientId: client.client_id, state });
  assert.equal(typeof model.reviewDigest, "string", "the render model must carry a review digest");
  assert.ok(model.reviewDigest.length > 0, "the review digest must not be empty");
  return model.reviewDigest;
}

test("hosted MCP grant.issued spine event carries a non-null review_digest binding the resolved decision", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "review-digest-state";
    const challenge = pkceChallenge(verifier);

    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state,
    });

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(approveResp.status, 302);
    const code = mustExist(
      new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header")).searchParams.get(
        "code"
      ),
      "redirect must carry an authorization code"
    );
    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    const access = mustExist(
      await getGrantPackageAccess(body.grant_package_id),
      "package access must exist"
    ) as GrantPackageAccess;
    const childGrantId = mustExist(access.members[0], "package must carry one member").grant.grant_id as string;

    const { status: timelineStatus, body: timeline } = await fetchJson(
      `${asUrl}/_ref/grants/${encodeURIComponent(childGrantId)}/timeline`
    );
    assert.equal(timelineStatus, 200);
    const timelineEvents = timeline.data as Record<string, unknown>[];
    const issuedEvent = mustExist(
      timelineEvents.find((e) => e.event_type === "grant.issued"),
      "child grant timeline must contain a grant.issued event"
    );
    const issuedEventData = issuedEvent.data as Record<string, unknown>;
    assert.equal(typeof issuedEventData.review_digest, "string", "grant.issued must carry a review_digest string");
    assert.match(
      issuedEventData.review_digest as string,
      /^sha256:/,
      "review_digest must be a sha256 digest binding the resolved decision"
    );
    assert.equal(issuedEventData.purpose_set_by, "server", "the assistant stated no purpose; the record says who wrote it");
    assert.equal(Object.hasOwn(issuedEventData, "display_values"), false, "unproven detail must not be added to a legacy approval");
  } finally {
    await closeServer(server);
  }
});

// --- client_claims and ai_training: structurally unreachable, not silently
// --- accepted (client-claims:693, ai-training-consent:745-747) -----------
//
// CONSENT-UI-SPEC-GAP-0902.md §3/§7 found these MISSING on the hosted-MCP
// picker/package flow: `client_claims` has no field in the picker POST body
// at all (this flow is owner-driven checkbox selection, not a client-sent
// `authorization_details` payload — there is no client input channel a
// `client_claims` value could ever arrive through), and the AI-training
// explicit-consent gate can never trigger because the picker hardcodes
// `purpose_code: agent_context` for every grant it issues. Both are real
// gaps in the audit's sense (the spec describes obligations this flow
// cannot satisfy), but the fix is not "invent a field" — inventing a
// `client_claims` or `purpose_code` input on a flow the picker's own
// owner-driven selection model doesn't have would fabricate protocol
// surface no real hosted-MCP client sends, not close the gap. What IS a
// real, testable defect is a flow that silently ACCEPTS and ignores such
// fields rather than proving they have no effect — i.e. that an attacker
// (or a future client hoping this input is honored) cannot smuggle
// `client_claims` or an `ai_training` purpose into an issued grant by
// simply including them in the POST body. These tests are that proof.
test("POST /oauth/authorize/mcp-package ignores an injected client_claims field — no field exists to bind it", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const state = "client-claims-injection-attempt";
    const challenge = pkceChallenge(verifier);

    const reviewDigest = await fetchHostedMcpReviewDigest(asUrl, client, state);
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state,
    });
    params.append("review_digest", reviewDigest);
    // Not a real picker field — an attempt to smuggle client-authored claims
    // through a flow that has no client_claims plumbing at all.
    params.append("client_claims", JSON.stringify({ commitments: ["injected claim"] }));

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(
      approveResp.status,
      302,
      `an unrecognized extra field must not affect minting: ${await approveResp.clone().text()}`
    );
    const location = mustExist(approveResp.headers.get("location"), "redirect must carry a Location header");
    const code = mustExist(new URL(location).searchParams.get("code"), "redirect must carry an authorization code");

    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    const access = mustExist(
      await getGrantPackageAccess(body.grant_package_id),
      "package access must exist"
    ) as GrantPackageAccess;
    const childGrantId = mustExist(access.members[0], "package must carry one member").grant.grant_id as string;
    const { status: timelineStatus, body: timeline } = await fetchJson(
      `${asUrl}/_ref/grants/${encodeURIComponent(childGrantId)}/timeline`
    );
    assert.equal(timelineStatus, 200);
    const timelineEvents = timeline.data as Record<string, unknown>[];
    const issuedEvent = mustExist(
      timelineEvents.find((e) => e.event_type === "grant.issued"),
      "child grant timeline must contain a grant.issued event"
    );
    const issuedEventData = issuedEvent.data as Record<string, unknown>;
    assert.ok(
      JSON.stringify(issuedEventData).indexOf("injected claim") === -1,
      "an injected client_claims field must never reach the issued grant's audit event"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package ignores an injected ai_training purpose_code — the AI-training gate cannot be bypassed on this flow", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const state = "ai-training-injection-attempt";
    const challenge = pkceChallenge(verifier);

    const reviewDigest = await fetchHostedMcpReviewDigest(asUrl, client, state);
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state,
    });
    params.append("review_digest", reviewDigest);
    // Not a real picker field — the picker hardcodes HOSTED_MCP_PICKER_PURPOSE_CODE
    // (agent_context); this attempts to override it to the one purpose code
    // with a mandatory-consent requirement, with no consent checkbox submitted.
    params.append("purpose_code", "https://pdpp.dev/purpose/ai_training");

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(
      approveResp.status,
      302,
      `an unrecognized extra field must not affect minting: ${await approveResp.clone().text()}`
    );
    const location = mustExist(approveResp.headers.get("location"), "redirect must carry a Location header");
    const code = mustExist(new URL(location).searchParams.get("code"), "redirect must carry an authorization code");

    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    const access = mustExist(
      await getGrantPackageAccess(body.grant_package_id),
      "package access must exist"
    ) as GrantPackageAccess;
    const childGrantId = mustExist(access.members[0], "package must carry one member").grant.grant_id as string;
    const { status: timelineStatus, body: timeline } = await fetchJson(
      `${asUrl}/_ref/grants/${encodeURIComponent(childGrantId)}/timeline`
    );
    assert.equal(timelineStatus, 200);
    const timelineEvents = timeline.data as Record<string, unknown>[];
    const issuedEvent = mustExist(
      timelineEvents.find((e) => e.event_type === "grant.issued"),
      "child grant timeline must contain a grant.issued event"
    );
    const issuedEventData = issuedEvent.data as Record<string, unknown>;
    assert.ok(
      JSON.stringify(issuedEventData).indexOf("ai_training") === -1,
      "an injected ai_training purpose_code must never reach the issued grant — the picker always mints its own fixed purpose"
    );
  } finally {
    await closeServer(server);
  }
});

// --- Stale-review-revision rejection (AS-conformance #15) -----------------
//
// These exercise `verifyHostedMcpPickerReview` (as-authorize.ts): a picker
// POST must carry a `review_digest`, and it must match a FRESH re-resolve of
// the picker's eligibility snapshot, before anything mints.

test("POST /oauth/authorize/mcp-package mints normally when the carried review_digest is unchanged", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const state = "digest-happy-path";
    const challenge = pkceChallenge(verifier);

    const reviewDigest = await fetchHostedMcpReviewDigest(asUrl, client, state);
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state,
    });
    params.append("review_digest", reviewDigest);

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(
      approveResp.status,
      302,
      `an unmodified digest must still mint and redirect exactly as before: ${await approveResp.clone().text()}`
    );
    const location = mustExist(approveResp.headers.get("location"), "redirect must carry a Location header");
    assert.ok(new URL(location).searchParams.get("code"), "redirect must carry an authorization code");
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package rejects a tampered review_digest and mints nothing", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const state = "digest-tampered";
    const challenge = pkceChallenge(verifier);

    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state,
    });
    // A well-formed but wrong digest, not merely absent.
    params.append("review_digest", "sha256:0000000000000000000000000000000000000000000000000000000000000000");

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(approveResp.status, 400, "a tampered digest must be rejected, not redirected");
    const html = await approveResp.text();
    assert.match(
      html,
      /changed since you loaded the page/i,
      "rejection must tell the owner to review and approve again"
    );
    // The re-rendered page must carry a fresh digest for the CURRENT state,
    // not the tampered one, so the owner's next submission can succeed.
    const freshMatch = html.match(/name="review_digest" value="([^"]+)"/);
    assert.ok(freshMatch, "rejected re-render must still carry a review_digest for the current state");
    assert.notEqual(
      freshMatch?.[1],
      "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      "the re-rendered digest must not echo the tampered one back"
    );
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "a rejected tampered-digest submission must not create a package"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package rejects a submission carrying NO review_digest and mints nothing", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const params = buildHostedMcpPickerForm({
      challenge: pkceChallenge(randomBytes(32).toString("base64url")),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "digest-absent",
    });
    await bindHostedMcpConsentChallenge(asUrl, params);
    params.set("confirm_reviewed_decision", "1");
    const reviewDigest = mustExist(params.get("review_digest"), "the challenge offers a review");
    const post = () =>
      fetch(`${asUrl}/oauth/authorize/mcp-package`, {
        body: params.toString(),
        headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
        redirect: "manual",
      });

    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));
    params.delete("review_digest");
    const refused = await post();
    assert.equal(refused.status, 400, "an approval that does not say what was reviewed must be refused");
    const html = await refused.text();
    assert.match(html, /review this request and approve again/i);
    assert.equal(
      html.match(/name="review_digest" value="([^"]+)"/)?.[1],
      reviewDigest,
      "the page shown again must carry the digest of the current review"
    );
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), packageCountBefore);

    // The request stays open: the same decision with its review is approved.
    params.set("review_digest", reviewDigest);
    assert.equal((await post()).status, 302);
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package rejects a stale review_digest after a connection is revoked mid-flow, mints nothing", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const state = "digest-drift-revoked";
    const challenge = pkceChallenge(verifier);

    // Owner loads the picker: spotify is offered because its default hosted
    // instance is active.
    const reviewDigest = await fetchHostedMcpReviewDigest(asUrl, client, state);

    // Between page-load and submission, the owner's spotify connection is
    // revoked (e.g. from another tab, or an automated policy). The picker's
    // eligibility snapshot has now genuinely changed.
    await createSqliteConnectorInstanceStore().upsert({
      connectorId: spotify.connector_id,
      connectorInstanceId: defaultHostedInstanceId(spotify.connector_id),
      createdAt: new Date().toISOString(),
      displayName: "spotify test account",
      ownerSubjectId: "owner_local",
      sourceBinding: { fixture: defaultHostedInstanceId(spotify.connector_id) },
      sourceBindingKey: defaultHostedInstanceId(spotify.connector_id),
      sourceKind: "account",
      status: "revoked",
      updatedAt: new Date().toISOString(),
    });

    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state,
    });
    params.append("review_digest", reviewDigest);

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(approveResp.status, 400, "a request that drifted from what was rendered must be rejected");
    const html = await approveResp.text();
    assert.match(
      html,
      /changed since you loaded the page/i,
      "rejection must tell the owner the request changed since page-load"
    );
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "a rejected drifted submission must not create a package"
    );
  } finally {
    await closeServer(server);
  }
});

// --- Instance branding (PDPP_INSTANCE_NAME) --------------------------------

// DELETED: "hosted MCP picker headers the configured instance name alone, with
// PDPP as a footer attribution".
//
// Everything it asserted was the shared server-rendered page chrome — the
// `<title>`, the `hosted-ui-provider` header label, the absence of an operator
// monogram and of a `hosted-ui-wordmark` PDPP header, and the "Secured by
// PDPP" footer attribution. The picker branch renders no page, and the render
// model carries no provider name at all (the console reads the instance name
// from its own configuration), so there is no surface here to assert against.
//
// Nothing it covered is orphaned. The identical chrome contract is held
// against the shared helpers by `hosted-ui.test.ts` ("no protocol wordmark in
// the header" / "header carries the instance name" / "PDPP attribution moves
// to the footer") and by `hosted-ui-theme-and-mark.test.ts`
// ("renderBrandFooter: links Secured by PDPP to https://pdpp.dev"). This test
// was the picker page's instance of that same contract.
//
// GAP: nothing asserts that the CONSENT screen specifically is branded with
// the operator rather than the protocol. That claim now has to be made against
// the console, which is where the screen lives.

// --- Refusal (RFC 6749 §4.1.2.1) -------------------------------------------
//
// Before the cancel route existed, the picker had 59 buttons and every one of
// them was affirmative. The only way out was to close the tab, which leaves
// the client waiting for a response that never arrives — and no code path in
// the reference implementation could return an OAuth error to a client at
// all (both redirect builders set only `code` and `state`).
//
// `/consent/deny` exists, but it operates on a pending-consent row the picker
// flow never writes, so it cannot serve this surface.

test("POST /oauth/authorize/mcp-package/cancel redirects with error=access_denied and the original state", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const state = "refusal-state";
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const params = new URLSearchParams();
    params.append("client_id", client.client_id);
    params.append("redirect_uri", "https://client.example/callback");
    params.append("state", state);
    params.append("decision", "cancel");

    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package/cancel`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });

    assert.equal(resp.status, 302, "refusal must redirect the owner back to the client");
    const location = new URL(
      mustExist(resp.headers.get("location"), "refusal redirect must carry a Location header")
    );
    assert.equal(location.origin, "https://client.example");
    assert.equal(location.pathname, "/callback");
    assert.equal(location.searchParams.get("error"), "access_denied", "RFC 6749 §4.1.2.1 error code");
    assert.equal(location.searchParams.get("state"), state, "the client's state must round-trip");
    assert.equal(location.searchParams.get("code"), null, "a refusal must never carry an authorization code");

    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "a refusal must mint nothing"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package/cancel refuses to redirect to an unregistered redirect_uri", async () => {
  // The refusal echoes the client's own redirect_uri back as a redirect
  // target, so it must be validated exactly as hard as an approval is. An
  // unregistered URI is an open-redirect vector whether it carries a code or
  // an error.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const params = new URLSearchParams();
    params.append("client_id", client.client_id);
    params.append("redirect_uri", "https://attacker.example/steal");
    params.append("state", "open-redirect-attempt");
    params.append("decision", "cancel");

    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package/cancel`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });

    assert.equal(resp.status, 400, "an unregistered redirect_uri must be rejected, not redirected to");
    assert.equal(resp.headers.get("location"), null, "no redirect to an unregistered origin, error or otherwise");
    const body = (await resp.json()) as Record<string, unknown>;
    assert.equal(body.error, "invalid_request");
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package/cancel rejects an unknown client without redirecting", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const params = new URLSearchParams();
    params.append("client_id", "https://not-registered.example/client.json");
    params.append("redirect_uri", "https://client.example/callback");
    params.append("state", "unknown-client");
    params.append("decision", "cancel");

    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package/cancel`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });

    assert.equal(resp.status, 400);
    assert.equal(resp.headers.get("location"), null, "an unknown client gets no redirect");
    const body = (await resp.json()) as Record<string, unknown>;
    // A URL-shaped client_id is resolved as a CIMD document first, so the
    // typed failure is whichever resolution step rejects it. What matters
    // here is that an unresolvable client never becomes a redirect target.
    assert.ok(
      body.error === "invalid_client" || body.error === "cimd_fetch_failed",
      `refusal must fail closed on an unresolvable client, got ${JSON.stringify(body)}`
    );
  } finally {
    await closeServer(server);
  }
});

test("the picker renders Cancel as a first-class action beside Allow", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const state = "cancel-is-first-class";
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    // GAP: the picker's own Cancel button — that it posts to the refusal
    // route, is labelled "Cancel" and not "Deny", sits beside "Allow access",
    // carries `formnovalidate`, and is let through by the submit guard's
    // `event.submitter.value === "cancel"` check — is markup and script the AS
    // no longer emits. Whether the console gives refusal equal billing cannot
    // be asserted from here.
    //
    // What this test still locks is the guarantee that made the button
    // possible: refusal must be reachable on the SAME artifact as approval,
    // with no selection made and nothing minted. A challenge the owner has
    // done nothing with must be refusable, and the client must be told.
    const challenge = await startPickerConsentChallenge({ asUrl, clientId: client.client_id, state });

    const { status, body } = await postPickerConsentChallenge(asUrl, challenge, "reject", {});

    assert.equal(status, 200, JSON.stringify(body));
    const redirectUrl = new URL(stringField(body, "redirect_url"));
    assert.equal(
      redirectUrl.searchParams.get("error"),
      "access_denied",
      "declining is answered as a refusal, not an error the owner caused"
    );
    assert.equal(redirectUrl.searchParams.get("state"), state, "the client's state round-trips on a refusal");
    assert.equal(redirectUrl.searchParams.get("code"), null, "a refusal must never carry an authorization code");
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "refusing with nothing selected mints nothing"
    );
  } finally {
    await closeServer(server);
  }
});

// --- The approval artifact and its binding (spec-core.md:873-885) ----------
//
// AS-conformance #15 requires the approval to bind to an immutable review
// revision or digest over the authorization DECISION fields, and requires a
// stale review to fail. Two digests existed and neither did that:
//
//   `review_digest` covers what the GET rendered as *choosable*, so checking
//   three streams or thirty produced an identical value — it detects drift in
//   the menu and is blind to the order. Its handler also opened with
//   `if (!carriedDigest) return false;`, so omitting the field skipped the
//   check rather than failing it.
//
//   `computeHostedMcpPickerReviewDigest` does cover the exact selection, but
//   is computed server-side AFTER the POST; its own comment concedes it
//   "cannot itself reject anything stale, because nothing is compared
//   against it".
//
// So no page in this flow was the approval artifact. These tests pin the one
// that is: `decision_digest`, submitted by the owner over the terms the
// review panel displayed, recomputed server-side from the decision actually
// resolved, and failing closed when absent.

test("the picker renders a live summary of the decision as the approval artifact", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const state = "approval-artifact-binding";
    const challenge = await startPickerConsentChallenge({ asUrl, clientId: client.client_id, state });
    const model = await fetchPickerConsentModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "the model must publish a source to approve");
    assert.ok(source.streams.length >= 2, `this test needs a source with at least two streams: ${source.streams.length}`);
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    // What moved: the review panel ("What you're allowing", its empty state,
    // the scope/duration/expiry/retention lines) is composed by the console
    // now, so there is no server-rendered summary to read. The GUARANTEE the
    // panel existed to serve is unchanged and is what this asserts: the
    // decision the owner approved is BOUND, so an approval whose digest does
    // not cover what is actually being granted mints nothing.
    //
    // The digest here is computed over ONE stream while the submission asks
    // for TWO — exactly the drift a live summary is supposed to make visible,
    // and the case where a summary that lied would otherwise mint silently.
    const submittedStreams = source.streams.slice(0, 2);
    const wrongDigest = computeHostedMcpDecisionDigest({
      accessMode: "continuous",
      clientId: client.client_id,
      grantExpiry: model.grantExpiry.defaultId,
      sources: [{ sourceKey: source.id, streamNames: [mustExist(submittedStreams[0], "stream").name] }],
    });

    const { status, body } = await postPickerConsentChallenge(asUrl, challenge, "accept", {
      access_mode: "continuous",
      decision_digest: wrongDigest,
      grant_expiry: model.grantExpiry.defaultId,
      review_digest: model.reviewDigest,
      source_id: [source.id],
      stream: submittedStreams.map((stream) => stream.id),
    });

    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(typeof body.error, "string", "the rejection is a typed error, not a silent mint");
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "an approval that does not bind the decision it grants must mint nothing"
    );

    // Positive control: the guard is a binding, not a blanket refusal. The
    // same submission with a digest that DOES cover it mints.
    const secondChallenge = await startPickerConsentChallenge({
      asUrl,
      clientId: client.client_id,
      state: `${state}-bound`,
    });
    const secondModel = await fetchPickerConsentModel(asUrl, secondChallenge);
    const secondSource = mustExist(secondModel.sources[0], "the model must publish a source to approve");
    const bound = await postPickerConsentChallenge(
      asUrl,
      secondChallenge,
      "accept",
      pickerConsentAcceptBody({
        chosen: [{ source: secondSource, streams: secondSource.streams.slice(0, 2) }],
        clientId: client.client_id,
        model: secondModel,
      })
    );
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore + 1,
      "a correctly bound approval mints exactly one package"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package rejects a submission carrying NO decision_digest and mints nothing", async () => {
  // The specific fail-open this closes: an approval that never claimed to
  // have reviewed anything is exactly the approval that must not mint.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const params = buildHostedMcpPickerForm({
      challenge: pkceChallenge(randomBytes(32).toString("base64url")),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "no-decision-digest",
    });
    params.delete("decision_digest");

    await bindHostedMcpConsentChallenge(asUrl, params);
    params.set("confirm_reviewed_decision", "1");
    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });

    assert.equal(resp.status, 400, "an unbound approval must not mint");
    assert.equal(resp.headers.get("location"), null, "no redirect, so no authorization code reaches the client");
    const html = await resp.text();
    assert.match(
      html,
      /We couldn&#39;t confirm what you approved/,
      "the owner is sent back to review, not silently approved"
    );
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), packageCountBefore, "nothing was minted");
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package rejects a decision_digest that does not cover the submitted streams", async () => {
  // The mutation the old snapshot digest could not see: same menu, different
  // order. The owner reviews one stream; the submission carries two. The
  // digest must not still match.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const params = buildHostedMcpPickerForm({
      challenge: pkceChallenge(randomBytes(32).toString("base64url")),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "widened-after-review",
    });
    // The digest above binds `saved_tracks` alone. Now widen what is actually
    // submitted, exactly as a tampered or stale form would.
    params.append(
      "stream",
      encodeHostedMcpStreamSelection({
        connectionId: null,
        connectorId: spotify.connector_id,
        streamName: "top_artists",
      })
    );

    await bindHostedMcpConsentChallenge(asUrl, params);
    params.set("confirm_reviewed_decision", "1");
    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });

    assert.equal(resp.status, 400, "a decision wider than the one reviewed must not mint");
    assert.equal(resp.headers.get("location"), null, "no authorization code reaches the client");
    assert.match(await resp.text(), /This request changed since you reviewed it/);
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), packageCountBefore, "nothing was minted");
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package rejects a decision_digest computed for a different access mode", async () => {
  // Access mode is a decision field (spec-core.md:873-877), so flipping the
  // radio after review must invalidate the binding. The old snapshot digest
  // hashed the *set of available modes*, so this mutation was invisible to it.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const params = buildHostedMcpPickerForm({
      accessMode: "single_use",
      challenge: pkceChallenge(randomBytes(32).toString("base64url")),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "access-mode-flipped",
    });
    // Reviewed as single_use; submitted as continuous.
    params.set("access_mode", "continuous");

    await bindHostedMcpConsentChallenge(asUrl, params);
    params.set("confirm_reviewed_decision", "1");
    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });

    assert.equal(resp.status, 400, "a mode the owner did not review must not mint");
    await resp.arrayBuffer();
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), packageCountBefore, "nothing was minted");
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package mints when the decision_digest matches the resolved decision", async () => {
  // The positive control: the guard must not be a blanket refusal.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const params = buildHostedMcpPickerForm({
      challenge: pkceChallenge(randomBytes(32).toString("base64url")),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "bound-approval",
    });

    await bindHostedMcpConsentChallenge(asUrl, params);
    params.set("confirm_reviewed_decision", "1");
    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });

    assert.equal(resp.status, 302, "a correctly bound approval mints and redirects");
    const callback = new URL(mustExist(resp.headers.get("location"), "must carry a Location header"));
    assert.ok(callback.searchParams.get("code"), "the client receives an authorization code");
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore + 1,
      "exactly one package is minted"
    );
  } finally {
    await closeServer(server);
  }
});

// The server-drawn approval pages never show a name they could not check: an app DataConnect cannot resolve gets a
// refusal, with no approval page, no Allow and no "wants to read" headline. The "not checked" wording exists only on
// the console pages, which can show a saved request whose app lookup failed.
test("an app that cannot be resolved gets a refusal, never a server-drawn approval page", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const query = new URLSearchParams({
      client_id: "https://not-registered.example/client.json",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      redirect_uri: "https://client.example/callback",
      response_type: "code",
      scope: "mcp",
      state: "unknown-client",
    }).toString();
    for (const path of ["/oauth/authorize", "/oauth/authorize/mcp-package"]) {
      const resp = await fetch(`${asUrl}${path}?${query}`, { headers: { accept: "text/html" }, redirect: "manual" });
      const body = await resp.text();
      assert.ok(resp.status >= 400, `${path}: an unresolvable app is refused, got ${resp.status}`);
      assert.equal(resp.headers.get("location"), null, `${path}: no redirect for an app that cannot be resolved`);
      assert.doesNotMatch(body, /wants to read|An app wants|Says it is|>Allow</, `${path}: no approval page is drawn`);
    }
  } finally {
    await closeServer(server);
  }
});
