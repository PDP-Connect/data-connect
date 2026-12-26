// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { buildPendingConsentRequestUri, revokeGrant } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import {
  INTROSPECTION_AUTHORIZATION,
  closeServer,
  completeOauthCodeFlow,
  errorOf,
  fetchJson,
  fetchProtectedResourceMetadata,
  hostedMcpAuthorizationDetails,
  issueOwnerToken,
  mustExist,
  pkceChallenge,
  postMcpJson,
  postMcpWithHostHeader,
  registerAuthCodeClient,
  registerAuthorizedSpotify,
  registerSpotify,
  resultOf,
  reviewConsent,
  startOpenTestServer,
  stringField,
  type ConnectorManifest,
  type JsonResponse,
  type RegisteredClient,
} from "./hosted-mcp-oauth.fixture.ts";

async function createCimdClientDocument(asUrl: string, input: unknown): Promise<Record<string, unknown>> {
  const { status, body } = await fetchJson(`${asUrl}/_ref/cimd-client-documents`, {
    body: JSON.stringify(input),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(status, 201);
  assert.ok(body.client_id);
  return body;
}

async function startMcpDeviceAuthorization({
  asUrl,
  rsUrl,
  client,
  manifest,
}: {
  asUrl: string;
  rsUrl: string;
  client: RegisteredClient;
  manifest: ConnectorManifest;
}): Promise<JsonResponse> {
  return fetchJson(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({
      authorization_details: JSON.stringify(hostedMcpAuthorizationDetails(manifest)),
      client_id: client.client_id,
      resource: `${rsUrl}/mcp`,
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
}

// Regression: the legacy `connection:<connector_id>:<connection_id>` form
// shape collapsed when `connector_id` was URL-shaped because the AS split on
// the first `:` and tried to resolve `https` as a connector. The picker now
// emits opaque base64url(JSON) selection values, and the AS MUST refuse the
// legacy delimited shape with a clean typed error instead of leaking
// "Unknown connector: https" or guessing through a parser fallback.
test('POST /oauth/authorize/mcp-package rejects legacy delimited selection without leaking "https"', async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerSpotify(asUrl);
    // Hard-coded URL-shaped first-party connector id. The legacy delimited
    // shape under test (`connection:<url>:<connection_id>`) is the exact
    // pre-canonicalization bug surface: an owner-supplied URL embedded
    // inside a colon-delimited payload. The post-canonicalize-connector-keys
    // AS no longer stores manifests under URL keys, but the parser still
    // needs to reject this shape without leaking "https" or collapsing the
    // URL into the "Unknown connector" error branch.
    const legacyUrlShapedConnectorId = "https://registry.pdpp.dev/connectors/spotify";
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const challenge = pkceChallenge(verifier);

    const params = new URLSearchParams();
    params.append("client_id", client.client_id);
    params.append("redirect_uri", "https://client.example/callback");
    params.append("response_type", "code");
    params.append("state", "legacy-shape");
    params.append("code_challenge", challenge);
    params.append("code_challenge_method", "S256");
    // Exactly the bug-triggering shape: `connection:<url>:<connection_id>`.
    params.append("selection", `connection:${legacyUrlShapedConnectorId}:conn_owner_local`);

    params.set("confirm_reviewed_decision", "1");
    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });
    const body = (await resp.json()) as Record<string, unknown>;

    assert.equal(resp.status, 400);
    assert.equal(body.error, "invalid_request");
    assert.ok(typeof body.error_description === "string", "response carries an error_description");
    const errorDescription = stringField(body, "error_description");
    assert.equal(
      errorDescription.toLowerCase().includes("https"),
      false,
      `error_description MUST NOT mention "https"; got: ${errorDescription}`
    );
    assert.equal(
      errorDescription.toLowerCase().includes("unknown connector"),
      false,
      'parser MUST NOT collapse the URL and reach the "Unknown connector" branch'
    );
  } finally {
    await closeServer(server);
  }
});

// DELETED: "hosted MCP source selection uses hosted-ui option styles".
//
// The whole test was styling of a server-rendered page that the picker branch
// no longer produces: `hosted-ui-option-group`, `hosted-ui-option`, the
// collapsed `<details class="hosted-ui-option-source">` sections, the
// select/clear-sources buttons, and the primary-button variant are all CSS
// classes on markup the console now owns. Nothing it asserted is orphaned:
//   - the `/__pdpp/hosted-ui.css` asset is still served and still tested, by
//     `hosted-ui.test.ts` ("shared stylesheet is served under
//     /__pdpp/hosted-ui.css");
//   - the "no URL-shaped connector id in owner-visible copy" regression is
//     held by "picker hides URL-shaped default connection labels from
//     owner-visible copy" below, rewritten against the model;
//   - the requester-named title is held by "hosted MCP picker names the
//     requester ...", also rewritten against the model.
// GAP: the picker's own CSS class names and the "You can revoke this access
// later from your grants page" copy are no longer asserted anywhere on the
// server side — both are now the console's rendering, outside this suite.

test("grant-scoped MCP device authorization requires resource and authorization_details", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const manifest = await registerSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const missingDetails = await fetchJson(`${asUrl}/oauth/device_authorization`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        resource: `${rsUrl}/mcp`,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(missingDetails.status, 400);
    assert.equal(missingDetails.body.error, "invalid_request");
    assert.match(stringField(missingDetails.body, "error_description"), /authorization_details is required/);

    const missingResource = await fetchJson(`${asUrl}/oauth/device_authorization`, {
      body: new URLSearchParams({
        authorization_details: JSON.stringify(hostedMcpAuthorizationDetails(manifest)),
        client_id: client.client_id,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(missingResource.status, 400);
    assert.equal(missingResource.body.error, "invalid_request");
    assert.match(stringField(missingResource.body, "error_description"), /resource is required/);
  } finally {
    await closeServer(server);
  }
});

test("grant-scoped MCP device authorization issues a client token usable at /mcp", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const device = await startMcpDeviceAuthorization({ asUrl, client, manifest, rsUrl });
    assert.equal(device.status, 200);
    const deviceCode = stringField(device.body, "device_code");
    assert.equal(deviceCode.startsWith("dc_"), true);
    assert.equal(deviceCode.startsWith("dc_owner_"), false);
    assert.ok(device.body.user_code);
    assert.equal(device.body.verification_uri, `${asUrl}/consent`);
    assert.match(
      stringField(device.body, "verification_uri_complete"),
      /^http:\/\/localhost:\d+\/consent\?request_uri=/
    );
    assert.equal(device.body.interval, 2);

    const pending = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(pending.status, 400);
    assert.equal(pending.body.error, "authorization_pending");

    const tooFast = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(tooFast.status, 400);
    assert.equal(tooFast.body.error, "slow_down");

    // Said right before Allow: a dynamically registered app proved nothing, so the code instruction does not name it.
    const reviewPage = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(buildPendingConsentRequestUri(deviceCode))}`);
    const reviewHtml = await reviewPage.text();
    assert.equal(reviewPage.status, 200, reviewHtml.slice(0, 300));
    assert.match(reviewHtml, /Check that <bdi>this app<\/bdi> shows this code: <bdi class="hosted-ui-code">/);
    assert.doesNotMatch(reviewHtml, new RegExp(`Check that <bdi>(?!this app<)`));

    const reviewRevision = await reviewConsent(asUrl, buildPendingConsentRequestUri(deviceCode));
    const approveResp = await fetch(`${asUrl}/consent/approve`, {
      body: new URLSearchParams({
        approval_review_revision: reviewRevision,
        confirm_reviewed_decision: "1", request_uri: buildPendingConsentRequestUri(deviceCode),
      }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });
    assert.equal(approveResp.status, 200);

    const token = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(token.status, 200);
    assert.equal(token.body.token_type, "Bearer");
    assert.ok(token.body.access_token);
    assert.ok(token.body.grant_id);
    assert.equal(token.body.grant_package_id, undefined);
    // The year starts at the approval, so a second may have passed when the app fetches the token.
    const year = 365 * 86_400;
    const expiresIn = Number(token.body.expires_in);
    assert.ok(expiresIn <= year && expiresIn > year - 60, `an app without renewal keeps a token a year at the latest: ${expiresIn}`);
    const tokenAccessToken = stringField(token.body, "access_token");

    const introspected = await fetchJson(`${asUrl}/introspect`, {
      body: new URLSearchParams({ token: tokenAccessToken }).toString(),
      headers: {
        Authorization: INTROSPECTION_AUTHORIZATION,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    });
    assert.equal(introspected.status, 200);
    assert.equal(introspected.body.active, true);
    assert.equal(introspected.body.pdpp_token_kind, "client");
    assert.equal(introspected.body.client_id, client.client_id);
    assert.equal(introspected.body.grant_id, token.body.grant_id);
    assert.equal((introspected.body.pdpp as Record<string, unknown> | undefined)?.grant_version, "0.2.0");
    assert.equal(typeof introspected.body.exp, "number");

    const tools = await postMcpJson(rsUrl, tokenAccessToken, {
      id: 2,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });
    assert.equal(tools.status, 200);
    const toolList = resultOf(tools).tools as Array<{ name: string }>;
    assert.deepEqual(
      toolList.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
      ["aggregate", "fetch", "query_records", "read_record_field", "schema", "search"]
    );
  } finally {
    await closeServer(server);
  }
});

test("/mcp rejects missing and owner bearers", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://127.0.0.1:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const missing = await fetchJson(`${rsUrl}/mcp`, { method: "POST" });
    assert.equal(missing.status, 401);
    assert.equal(
      missing.resp.headers.get("www-authenticate"),
      `Bearer resource_metadata="${rsUrl}/.well-known/oauth-protected-resource/mcp"`
    );
    assert.equal(missing.resp.headers.get("link"), `<${rsUrl}/icon>; rel="icon"; type="image/svg+xml"`);
    assert.equal(errorOf(missing).resource_metadata, `${rsUrl}/.well-known/oauth-protected-resource/mcp`);

    const badToken = await postMcpJson(rsUrl, "not-a-real-token", {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });
    assert.equal(badToken.status, 401);
    assert.equal(
      badToken.resp.headers.get("www-authenticate"),
      `Bearer resource_metadata="${rsUrl}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`
    );
    assert.equal(errorOf(badToken).resource_metadata, `${rsUrl}/.well-known/oauth-protected-resource/mcp`);

    const mcpMetadata = await fetchProtectedResourceMetadata(stringField(errorOf(missing), "resource_metadata"));
    assert.equal(mcpMetadata.resource, `${rsUrl}/mcp`);
    assert.deepEqual(mcpMetadata.pdpp_token_kinds_supported, ["client", "mcp_package"]);
    const agentDiscovery = mcpMetadata.pdpp_agent_discovery as {
      mcp: { endpoint: string; authorization: Record<string, unknown> };
    };
    assert.equal(agentDiscovery.mcp.endpoint, `${rsUrl}/mcp`);
    assert.deepEqual(agentDiscovery.mcp.authorization.device_code, {
      authorization_details_type: "https://pdpp.dev/data-access",
      device_authorization_endpoint: `${asUrl}/oauth/device_authorization`,
      flow: "device_code",
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      owner_bearer_accepted: false,
      pdpp_token_kind: "client",
      required_parameters: ["client_id", "resource", "authorization_details"],
      resource: `${rsUrl}/mcp`,
      token_endpoint: `${asUrl}/oauth/token`,
    });
    assert.deepEqual(agentDiscovery.mcp.authorization.owner_agent_device_code, {
      advertised_in: "pdpp_owner_agent_onboarding",
      flow: "device_code",
      mcp_owner_bearer_rejected: true,
      normal_mcp_setup: false,
      pdpp_token_kind: "owner",
    });
    assert.equal(
      Object.hasOwn(mcpMetadata, "logo_uri"),
      false,
      "OAuth protected-resource metadata must not grow a non-standard logo_uri field"
    );

    const ownerToken = await issueOwnerToken(asUrl);
    const owner = await postMcpJson(rsUrl, ownerToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });
    assert.equal(owner.status, 403);
    assert.equal(errorOf(owner).code, "permission_error");
    assert.match(stringField(errorOf(owner), "message"), /grant-scoped client or MCP package token/);
    assert.match(stringField(errorOf(owner), "message"), /owner-agent REST onboarding/);
  } finally {
    await closeServer(server);
  }
});

test("/mcp challenges revoked grants as invalid tokens", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  const metadataUrl = `${rsUrl}/.well-known/oauth-protected-resource/mcp`;

  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const revoked = await completeOauthCodeFlow({ asUrl, client, manifest });
    await revokeGrant(mustExist(revoked.grantId, "authorization code flow must issue a grant id"), {
      request_id: "mcp-invalid-token-revoked-test",
    });
    const revokedResponse = await postMcpJson(rsUrl, revoked.accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });
    assert.equal(revokedResponse.status, 401);
    assert.equal(
      revokedResponse.resp.headers.get("www-authenticate"),
      `Bearer resource_metadata="${metadataUrl}", error="invalid_token"`
    );
    assert.equal(errorOf(revokedResponse).code, "grant_revoked");
    assert.equal(errorOf(revokedResponse).resource_metadata, metadataUrl);

  } finally {
    await closeServer(server);
  }
});

test("/mcp challenges expired grants as invalid tokens", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  const metadataUrl = `${rsUrl}/.well-known/oauth-protected-resource/mcp`;

  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const expired = await completeOauthCodeFlow({ asUrl, client, manifest });
    const expiredGrantId = mustExist(expired.grantId, "authorization code flow must issue a grant id");
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    getDb()
      .prepare("UPDATE grants SET grant_digest = NULL, expires_at = ?, grant_json = json_set(grant_json, '$.expires_at', ?) WHERE grant_id = ?")
      .run(expiredAt, expiredAt, expiredGrantId);
    getDb().prepare("UPDATE tokens SET expires_at = ? WHERE grant_id = ?").run(expiredAt, expiredGrantId);

    const expiredResponse = await postMcpJson(rsUrl, expired.accessToken, {
      id: 2,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });

    assert.equal(expiredResponse.status, 401);
    assert.equal(
      expiredResponse.resp.headers.get("www-authenticate"),
      `Bearer resource_metadata="${metadataUrl}", error="invalid_token"`
    );
    assert.equal(errorOf(expiredResponse).code, "grant_expired");
    assert.equal(errorOf(expiredResponse).resource_metadata, metadataUrl);
  } finally {
    await closeServer(server);
  }
});

// Reproduces a real GDC-demo discrepancy: the Core Docker image used to bake
// PDPP_REFERENCE_ORIGIN=http://localhost:3000 (Dockerfile core-browser
// stage), and deploy/docker/docker-compose.yml repeated the same stale
// default. An operator who only overrides the published port
// (PDPP_WEB_PORT) — not PDPP_REFERENCE_ORIGIN too — ended up with a
// composed-mode `explicitResource` fixed at boot to the wrong port, because
// `resolveReferenceTopology`'s placeholder browser-origin fallback
// (DEFAULT_REFERENCE_BROWSER_ORIGIN, itself a fixed :3002/:3000-shaped
// value) leaked into the AS/RS's own protocol-critical `rsPublicUrl`/
// `asPublicUrl`, not just the advisory owner-agent-onboarding hint it was
// meant for. Fixed by no longer baking a default origin into the deploy
// artifacts, and by making `resolveReferenceTopology` only let an
// EXPLICITLY configured origin feed `rsPublicUrl`/`asPublicUrl` — an unset
// origin now correctly falls through to `resolvePublicUrl`'s per-request
// Host-header derivation. This test simulates that "operator never
// configured an origin, composed mode, live port differs from any
// placeholder default" shape directly (no explicit `rsPublicUrl`/
// `referenceOrigin`, `PDPP_REFERENCE_MODE=composed`), and proves a direct,
// unproxied client (a raw MCP client, no `x-forwarded-host`) gets the live
// port back on every unauthenticated/failed-auth 401 challenge — not just
// after some warm-up request.
test("/mcp 401 challenge uses the live request port when no origin is configured (composed mode)", async (t) => {
  // The console origin the desktop launcher sets is itself a configured
  // address, so this test must run without the one the import above supplies.
  const consoleUrl = process.env.CONSOLE_PUBLIC_URL;
  delete process.env.CONSOLE_PUBLIC_URL;
  t.after(() => {
    if (consoleUrl === undefined) delete process.env.CONSOLE_PUBLIC_URL;
    else process.env.CONSOLE_PUBLIC_URL = consoleUrl;
  });
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: false,
    ownerAuthPassword: "",
    quiet: true,
    referenceMode: "composed",
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });

  try {
    assert.notEqual(server.rsPort, 3000, "test is only meaningful when the live port differs from any placeholder");
    assert.notEqual(server.rsPort, 3002, "test is only meaningful when the live port differs from any placeholder");

    const first = await postMcpWithHostHeader({
      host: `localhost:${server.rsPort}`,
      message: { id: 1, jsonrpc: "2.0", method: "tools/list", params: {} },
      rsPort: server.rsPort,
      token: "not-a-real-token",
    });
    const second = await postMcpWithHostHeader({
      host: `localhost:${server.rsPort}`,
      message: { id: 2, jsonrpc: "2.0", method: "tools/list", params: {} },
      rsPort: server.rsPort,
      token: "not-a-real-token",
    });

    assert.equal(first.status, 401);
    assert.equal(second.status, 401);
    const firstError = errorOf({ body: JSON.parse(first.body), resp: new Response(), status: first.status ?? 0 });
    const secondError = errorOf({ body: JSON.parse(second.body), resp: new Response(), status: second.status ?? 0 });
    assert.equal(
      firstError.resource_metadata,
      `http://localhost:${server.rsPort}/.well-known/oauth-protected-resource/mcp`,
      "the very first 401 challenge must point at this instance's real port, not a placeholder default"
    );
    assert.equal(
      secondError.resource_metadata,
      `http://localhost:${server.rsPort}/.well-known/oauth-protected-resource/mcp`,
      "later challenges must keep pointing at the real port"
    );
  } finally {
    await closeServer(server);
  }
});

test("dynamic registration accepts only public authorization-code, refresh-token, and device-code metadata", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthCodeClient(asUrl);
    const noRefresh = await registerAuthCodeClient(asUrl, { refreshToken: false });
    assert.deepEqual(noRefresh.grant_types, ["authorization_code"]);

    const deviceOnly = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        client_name: "Device-code client",
        grant_types: ["urn:ietf:params:oauth:grant-type:device_code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(deviceOnly.status, 201);
    assert.deepEqual(deviceOnly.body.grant_types, ["urn:ietf:params:oauth:grant-type:device_code"]);
    assert.equal(Object.hasOwn(deviceOnly.body, "redirect_uris"), false);
    assert.equal(Object.hasOwn(deviceOnly.body, "response_types"), false);

    const refreshWithoutCode = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        client_name: "Refresh-only client",
        grant_types: ["refresh_token"],
        redirect_uris: ["https://client.example/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(refreshWithoutCode.status, 400);
    assert.match(stringField(refreshWithoutCode.body, "error_description"), /requires authorization_code/);

    const implicit = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        client_name: "Bad client",
        redirect_uris: ["https://client.example/callback"],
        response_types: ["token"],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(implicit.status, 400);
    assert.match(stringField(implicit.body, "error_description"), /Unsupported response_types/);

    const confidential = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        client_name: "Confidential client",
        grant_types: ["authorization_code"],
        redirect_uris: ["https://client.example/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_basic",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(confidential.status, 400);
    assert.match(stringField(confidential.body, "error_description"), /Unsupported token_endpoint_auth_method/);

    const unsafeScheme = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        client_name: "Unsafe redirect client",
        grant_types: ["authorization_code"],
        redirect_uris: ["javascript:alert(1)"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(unsafeScheme.status, 400);
    assert.match(stringField(unsafeScheme.body, "error_description"), /redirect_uris must use https/);

    const insecureWeb = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        application_type: "web",
        client_name: "Insecure web redirect client",
        grant_types: ["authorization_code"],
        redirect_uris: ["http://client.example/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(insecureWeb.status, 400);
    assert.match(stringField(insecureWeb.body, "error_description"), /https for web clients/);

    const explicitWebLoopback = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        application_type: "web",
        client_name: "Explicit web loopback redirect client",
        grant_types: ["authorization_code"],
        redirect_uris: ["http://127.0.0.1:43210/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(explicitWebLoopback.status, 400);
    assert.match(stringField(explicitWebLoopback.body, "error_description"), /https for web clients/);

    const nativeLoopback = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        application_type: "native",
        client_name: "Native loopback redirect client",
        grant_types: ["authorization_code"],
        redirect_uris: ["http://127.0.0.1:43210/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(nativeLoopback.status, 201);
    assert.equal(nativeLoopback.body.application_type, "native");

    const inferredIpv4NativeLoopback = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        client_name: "Inferred IPv4 native loopback redirect client",
        grant_types: ["authorization_code"],
        redirect_uris: ["http://127.0.0.1:43211/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(inferredIpv4NativeLoopback.status, 201);
    assert.equal(inferredIpv4NativeLoopback.body.application_type, "native");

    const inferredLocalhostNativeLoopback = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        client_name: "Inferred localhost native loopback redirect client",
        grant_types: ["authorization_code"],
        redirect_uris: ["http://localhost:43212/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(inferredLocalhostNativeLoopback.status, 201);
    assert.equal(inferredLocalhostNativeLoopback.body.application_type, "native");

    const inferredIpv6NativeLoopback = await fetchJson(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        client_name: "Inferred IPv6 native loopback redirect client",
        grant_types: ["authorization_code"],
        redirect_uris: ["http://[::1]:43213/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(inferredIpv6NativeLoopback.status, 201);
    assert.equal(inferredIpv6NativeLoopback.body.application_type, "native");
  } finally {
    await closeServer(server);
  }
});

test("CIMD native loopback redirect matching ignores only runtime port", async () => {
  const publicOrigin = "https://pdpp.example.test";
  const server = await startServer({
    asPort: 0,
    asPublicUrl: publicOrigin,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await createCimdClientDocument(asUrl, {
      client_name: "Claude Code",
      redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
    });
    const clientId = stringField(client, "client_id");

    const verifier = randomBytes(32).toString("base64url");
    const challenge = pkceChallenge(verifier);
    const state = "native-loopback-state";
    const runtimeRedirectUri = "http://localhost:3118/callback";

    const mismatchUrl = new URL(`${asUrl}/oauth/authorize`);
    mismatchUrl.searchParams.set("client_id", clientId);
    mismatchUrl.searchParams.set("redirect_uri", "http://localhost:3118/not-callback");
    mismatchUrl.searchParams.set("response_type", "code");
    mismatchUrl.searchParams.set("state", state);
    mismatchUrl.searchParams.set("code_challenge", challenge);
    mismatchUrl.searchParams.set("code_challenge_method", "S256");
    const mismatch = await fetchJson(mismatchUrl);
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.error, "invalid_request");
    assert.match(stringField(mismatch.body, "error_description"), /redirect_uri does not match/);

    const authorizeUrl = new URL(`${asUrl}/oauth/authorize`);
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", runtimeRedirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("authorization_details", JSON.stringify(hostedMcpAuthorizationDetails(spotify)));

    const authorizeResp = await fetch(authorizeUrl, { redirect: "manual" });
    assert.equal(authorizeResp.status, 302);
    const consentUrl = new URL(
      mustExist(authorizeResp.headers.get("location"), "redirect must carry a Location header"),
      publicOrigin
    );
    const requestUri = consentUrl.searchParams.get("request_uri");
    assert.ok(requestUri);
    const reviewRevision = await reviewConsent(asUrl, requestUri);

    const approveResp = await fetch(`${asUrl}/consent/approve`, {
      body: new URLSearchParams({
        approval_review_revision: reviewRevision,
        confirm_reviewed_decision: "1", request_uri: requestUri,
      }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });
    assert.equal(approveResp.status, 302);
    const callback = new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header"));
    assert.equal(callback.origin, "http://localhost:3118");
    assert.equal(callback.pathname, "/callback");
    assert.equal(callback.searchParams.get("state"), state);
    const code = mustExist(callback.searchParams.get("code"), "redirect must carry an authorization code");
    assert.ok(code);

    const wrongRedirect = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: clientId,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "http://localhost/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(wrongRedirect.status, 400);
    assert.equal(wrongRedirect.body.error, "invalid_grant");
    assert.match(stringField(wrongRedirect.body, "error_description"), /redirect_uri mismatch/);

    const token = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: clientId,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: runtimeRedirectUri,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(token.status, 200);
    assert.equal(token.body.token_type, "Bearer");
    assert.ok(token.body.access_token);
    assert.ok(token.body.grant_id);
  } finally {
    await closeServer(server);
  }
});
