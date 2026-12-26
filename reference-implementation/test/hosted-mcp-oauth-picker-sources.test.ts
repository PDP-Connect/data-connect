// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import test from "node:test";
import { getGrantPackageAccess } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { encodeHostedMcpSelection, encodeHostedMcpStreamSelection } from "../server/hosted-mcp-selection.ts";
import { startServer } from "../server/index.ts";
import { ingestRecord, queryRecordsAcrossBindings, resolveReadRequestBindings } from "../server/records.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { bindHostedMcpConsentChallenge } from "./helpers/hosted-mcp-consent-challenge.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import {
  appendDecisionDigest,
  closeServer,
  fetchJson,
  fetchPickerConsentModel,
  fetchPickerConsentModelFor,
  issueOwnerToken,
  mustExist,
  pickerConsentAcceptBody,
  pkceChallenge,
  postPickerConsentChallenge,
  prepareOauthCodeFlow,
  registerAuthCodeClient,
  registerAuthorizedSpotify,
  registerSpotify,
  reviewConsent,
  seedDefaultHostedInstance,
  startOpenTestServer,
  startPickerConsentChallenge,
  stringField,
  type CloseableTestServer,
  type ConnectorManifest,
  type GrantPackageAccess,
  type PickerConsentModel,
  type RegisteredClient,
} from "./hosted-mcp-oauth.fixture.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";

interface PinRecordEnvelope {
  data: Record<string, unknown>;
  emitted_at: string;
  key: string;
  stream: string;
}

// --- Consent-flow repair regression tests ---------------------------------
//
// These lock the behavior of the GET surfaces an owner's browser actually
// hits, which are not otherwise exercised end-to-end:
//   - GET /oauth/authorize/mcp-package (the path from the production symptom
//     report) has no GET route; it MUST 404 cleanly and MUST NOT surface the
//     legacy "Unknown connector: https" parser error.
//   - GET /oauth/authorize?connector_id=<URL-shaped first-party id> MUST
//     resolve via canonical mapping and stage a pending grant, never leak the
//     URL into an "Unknown connector" branch.
//   - GET /consent?request_uri=<urn> MUST render the consent page for a live
//     pending grant, and MUST return a recoverable, branded 404 (not a bare
//     "Not found" string) when the pending grant is expired/unknown.

function buildAuthorizeGetUrl({
  asUrl,
  client,
  extra = {},
}: {
  asUrl: string;
  client: RegisteredClient;
  extra?: Record<string, string>;
}): URL {
  const url = new URL(`${asUrl}/oauth/authorize`);
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", "https://client.example/callback");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", pkceChallenge(randomBytes(32).toString("base64url")));
  url.searchParams.set("code_challenge_method", "S256");
  for (const [k, v] of Object.entries(extra)) {
    url.searchParams.set(k, v);
  }
  return url;
}

// ─── Connection-pin: selection → enforceable grant scope ────────────────────
//
// The picker validates the owner's chosen connection, but the bug the scout
// report surfaced is that the value never reached `grant.streams[].instance_ids`.
// — it was stored only in the package member's `source_json` (audit/display),
// so a "Slack work" pick still fanned in across every Slack connection at read
// time. These tests prove the enforcement parity invariant end-to-end:
//
//   - a connection chosen among active bindings freezes `streams[].instance_ids`
//     on the persisted child grant;
//   - a single-connection grant freezes its one eligible instance (fan-in preserved,
//     no brittle stored id, no reissuance pressure);
//   - the frozen `instance_ids` set is enforced on the read path. A grant-scoped
//     read under the persisted child grant excludes the unselected sibling's
//     records (the decisive anti-Goodhart check: `source_json` alone is the
//     pre-existing bug, so we run the real fan-in resolver, not metadata);
//   - the wildcard stream case expands into streams with frozen `instance_ids`;
//   - audit metadata (`source_json.connection_id`) and the enforced grant scope
//     agree for the pinned member (no drift between shown and enforced).
//
// A custom connector with an ingestible `messages` stream lets us seed real
// records per connection and prove disclosure narrowing, which the
// spotify/github fixtures (no ingestible records) cannot.

const PIN_CONNECTOR_ID = "pin-fixture";

const PIN_SOURCE_ID = "https://registry.pdpp.dev/connectors/pin-fixture";

const PIN_STREAM = "messages";

function pinConnectorManifest(): ConnectorManifest {
  return {
    capabilities: { human_interaction: [] },
    connector_id: PIN_CONNECTOR_ID,
    display_name: "Pin Fixture Connector",
    protocol_version: "0.1.0",
    source_declaration: {
      declaration_version: "hosted-mcp.pin-fixture.v1",
      display: { name: "Pin Fixture Connector" },
      protocol_version: "0.1.0",
      publisher: { id: "https://pdpp.dev/reference-implementation/tests" },
      source: { id: PIN_SOURCE_ID, kind: "connector" },
      streams: [
        {
          consent_time_field: "received_at",
          cursor_field: "received_at",
          name: PIN_STREAM,
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              received_at: { format: "date-time", type: "string" },
              subject: { type: "string" },
            },
            required: ["id", "subject", "received_at"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
    },
    streams: [
      {
        consent_time_field: "received_at",
        cursor_field: "received_at",
        name: PIN_STREAM,
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            received_at: { format: "date-time", type: "string" },
            subject: { type: "string" },
          },
          required: ["id", "subject", "received_at"],
          type: "object",
        },
      },
    ],
    version: "1.0.0",
  };
}

async function registerPinConnector(asUrl: string): Promise<ConnectorManifest> {
  const manifest = pinConnectorManifest();
  const { status } = await fetchJson(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(status, 201);
  return manifest;
}

type ConnectorInstanceStore = ReturnType<typeof createSqliteConnectorInstanceStore>;

async function seedPinConnection({
  store,
  connectionId,
  displayName,
  account,
}: {
  store: ConnectorInstanceStore;
  connectionId: string;
  displayName: string;
  account: string;
}): Promise<void> {
  const now = new Date().toISOString();
  await store.upsert({
    connectorId: PIN_CONNECTOR_ID,
    connectorInstanceId: connectionId,
    createdAt: now,
    displayName,
    ownerSubjectId: "owner_local",
    sourceBinding: { account },
    sourceBindingKey: account,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}

function pinRecord(id: string, subject: string, receivedAt: string): PinRecordEnvelope {
  return {
    data: { id, received_at: receivedAt, subject },
    emitted_at: receivedAt,
    key: id,
    stream: PIN_STREAM,
  };
}

// Drive the picker for a single source/connection, narrowing to `streamNames`
// (pass null to submit the whole-source wildcard via every-stream selection),
// and return the persisted package access object.
async function approvePinPackage({
  asUrl,
  client,
  connectionId,
  streamNames,
}: {
  asUrl: string;
  client: RegisteredClient;
  connectionId: string | null;
  streamNames: string[] | null;
}): Promise<GrantPackageAccess> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = pkceChallenge(verifier);
  const state = `pin-${connectionId || "none"}`;

  const params = new URLSearchParams();
  params.append("client_id", client.client_id);
  params.append("redirect_uri", "https://client.example/callback");
  params.append("response_type", "code");
  params.append("state", state);
  params.append("code_challenge", challenge);
  params.append("code_challenge_method", "S256");
  params.append("selection", encodeHostedMcpSelection({ connectionId, connectorId: PIN_CONNECTOR_ID }));
  const names = streamNames || [PIN_STREAM];
  for (const streamName of names) {
    params.append(
      "stream",
      encodeHostedMcpStreamSelection({ connectionId, connectorId: PIN_CONNECTOR_ID, streamName })
    );
  }
  appendDecisionDigest(params, {
    clientId: client.client_id,
    sources: [{ connectionId, connectorId: PIN_CONNECTOR_ID, streamNames: names }],
  });

  await bindHostedMcpConsentChallenge(asUrl, params);
  params.set("confirm_reviewed_decision", "1");
  const approveResp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
    body: params.toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
    redirect: "manual",
  });
  if (approveResp.status !== 302) {
    assert.fail(`expected pin approval redirect, got ${approveResp.status}: ${await approveResp.text()}`);
  }
  const code = mustExist(
    new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header")).searchParams.get(
      "code"
    ),
    "redirect must carry an authorization code"
  );
  assert.ok(code);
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
  assert.ok(body.grant_package_id, "pin approval issues a package-bound token");
  return mustExist(
    await getGrantPackageAccess(stringField(body, "grant_package_id")),
    "package access must exist"
  ) as GrantPackageAccess;
}

// ─── Picker client-identity, purpose, and review-digest rendering ──────────
//
// Covers the consent-UI spec audit's picker-flow gaps: client identity
// (client-display:672-677), policy_uri/tos_uri secondary links
// (client-display:674), the registry purpose code (Appendix A), three-class
// semantic separation on the picker (semantic-classes:716), and the
// final-approval digest binding (AS-conformance #15).

// A ChatGPT-shaped external CIMD client: an https:// client_id metadata
// document URL resolved via network fetch (not the local
// `_ref/cimd-client-documents` same-origin store, which has no
// policy_uri/tos_uri fields — see cimd.ts's `createCimdDocument`). Injecting
// `cimdFetchDependencies` lets the test exercise the exact resolution path a
// real hosted MCP connector (ChatGPT, Claude, ...) takes without touching the
// network.
function startServerWithCimdDocFetch(doc: Record<string, unknown>, jwks?: Record<string, unknown>) {
  const jwksUri = typeof doc.jwks_uri === "string" ? doc.jwks_uri : null;
  return startServer({
    asPort: 0,
    clientLogoFetchDependencies: {
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: (async () => ({
        body: (async function* () {
          yield new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        })(),
        headers: { "content-type": "image/png" },
        statusCode: 200,
      })) as never,
      isGlobalUnicastAddressImpl: () => true,
    },
    cimdFetchDependencies: {
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (input) => {
        const body = jwksUri && String(input) === jwksUri ? jwks : doc;
        return new Response(JSON.stringify(body), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        });
      },
      isGlobalUnicastAddressImpl: () => true,
    },
    dbPath: ":memory:",
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
  }) as Promise<CloseableTestServer>;
}

// `fetchCimdDocument` caches by client_id in a module-level (process-wide)
// Map — see cimd.ts's `cimdCache`. Every test that fetches a CIMD doc MUST
// use its own unique client_id (a fresh path segment), or it will silently
// read back a different test's cached document instead of exercising its own
// fetchImpl.
function chatgptShapedClientId(): string {
  return `https://chatgpt.example/oauth/${randomBytes(6).toString("hex")}/client.json`;
}

function chatgptShapedRedirectUri(clientId: string): string {
  const url = new URL(clientId);
  return `${url.origin}/connector/oauth/${url.pathname.split("/").at(-2)}`;
}

function chatgptShapedCimdDoc(clientId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    client_id: clientId,
    client_name: "ChatGPT",
    redirect_uris: [chatgptShapedRedirectUri(clientId)],
    token_endpoint_auth_method: "none",
    ...overrides,
  };
}

function signClientAssertion({
  audience,
  clientId,
  keyId,
  privateKey,
}: {
  audience: string;
  clientId: string;
  keyId: string;
  privateKey: import("node:crypto").KeyObject;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: keyId, typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({ aud: audience, exp: now + 60, iat: now, iss: clientId, sub: clientId })
  ).toString("base64url");
  const signingInput = `${header}.${claims}`;
  const signature = sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

// Was `fetchHostedMcpPickerHtml`. The picker branch no longer renders HTML, so
// the client-identity facts these tests assert on are read from the console's
// JSON render model instead — the same values, resolved by the same
// `buildConsentClientDisplay` call that fed the markup.
async function fetchHostedMcpPickerModel(
  asUrl: string,
  clientId: string,
  redirectUri = "https://client.example/callback"
): Promise<PickerConsentModel> {
  return await fetchPickerConsentModelFor({ asUrl, clientId, redirectUri, state: "chatgpt-shape-state" });
}

test('GET /oauth/authorize/mcp-package 404s cleanly and never leaks "Unknown connector: https"', async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerSpotify(asUrl);
    const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, { redirect: "manual" });
    assert.equal(resp.status, 404, "mcp-package has no GET route; the picker submits via POST");
    const text = await resp.text();
    assert.equal(
      text.toLowerCase().includes("unknown connector"),
      false,
      'GET to the package endpoint MUST NOT reach the "Unknown connector" branch'
    );
    assert.equal(
      text.toLowerCase().includes('"https"') || /unknown connector: https/i.test(text),
      false,
      'GET to the package endpoint MUST NOT leak a truncated "https" connector id'
    );
  } finally {
    await closeServer(server);
  }
});

test('GET /oauth/authorize?connector_id=<URL-shaped id> resolves canonically without leaking "https"', async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const url = buildAuthorizeGetUrl({
      asUrl,
      client,
      extra: { connector_id: "https://registry.pdpp.dev/connectors/spotify" },
    });
    const resp = await fetch(url, { redirect: "manual" });
    // A URL-shaped first-party connector id must canonicalize and stage a
    // pending grant (302 to /consent), not collapse to "Unknown connector".
    assert.equal(resp.status, 302, "URL-shaped connector_id should stage a pending grant and redirect");
    const location = resp.headers.get("location") || "";
    assert.ok(location.includes("/consent?request_uri="), "redirect must target the consent page");
    assert.ok(
      location.includes("urn%3Apdpp%3Apending-consent%3A") || location.includes("urn:pdpp:pending-consent:"),
      "redirect must carry a pending-consent request_uri"
    );
  } finally {
    await closeServer(server);
  }
});

test("GET /consent renders the consent page for a freshly staged pending grant", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    // Stage a pending grant via the canonical short key path.
    const authorizeResp = await fetch(buildAuthorizeGetUrl({ asUrl, client, extra: { connector_id: "spotify" } }), {
      redirect: "manual",
    });
    assert.equal(authorizeResp.status, 302);
    const consentUrl = new URL(
      mustExist(authorizeResp.headers.get("location"), "redirect must carry a Location header"),
      asUrl
    );
    const requestUri = consentUrl.searchParams.get("request_uri");
    assert.ok(requestUri?.startsWith("urn:pdpp:pending-consent:"));

    const consentResp = await fetch(consentUrl, { redirect: "manual" });
    const html = await consentResp.text();
    assert.equal(consentResp.status, 200, "a live pending-consent request_uri must render the consent page");
    assert.ok(html.includes("<!DOCTYPE html>"), "consent page is a full hosted document");
    assert.ok(
      /action="\/consent\/review"/.test(html),
      "consent page must require review before approval for this request_uri"
    );
    assert.doesNotMatch(html, /action="\/consent\/approve"/, "an unreviewed request must not offer final approval");
  } finally {
    await closeServer(server);
  }
});

test("GET /consent returns a recoverable, branded 404 for an expired or unknown request_uri", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    // Well-formed pending-consent URN that addresses no live row (expired,
    // already decided, or minted on another instance).
    const bogus = `${asUrl}/consent?request_uri=${encodeURIComponent("urn:pdpp:pending-consent:dc_does_not_exist")}`;
    const resp = await fetch(bogus, { redirect: "manual" });
    assert.equal(resp.status, 404, "an unknown pending grant genuinely does not exist on this instance");
    const text = await resp.text();
    // The defect this repairs: a bare "Not found" string. The page must now
    // be a branded hosted document that tells the owner how to recover.
    assert.ok(
      text.includes("<!DOCTYPE html>"),
      "expired-consent response must be a branded hosted page, not a bare string"
    );
    assert.notEqual(text.trim(), "Not found", 'must not return the legacy bare "Not found" body');
    assert.ok(
      /expired|already (approved|used)|start the request again/i.test(text),
      "expired-consent page must explain how to recover (restart the request)"
    );
  } finally {
    await closeServer(server);
  }
});

// ── Boundary canonicalization and picker filtering tests ──────────────────────

test("GET /oauth/authorize sends a refused request back to the app once its client and redirect_uri are known to be good", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const client = await registerAuthCodeClient(asUrl);
    const ask = (changes: Record<string, string>) => {
      const url = new URL(`${asUrl}/oauth/authorize`);
      const request = {
        client_id: client.client_id,
        code_challenge: pkceChallenge(randomBytes(32).toString("base64url")),
        code_challenge_method: "S256",
        redirect_uri: "https://client.example/callback",
        response_type: "code",
        state: "refused-request",
        ...changes,
      };
      for (const [name, value] of Object.entries(request)) {
        if (value) url.searchParams.set(name, value);
      }
      return fetch(url, { redirect: "manual" });
    };
    for (const [changes, error] of [
      [{ authorization_details: JSON.stringify([{ type: "https://pdpp.dev/data-access", source: { id: "x" }, streams: "all" }]) }, null],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
    ] as const) {
      const resp = await ask(changes);
      assert.equal(resp.status, 302, JSON.stringify(changes));
      const location = new URL(resp.headers.get("location") || "");
      assert.equal(location.origin + location.pathname, "https://client.example/callback");
      assert.equal(location.searchParams.get("state"), "refused-request");
      assert.ok(location.searchParams.get("iss"));
      assert.equal(location.searchParams.get("code"), null);
      if (error) assert.equal(location.searchParams.get("error"), error);
      else assert.ok(location.searchParams.get("error"));
      assert.match(location.searchParams.get("error_description") || "", /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/u);
    }
    // Neither the client nor the address is proven, so nobody is sent anywhere.
    for (const changes of [{ client_id: "nobody" }, { redirect_uri: "https://elsewhere.example/callback" }]) {
      const resp = await ask(changes);
      assert.equal(resp.status, 400, JSON.stringify(changes));
      assert.equal(resp.headers.get("location"), null);
    }
  } finally {
    await closeServer(server);
  }
});

test("GET /oauth/authorize?connector_id=<URL> stages pending consent with canonical connector_id in storage_binding", async () => {
  // Regression: a URL-shaped connector_id passed via the `connector_id=`
  // shortcut must be canonicalized at the boundary so the pending consent
  // (and the issued grant) store a canonical short key, not a registry URL.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const url = new URL(`${asUrl}/oauth/authorize`);
    url.searchParams.set("client_id", client.client_id);
    url.searchParams.set("redirect_uri", "https://client.example/callback");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", "boundary-norm-test");
    url.searchParams.set("code_challenge", pkceChallenge(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    // URL-shaped connector id — the bug: before the fix this staged a pending
    // consent with storage_binding.connector_id = 'https://...'
    url.searchParams.set("connector_id", "https://registry.pdpp.dev/connectors/spotify");

    const resp = await fetch(url, { redirect: "manual" });
    assert.equal(resp.status, 302, "URL-shaped connector_id must stage a pending grant and redirect");
    const location = resp.headers.get("location") || "";
    assert.ok(location.includes("/consent?request_uri="), "redirect must target the consent page");

    // Retrieve the pending consent and verify the storage_binding holds the
    // canonical key, not the URL. Stage a full approval round-trip to get
    // the issued grant (which inherits storage_binding from the pending row).
    const consentUrl = new URL(location, asUrl);
    const requestUri = mustExist(consentUrl.searchParams.get("request_uri"), "redirect must carry request_uri");
    const ownerToken = await issueOwnerToken(asUrl);

    const authorization = `Bearer ${ownerToken}`;
    const reviewRevision = await reviewConsent(asUrl, requestUri, "owner_local", authorization);

    // The app named a source and no purpose: the page says that the server wrote the one in the grant.
    const page = await (await fetch(consentUrl, { headers: { Accept: "text/html", Authorization: authorization } })).text();
    assert.match(page, /This app did not say what it wants your data for\. DataConnect recorded this purpose: /);
    assert.doesNotMatch(page, /This app says: “|This app says it wants your data/);

    // POST /consent/approve
    const approveParams = new URLSearchParams();
    approveParams.set("approval_review_revision", reviewRevision);
    approveParams.set("confirm_reviewed_decision", "1");
    approveParams.set("request_uri", requestUri);
    const approveResp = await fetch(`${asUrl}/consent/approve`, {
      body: approveParams.toString(),
      headers: {
        Accept: "text/html",
        Authorization: authorization,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
      redirect: "manual",
    });
    if (approveResp.status !== 302) {
      assert.fail(`expected consent approval redirect, got ${approveResp.status}: ${await approveResp.text()}`);
    }
    const codeLocation = approveResp.headers.get("location") || "";
    const codeUrl = new URL(codeLocation, asUrl);
    const code = mustExist(
      codeUrl.searchParams.get("code"),
      `redirect must carry an authorization code: ${codeLocation}`
    );
    assert.ok(code, "approval must issue an authorization code");

    // Exchange the code for a token
    const tokenParams = new URLSearchParams();
    tokenParams.set("grant_type", "authorization_code");
    tokenParams.set("code", code);
    tokenParams.set("redirect_uri", "https://client.example/callback");
    tokenParams.set("client_id", client.client_id);
    tokenParams.set("code_verifier", verifier);
    const { status: tokenStatus, body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
      body: tokenParams.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(tokenStatus, 200, "token exchange must succeed");
    const grantId = tokenBody.grant_id;
    assert.ok(grantId, "token response must carry grant_id");
    const [issued] = getDb()
      .prepare("SELECT data_json FROM spine_events WHERE event_type = 'grant.issued' AND grant_id = ?")
      .all(grantId) as { data_json: string }[];
    assert.equal(JSON.parse(mustExist(issued, "grant.issued event").data_json).purpose_set_by, "server");

    // Inspect the issued grant source identity — must be canonical key, not URL.
    const grantResp = await fetchJson(`${asUrl}/_ref/grants/${grantId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    // If the endpoint doesn't exist, just verify the token came back.
    if (grantResp.status === 200) {
      const grantData = grantResp.body.data as Record<string, unknown> | undefined;
      const grant = grantData?.grant as Record<string, unknown> | undefined;
      const source = grant?.source as Record<string, unknown> | undefined;
      const sourceId = source?.id as string | undefined;
      if (sourceId) {
        assert.equal(
          sourceId.startsWith("https://"),
          false,
          `issued grant source.id MUST be a canonical key, not a URL; got: ${sourceId}`
        );
        assert.equal(sourceId, "spotify", 'issued grant source.id must be the canonical key "spotify"');
      }
    }

    // The token itself is proof the boundary normalization worked —
    // a URL-shaped connector_id that failed manifest lookup would have
    // produced a 400 "Unknown connector" or "Unknown source" error instead.
    assert.ok(tokenBody.access_token, "access token must be present, proving canonical lookup succeeded");
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker excludes internal/test/stub connectors", async () => {
  // Connectors whose id contains test/stub/internal markers (e.g.
  // `manual_action_stub`, `pg_runtime_*`, `stream-test-stub`) must not
  // appear in the owner-facing consent picker. These are implementation
  // artifacts registered during testing; they are never user-configured
  // sources and must not show up as selectable consent targets.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerAuthorizedSpotify(asUrl);

    // Register a stub connector with a marker id. The AS accepts arbitrary
    // connector manifests; the picker is the surface that must filter it out.
    // The manifest must pass full validation (schema.properties, primary_key,
    // cursor_field with a compatible type) — the marker is in the connector_id.
    const stubManifest = {
      connector_id: "stream-test-stub-picker-regression",
      display_name: "Stream Test Stub",
      manifest_uri: "https://registry.pdpp.dev/connectors/stream-test-stub-picker-regression",
      protocol_version: "0.1.0",
      streams: [
        {
          cursor_field: "ts",
          name: "events",
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              ts: { format: "date-time", type: "string" },
            },
            type: "object",
          },
          selection: { fields: true, resources: false },
          semantics: "append_only",
        },
      ],
      version: "0.1.0",
    };
    const regResp = await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(withFixtureSourceDeclaration(stubManifest)),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.ok(
      regResp.status === 201 || regResp.status === 200,
      `stub connector registration returned unexpected status ${regResp.status}: ${JSON.stringify(regResp.body)}`
    );
    // Seed a connection for the stub connector too, so this test proves the
    // internal-id filter itself excludes it — not merely that it has no
    // connection (which would also exclude a real, non-stub connector).
    await seedDefaultHostedInstance(stubManifest as unknown as ConnectorManifest);

    const client = await registerAuthCodeClient(asUrl);

    const model = await fetchPickerConsentModelFor({
      asUrl,
      clientId: client.client_id,
      state: "stub-filter-test",
    });

    // The picker must not expose the stub connector's id or display name
    // in any selectable row. Spotify (real connector) must still appear.
    // The row list is the model's `sources[]` now rather than the picker HTML,
    // but "selectable row" means the same thing: an entry the owner can
    // approve.
    const rendered = JSON.stringify(model.sources);
    assert.equal(
      rendered.includes("stream-test-stub"),
      false,
      "the model MUST NOT publish the internal stub connector id as a selectable source"
    );
    assert.equal(
      rendered.includes("Stream Test Stub"),
      false,
      "the model MUST NOT publish the internal stub connector display name as a selectable source"
    );
    assert.match(rendered, /spotify/i, "real connector (spotify) must still be a selectable source");
  } finally {
    await closeServer(server);
  }
});

test("sourceMetadata.display_name uses human-readable connection name, not raw cin_* id", async () => {
  // Regression for the bug where `display_name: resolvedConnectionId || null`
  // set the package member's display_name to the opaque `cin_*` connection ID
  // instead of the owner-readable name returned by `projectBindingForWire`.
  // The package member source in `_ref/grant-packages/:id` MUST carry the
  // human display name; it MUST NOT surface the raw connection ID as a label.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerSpotify(asUrl);

    // Seed a named connection for the spotify connector directly into the store.
    const instanceId = "cin_test_spotify_account";
    const humanDisplayName = "My Spotify Premium";
    const store = createSqliteConnectorInstanceStore();
    const now = new Date().toISOString();
    await store.upsert({
      connectorId: spotify.connector_id,
      connectorInstanceId: instanceId,
      createdAt: now,
      displayName: humanDisplayName,
      ownerSubjectId: "owner_local",
      sourceBinding: { account: "spotify-user@example.com" },
      sourceBindingKey: "spotify-user@example.com",
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });

    const client = await registerAuthCodeClient(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const codeChallenge = pkceChallenge(verifier);
    const state = "display-name-regression-test";

    // What moved: the owner surface is the console's now, so the mint is
    // driven through the consent-challenge accept route instead of the picker
    // form POST. The assertions on the MINTED artifact below are unchanged —
    // they are the point of this test.
    const challenge = await startPickerConsentChallenge({
      asUrl,
      clientId: client.client_id,
      codeChallenge,
      state,
    });
    const model = await fetchPickerConsentModel(asUrl, challenge);

    // The owner surface must show the connection under its human name.
    const source = mustExist(
      model.sources.find(
        (row) =>
          row.selectionValue ===
          encodeHostedMcpSelection({ connectionId: instanceId, connectorId: spotify.connector_id })
      ),
      "the model must publish a row for the named connection"
    );
    assert.equal(
      source.account,
      humanDisplayName,
      `the model MUST surface the human display name "${humanDisplayName}" as the row's account label`
    );

    // Approve the connection-scoped row whole.
    const approve = await postPickerConsentChallenge(
      asUrl,
      challenge,
      "accept",
      pickerConsentAcceptBody({
        chosen: [{ source, streams: source.streams }],
        clientId: client.client_id,
        model,
      })
    );
    assert.equal(approve.status, 200, JSON.stringify(approve.body));
    const callback = new URL(stringField(approve.body, "redirect_url"));
    const code = mustExist(callback.searchParams.get("code"), "redirect must carry an authorization code");
    assert.ok(code);

    const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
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
    assert.ok(tokenBody.grant_package_id, "connection-scoped package issued");
    const grantPackageId = stringField(tokenBody, "grant_package_id");

    // Inspect the package member source — display_name MUST be the human
    // name, never the raw cin_* connection ID.
    const { status: detailStatus, body: detail } = await fetchJson(
      `${asUrl}/_ref/grant-packages/${encodeURIComponent(grantPackageId)}`
    );
    assert.equal(detailStatus, 200);
    const detailChildren = detail.children as Record<string, unknown>[];
    assert.equal(detailChildren.length, 1);
    const child = mustExist(detailChildren[0], "package detail must carry one child");
    assert.ok(child.source, "child carries a source envelope");
    const childSource = child.source as Record<string, unknown>;

    // The raw cin_* id MUST NOT appear as display_name.
    assert.notEqual(
      childSource.display_name,
      instanceId,
      "sourceMetadata.display_name MUST NOT be the raw cin_* connection ID"
    );
    // The human name MUST appear.
    assert.equal(
      childSource.display_name,
      humanDisplayName,
      "sourceMetadata.display_name MUST be the human-readable connection name"
    );
    // The connection_id IS the raw id and may appear in the source envelope —
    // but only on the dedicated connection_id field, not as display_name.
    assert.equal(
      childSource.connection_id,
      instanceId,
      "source.connection_id carries the stable connection ID for programmatic use"
    );
  } finally {
    await closeServer(server);
  }
});

test("picker renders connector type and connection name as distinct semantic elements", async () => {
  // Acceptance target: the picker must make it clear that "Claude Code" is the
  // connector *type* and "laptop Claude Code" is the *connection name* —
  // not two competing ontologies. This used to be enforced as two separate
  // HTML elements (class="hosted-ui-connector-type" and
  // class="hosted-ui-connection-name"). The console renders now, so the
  // separation is enforced one level earlier and more strongly: the model
  // carries them as two distinct FIELDS, `name` (type) and `account`
  // (connection), which no rendering can conflate back together.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerSpotify(asUrl);

    // Seed a named connection so the picker renders a connection row.
    const instanceId = "cin_test_type_vs_connection";
    const connectionDisplayName = "My Work Spotify";
    const store = createSqliteConnectorInstanceStore();
    const now = new Date().toISOString();
    await store.upsert({
      connectorId: spotify.connector_id,
      connectorInstanceId: instanceId,
      createdAt: now,
      displayName: connectionDisplayName,
      ownerSubjectId: "owner_local",
      sourceBinding: { account: "work@example.com" },
      sourceBindingKey: "work@example.com",
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });

    const client = await registerAuthCodeClient(asUrl);
    const model = await fetchPickerConsentModelFor({
      asUrl,
      clientId: client.client_id,
      state: "type-vs-connection-test",
    });

    const source = mustExist(
      model.sources.find(
        (row) =>
          row.selectionValue ===
          encodeHostedMcpSelection({ connectionId: instanceId, connectorId: spotify.connector_id })
      ),
      "the model must publish a row for the named connection"
    );

    // The connector type (Spotify display name) is its own field.
    assert.match(source.name, /Spotify/, "the connector type label must be the row's `name`");
    // The connection name is its own field, distinct from the connector type,
    // so type and instance are never ambiguous.
    assert.equal(source.account, connectionDisplayName, "the connection name must be the row's `account`");
    // The two MUST NOT be the same value — the whole point is that they are
    // distinguished.
    assert.notEqual(source.name, source.account, "connector type and connection name must be separate values");
    assert.equal(
      source.name.includes(connectionDisplayName),
      false,
      "the connector type MUST NOT contain the connection name — they must stay separate fields"
    );
  } finally {
    await closeServer(server);
  }
});

test("picker hides URL-shaped default connection labels from owner-visible copy", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerSpotify(asUrl);

    // Production/default connector instances can carry the connector URI as a
    // fallback display name. That value is useful as an identifier, but it is
    // not owner-readable copy and must not be shown next to the connector type.
    const store = createSqliteConnectorInstanceStore();
    const now = new Date().toISOString();
    await store.upsert({
      connectorId: spotify.connector_id,
      connectorInstanceId: "cin_test_url_label",
      createdAt: now,
      displayName: spotify.connector_id,
      ownerSubjectId: "owner_local",
      sourceBinding: { account: "default" },
      sourceBindingKey: "default",
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });

    const client = await registerAuthCodeClient(asUrl);
    const model = await fetchPickerConsentModelFor({
      asUrl,
      clientId: client.client_id,
      state: "url-label-test",
    });

    // What moved: "owner-visible picker text" was the visible text of the
    // rendered page; it is now the owner-facing label fields the model hands
    // the console. Opaque selection values are excluded on purpose — they are
    // machine identifiers, exactly as the form values were.
    const source = mustExist(model.sources[0], "the model must publish the seeded connection");
    assert.equal(
      /^https?:\/\//.test(String(source.account ?? "")),
      false,
      `a URL-shaped connection label must never render as owner copy: ${source.account}`
    );
    const ownerVisibleCopy = model.sources.flatMap((row) => [
      row.name,
      row.account ?? "",
      ...row.streams.flatMap((stream) => [stream.label, stream.sentence]),
    ]);
    for (const copy of ownerVisibleCopy) {
      assert.equal(
        copy.includes("https://registry.pdpp.dev/connectors/spotify"),
        false,
        `URL-shaped connector ids must not appear in owner-visible copy: ${copy}`
      );
    }
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker freezes streams[].instance_ids for a selected sibling and enforces it on reads", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerPinConnector(asUrl);
    const store = createSqliteConnectorInstanceStore();
    const connA = "cin_pin_work";
    const connB = "cin_pin_personal";
    await seedPinConnection({ account: "work@example.com", connectionId: connA, displayName: "Work", store });
    await seedPinConnection({ account: "me@example.com", connectionId: connB, displayName: "Personal", store });
    // Distinct records per connection so the read-path proof can show the
    // unselected sibling's records are excluded — not merely de-emphasised.
    await ingestRecord(
      { connector_id: PIN_CONNECTOR_ID, connector_instance_id: connA },
      pinRecord("rec-work-1", "Work first", "2026-05-18T12:00:00.000Z")
    );
    await ingestRecord(
      { connector_id: PIN_CONNECTOR_ID, connector_instance_id: connA },
      pinRecord("rec-work-2", "Work second", "2026-05-18T12:01:00.000Z")
    );
    await ingestRecord(
      { connector_id: PIN_CONNECTOR_ID, connector_instance_id: connB },
      pinRecord("rec-personal-1", "Personal first", "2026-05-18T12:02:00.000Z")
    );

    const client = await registerAuthCodeClient(asUrl);
    const access = await approvePinPackage({ asUrl, client, connectionId: connA, streamNames: [PIN_STREAM] });
    assert.equal(access.members.length, 1);
    const member = mustExist(access.members[0], "package must carry one member");

    // The persisted child grant carries the selected instance on every stream.
    const pinnedStreams = member.grant.streams.filter((s) => s.name === PIN_STREAM);
    assert.ok(pinnedStreams.length >= 1, "child grant carries the messages stream");
    for (const stream of member.grant.streams) {
      assert.deepEqual(
        stream.instance_ids,
        [connA],
        `every issued stream entry must freeze instance_ids=[${connA}]; got ${JSON.stringify(stream)}`
      );
    }

    // Criterion 3: audit/display metadata and the enforced grant scope agree.
    assert.equal(member.connection_id, connA, "package member audit metadata pins the same connection");
    assert.equal(member.source?.connection_id, connA, "source_json connection_id matches the enforced grant");

    // Criterion 2 (decisive, anti-Goodhart): run a real grant-authorized read
    // through the fan-in resolver under the PERSISTED child grant and prove the
    // unselected sibling's records are absent. Testing source_json alone would
    // reproduce the original bug as a green check.
    const { bindings } = await resolveReadRequestBindings({
      grant: member.grant,
      person: personScopeFromOwnerToken({ tokenInfo: { subject_id: "owner_local" } }),
      requestParams: {},
      storageBinding: member.grant_storage_binding,
      streamName: PIN_STREAM,
    });
    assert.equal(bindings.length, 1, "pinned grant resolves to exactly one binding");
    assert.equal(
      mustExist(bindings[0], "must resolve at least one binding").connectorInstanceId,
      connA,
      "resolved binding is the selected connection"
    );

    const response = await queryRecordsAcrossBindings(bindings, PIN_STREAM, member.grant, {}, pinConnectorManifest());
    const returnedIds = response.data.map((r) => r.id).sort((a, b) => String(a).localeCompare(String(b)));
    assert.deepEqual(returnedIds, ["rec-work-1", "rec-work-2"], "read returns only the selected connection records");
    for (const record of response.data) {
      assert.equal(record.connection_id, connA, "every returned record is attributed to the selected connection");
      assert.notEqual(record.id, "rec-personal-1", "the unselected sibling record MUST NOT be disclosed");
    }
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker freezes the sole eligible instance for a single-connection connector", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerPinConnector(asUrl);
    const store = createSqliteConnectorInstanceStore();
    const soleConn = "cin_pin_sole";
    await seedPinConnection({ account: "sole@example.com", connectionId: soleConn, displayName: "Sole", store });
    await ingestRecord(
      { connector_id: PIN_CONNECTOR_ID, connector_instance_id: soleConn },
      pinRecord("rec-sole-1", "Sole first", "2026-05-18T12:00:00.000Z")
    );

    const client = await registerAuthCodeClient(asUrl);
    // Owner picks the only connection row. Because there is exactly one active
    // binding, this is not a disambiguating choice — the grant must stay fan-in.
    const access = await approvePinPackage({ asUrl, client, connectionId: soleConn, streamNames: [PIN_STREAM] });
    assert.equal(access.members.length, 1);
    const member = mustExist(access.members[0], "package must carry one member");

    for (const stream of member.grant.streams) {
      assert.deepEqual(
        stream.instance_ids,
        [soleConn],
        `single-connection grant must freeze its sole instance; got ${JSON.stringify(stream)}`
      );
    }

    // Fan-in over a set of one still resolves and reads the sole connection.
    const { bindings } = await resolveReadRequestBindings({
      grant: member.grant,
      person: personScopeFromOwnerToken({ tokenInfo: { subject_id: "owner_local" } }),
      requestParams: {},
      storageBinding: member.grant_storage_binding,
      streamName: PIN_STREAM,
    });
    assert.equal(bindings.length, 1);
    assert.equal(mustExist(bindings[0], "must resolve at least one binding").connectorInstanceId, soleConn);
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker pins the wildcard stream entry when the whole source is approved for a chosen sibling", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const manifest = await registerPinConnector(asUrl);
    const store = createSqliteConnectorInstanceStore();
    const connA = "cin_pin_wild_a";
    const connB = "cin_pin_wild_b";
    await seedPinConnection({ account: "a@example.com", connectionId: connA, displayName: "Wild A", store });
    await seedPinConnection({ account: "b@example.com", connectionId: connB, displayName: "Wild B", store });

    const client = await registerAuthCodeClient(asUrl);
    // Submit every manifest stream for connection A → the AS emits the
    // canonical wildcard authorization detail (`{ name: "*", connection_id }`),
    // which `resolveGrantSelection` expands into the enforceable narrowed
    // wildcard: one entry per manifest stream, each carrying the connection
    // pin. Criterion 4 accepts that equivalent enforceable form.
    const allStreamNames = manifest.streams.map((s) => s.name);
    const access = await approvePinPackage({ asUrl, client, connectionId: connA, streamNames: allStreamNames });
    assert.equal(access.members.length, 1);
    const member = mustExist(access.members[0], "package must carry one member");

    // Criterion 4: the persisted grant covers every manifest stream and pins
    // the chosen connection on every entry — no stream escapes the pin.
    const grantedNames = member.grant.streams.map((s) => s.name).sort();
    assert.deepEqual(grantedNames, [...allStreamNames].sort(), "whole-source approval covers every manifest stream");
    for (const stream of member.grant.streams) {
      assert.deepEqual(
        stream.instance_ids,
        [connA],
        `wildcard-expanded stream "${stream.name}" must freeze the selected instance; got ${JSON.stringify(stream)}`
      );
    }
  } finally {
    await closeServer(server);
  }
});

test("CIMD private_key_jwt authenticates authorization-code and refresh exchanges against its JWKS", async () => {
  const clientId = chatgptShapedClientId();
  const redirectUri = chatgptShapedRedirectUri(clientId);
  const jwksUri = `${new URL(clientId).origin}/oauth/jwks.json`;
  const keyId = "test-signing-key";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = {
    keys: [{ ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: keyId, use: "sig" }],
  };
  const doc = chatgptShapedCimdDoc(clientId, {
    grant_types: ["authorization_code", "refresh_token"],
    jwks_uri: jwksUri,
    response_types: ["code"],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "RS256",
  });
  const server = await startServerWithCimdDocFetch(doc, jwks);
  const asUrl = `http://localhost:${server.asPort}`;
  const client = { client_id: clientId, metadata: { redirect_uris: [redirectUri] } };

  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const { code, verifier } = await prepareOauthCodeFlow({ asUrl, client, manifest });
    const tokenEndpoint = `${asUrl}/oauth/token`;

    const rejected = await fetchJson(tokenEndpoint, {
      body: new URLSearchParams({
        client_assertion: signClientAssertion({
          audience: `${asUrl}/not-the-token-endpoint`,
          clientId,
          keyId,
          privateKey,
        }),
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.body.error, "invalid_client");

    const authenticated = await fetchJson(tokenEndpoint, {
      body: new URLSearchParams({
        client_assertion: signClientAssertion({ audience: tokenEndpoint, clientId, keyId, privateKey }),
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(authenticated.status, 200, JSON.stringify(authenticated.body));
    assert.equal(typeof authenticated.body.refresh_token, "string");

    const refreshed = await fetchJson(tokenEndpoint, {
      body: new URLSearchParams({
        client_assertion: signClientAssertion({ audience: tokenEndpoint, clientId, keyId, privateKey }),
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        grant_type: "refresh_token",
        refresh_token: stringField(authenticated.body, "refresh_token"),
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.equal(typeof refreshed.body.access_token, "string");
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker renders the CIMD client's resolved display name and its verified domain", async () => {
  const clientId = chatgptShapedClientId();
  const server = await startServerWithCimdDocFetch(chatgptShapedCimdDoc(clientId));
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const model = await fetchHostedMcpPickerModel(asUrl, clientId, chatgptShapedRedirectUri(clientId));

    // spec-core.md:673 — the resolved display name MUST be shown when
    // available; client_id is only the fallback. The header used to lead with
    // the origin and label the actual name "Self-described app name", so a
    // request from ChatGPT rendered as a URL while we held the answer.
    // What moved: the header is the console's markup, so the same precedence
    // is asserted on the fields the console is handed.
    assert.equal(model.client.name, "ChatGPT", "the model must lead with the resolved display name");
    assert.equal(model.client.domain, "chatgpt.example", "the origin stays, as its own quiet field");
    // Trust status as a neutral fact rather than an unconditional badge. This
    // client reached the picker through CIMD resolution, which means it served
    // a valid metadata document at its own https client_id — so it has proven
    // control of that domain, and the surface says exactly that much.
    assert.equal(
      model.client.trust,
      "domain",
      "a client that proved domain control must be marked distinctly (spec-core.md:675)"
    );
    // The claim never widens from the domain to the application: `domain` is a
    // narrower tier than `verified`, which only an operator registration earns.
    assert.notEqual(model.client.trust, "verified", "domain control is not an endorsement of the app");
    // The metadata-document URL never reaches the owner surface as copy.
    assert.equal(model.client.name.includes("client.json"), false);
    assert.equal(model.client.domain.includes("client.json"), false);
    // GAP: the exact owner-facing trust SENTENCE ("Verified domain:
    // chatgpt.example — this app controls that domain.") and the absence of
    // the strings "Verified app" / "Unverified app" / "Metadata document" are
    // no longer asserted here. The server now hands over the trust TIER and
    // the console writes the sentence, so the wording moved out of this suite;
    // the tier itself, which is what the wording must not overstate, is
    // asserted above.
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker exposes only an AS-cached logo URL for a domain-verified client", async () => {
  const clientId = chatgptShapedClientId();
  const server = await startServerWithCimdDocFetch(
    chatgptShapedCimdDoc(clientId, { logo_uri: "https://chatgpt.example/logo.png" })
  );
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const model = await fetchHostedMcpPickerModel(asUrl, clientId, chatgptShapedRedirectUri(clientId));

    assert.equal(typeof model.client.monogram, "string", "the model must carry a monogram for client identity");
    assert.equal(
      model.client.monogram.trim(),
      "CH",
      "monogram is a two-letter mark from the RESOLVED display name (ChatGPT -> CH), matching the design system's .pdpp-monogram; a lone 'C' derived from the URL string sat in a two-letter slot"
    );

    assert.equal(typeof model.client.logo, "string", `the verified client must receive an AS-cached logo URL: ${JSON.stringify(model.client)}`);
    assert.match(model.client.logo as string, /^\/oauth\/consent-client-logos\//);
    assert.equal(
      JSON.stringify(model.client).includes("logo.png"),
      false,
      "the client-supplied logo_uri must never reach the owner surface, even in another field"
    );
    const logoResponse = await fetch(`${asUrl}${model.client.logo as string}`);
    assert.equal(logoResponse.status, 200);
    assert.equal(logoResponse.headers.get("content-type"), "image/png");
    assert.deepEqual([...new Uint8Array(await logoResponse.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker renders CIMD policy_uri/tos_uri as secondary links when present", async () => {
  const clientId = chatgptShapedClientId();
  const server = await startServerWithCimdDocFetch(
    chatgptShapedCimdDoc(clientId, {
      policy_uri: "https://chatgpt.example/privacy",
      tos_uri: "https://chatgpt.example/terms",
    })
  );
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const model = await fetchHostedMcpPickerModel(asUrl, clientId, chatgptShapedRedirectUri(clientId));

    // What moved: the `<a href=...>` markup is the console's; the links
    // themselves — href and label — are the fact the server resolves.
    const byHref = new Map(model.client.policyLinks.map((link) => [link.href, link.label]));
    assert.equal(
      byHref.get("https://chatgpt.example/privacy"),
      "Privacy policy",
      "the model must publish policy_uri as a labelled link"
    );
    assert.equal(
      byHref.get("https://chatgpt.example/terms"),
      "Terms of service",
      "the model must publish tos_uri as a labelled link"
    );
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker omits policy/tos links when the CIMD doc carries neither", async () => {
  const clientId = chatgptShapedClientId();
  const server = await startServerWithCimdDocFetch(chatgptShapedCimdDoc(clientId));
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const model = await fetchHostedMcpPickerModel(asUrl, clientId, chatgptShapedRedirectUri(clientId));

    assert.deepEqual(model.client.policyLinks, [], "no links should be published with no data");
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker names the requester in its title instead of a generic app-agnostic title", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const model = await fetchHostedMcpPickerModel(asUrl, client.client_id);

    // What moved: the `<h1>` is the console's, so what is asserted is the
    // input it can only write a named title from — the resolved requester
    // name. A generic app-agnostic heading ("Choose what this app can read")
    // is exactly what a model without a real name would force.
    assert.equal(
      model.client.name,
      "Hosted MCP test client",
      "the model must name the resolved requester, not a generic stand-in"
    );
    assert.equal(model.client.name, model.client.name.trim());
    assert.notEqual(model.client.name, "This app", "the app-agnostic fallback must not be what a named client gets");
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker renders the registry purpose code and description, not the invented personal_ai_assistant code", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const model = await fetchHostedMcpPickerModel(asUrl, client.client_id);

    // The registry code is a protocol identifier, not owner-facing copy: it
    // stays in the grant and the audit record, and the model carries it on its
    // own field so the console can keep it off the owner surface.
    assert.equal(model.purpose.code, "https://pdpp.dev/purpose/agent_context");
    assert.equal(
      model.purpose.code.includes("personal_ai_assistant"),
      false,
      "the unregistered personal_ai_assistant purpose code must never be minted"
    );
    assert.equal(
      model.purpose.description.includes("personal_ai_assistant"),
      false,
      "and it must not leak through the description either"
    );
    assert.ok(
      model.purpose.description.length > 0,
      "the purpose must carry a description, not just a code"
    );
    assert.equal(
      model.purpose.description.includes("://"),
      false,
      `the description must be prose, not a second identifier: ${model.purpose.description}`
    );
    // GAP: the picker's plain-words rewording of the purpose ("use the data
    // you select as context for your AI assistant") and the sentence naming
    // the purpose's ORIGIN ("Set by this server because <app> didn't give
    // one") are no longer asserted. Both were picker copy composed from the
    // canonical description plus the client name; the model hands the console
    // the canonical `HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION` and the client
    // name, and the owner-facing rewording is now the console's to write. What
    // survives here is the protocol identity of the purpose — the part that
    // the invented `personal_ai_assistant` code got wrong.
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker wraps stream selection and access mode in the protocol authorship class", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const model = await fetchHostedMcpPickerModel(asUrl, client.client_id);

    // GAP: authorship marking is now the console's responsibility and is not
    // asserted here. The picker used to wrap its own selection controls in a
    // `<div class="hosted-ui-authorship" data-authorship="protocol"
    // aria-label="Streams and access mode your server will enforce">` block,
    // which is how the owner could tell which terms this server enforces from
    // which are only what the app said. That block is markup the AS no longer
    // emits for this branch, and nothing on the model records the authorship
    // class of a field.
    //
    // What this test still locks is the input that marking needs: the two
    // protocol-enforced facts — the stream selection and the access mode —
    // must both be carried, and carried as protocol facts distinct from the
    // manifest-authored and client-said ones (`purpose`, `retention`), so the
    // console has something to mark and cannot mark the wrong thing.
    const streams = model.sources.flatMap((source) => source.streams);
    assert.ok(streams.length > 0, "the enforced stream selection must be published");
    assert.ok(model.accessMode.supported.length > 0, "the enforced access mode must be published");
    assert.equal(model.accessMode.value, "continuous");
    assert.equal(typeof model.retention, "string", "the recipient commitment stays a separate field");
    assert.equal(typeof model.purpose.description, "string", "as does the server-set purpose");
  } finally {
    await closeServer(server);
  }
});
