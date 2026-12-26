// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The pushed authorization endpoint takes a standard RFC 9126 request.
 *
 * Core, "Authorization privacy boundary": the AS applies its boundary at every supported authorization entry point,
 * "including pushed authorization requests", and "MUST use the pushed-request binding's validation and response rules".
 * RFC 9126 Section 2.1: the request carries the parameters of an authorization request (client_id, redirect_uri,
 * response_type, code_challenge, state, authorization_details) and client authentication; Section 2.2: the answer is
 * 201 with request_uri and expires_in; Section 4: the authorization endpoint takes client_id and request_uri.
 *
 * Every case drives a real server over HTTP.
 */

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { claimPushedAuthorizationRequest, stageOAuthAuthorizationCodeRequest } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { closeTestServer, type TestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const REDIRECT_URI = "https://client.example/callback";
const REFERENCE_IMPL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function startTestServer(): Promise<TestServer> {
  return startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  }) as Promise<TestServer>;
}

async function json(url: string, init: RequestInit = {}): Promise<{ body: Record<string, unknown>; status: number; headers: Headers }> {
  const resp = await fetch(url, init);
  return { body: (await resp.json()) as Record<string, unknown>, status: resp.status, headers: resp.headers };
}

async function registerSpotify(asUrl: string): Promise<{ connector_id: string; source_declaration?: { source?: { id?: string } } }> {
  const raw = JSON.parse(readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8"));
  const canonical = canonicalConnectorKeyFromManifest(raw);
  const manifest = canonical ? { ...raw, connector_id: canonical } : raw;
  const { status } = await json(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(status, 201);
  const now = new Date().toISOString();
  const connectorInstanceId = `cin_hosted_${manifest.connector_id}`;
  await createSqliteConnectorInstanceStore().upsert({
    connectorId: manifest.connector_id,
    connectorInstanceId,
    createdAt: now,
    displayName: "test account",
    ownerSubjectId: "owner_local",
    sourceBinding: { fixture: connectorInstanceId },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
  return manifest;
}

async function registerClient(asUrl: string, name: string): Promise<string> {
  const { body, status } = await json(`${asUrl}/oauth/register`, {
    body: JSON.stringify({
      application_type: "web",
      client_name: name,
      grant_types: ["authorization_code"],
      redirect_uris: [REDIRECT_URI],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(status, 201);
  return body.client_id as string;
}

function details(manifest: Awaited<ReturnType<typeof registerSpotify>>): unknown[] {
  return [
    {
      access_mode: "continuous",
      purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
      purpose_description: "Use PDPP data through hosted MCP.",
      source: {
        id:
          manifest.source_declaration?.source?.id ??
          `https://registry.pdpp.dev/connectors/${encodeURIComponent(manifest.connector_id)}`,
      },
      streams: [{ fields: ["*"], name: "*" }],
      type: "https://pdpp.dev/data-access",
    },
  ];
}

function pushedForm(clientId: string, manifest: Awaited<ReturnType<typeof registerSpotify>>, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    authorization_details: JSON.stringify(details(manifest)),
    client_id: clientId,
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"),
    code_challenge_method: "S256",
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    state: "pushed-state",
    ...extra,
  });
}

function push(asUrl: string, form: URLSearchParams) {
  return json(`${asUrl}/oauth/par`, {
    body: form.toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
}

function authorizeWithRequestUri(asUrl: string, clientId: string, requestUri: string) {
  const url = new URL(`${asUrl}/oauth/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("request_uri", requestUri);
  return fetch(url, { redirect: "manual" });
}

test("the conformance kit can redeem the code issued after the owner's review", async () => {
  const kitRoutes = JSON.parse(readFileSync(new URL("../../conformance/v3/parts/routes.json", import.meta.url), "utf8")) as {
    routes: { tokenExchange: { method: string; url: string; as: string; headers: Record<string, string>; body: string } };
  };
  const route = kitRoutes.routes.tokenExchange;
  assert.equal(route.as, "none");
  assert.equal(route.method, "POST");
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const clientId = await registerClient(asUrl, "Kit authorization-code client");
    const verifier = randomBytes(32).toString("base64url");
    const authorization = details(manifest).map((detail) => ({ ...(detail as Record<string, unknown>), streams: [{ name: "*", fields: ["*"] }] }));
    const pushed = await push(asUrl, pushedForm(clientId, manifest, {
      authorization_details: JSON.stringify(authorization),
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }));
    assert.equal(pushed.status, 201, JSON.stringify(pushed.body));
    assert.equal(typeof pushed.body.request_uri, "string");
    const uri = pushed.body.request_uri as string;
    assert.equal((await authorizeWithRequestUri(asUrl, clientId, uri)).status, 302);
    const review = await json(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: uri, subject_id: "owner_local" }),
      headers: { Accept: "application/json", "Content-Type": "application/json" }, method: "POST",
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    const approve = await fetch(`${asUrl}/consent/approve`, {
      body: new URLSearchParams({
        request_uri: uri, approval_review_revision: String(review.body.approval_review_revision), confirm_reviewed_decision: "1",
      }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" }, method: "POST", redirect: "manual",
    });
    assert.equal(approve.status, 302);
    const code = new URL(approve.headers.get("location") ?? "").searchParams.get("code");
    assert.ok(code);
    const values: Record<string, string> = { code, codeVerifier: verifier, clientId, redirectUri: REDIRECT_URI };
    const body = route.body.replace(/\{([A-Za-z]+)\}/gu, (whole, key: string) =>
      Object.hasOwn(values, key) ? encodeURIComponent(values[key] ?? "") : whole);
    assert.doesNotMatch(body, /[{}]/u);
    const exchanged = await json(route.url.replace("{as}", asUrl), { body, headers: route.headers, method: route.method });
    assert.equal(exchanged.status, 200, JSON.stringify(exchanged.body));
    assert.equal(typeof exchanged.body.access_token, "string");
  } finally {
    await closeTestServer(server);
  }
});

test("a standard pushed request is accepted and its request_uri completes an authorization", async () => {
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const clientId = await registerClient(asUrl, "Pushed client");
    const pushed = await push(asUrl, pushedForm(clientId, manifest));
    assert.equal(pushed.status, 201, JSON.stringify(pushed.body));
    assert.equal(pushed.headers.get("cache-control"), "no-store");
    assert.equal(typeof pushed.body.request_uri, "string");
    assert.ok(Number.isInteger(pushed.body.expires_in) && Number(pushed.body.expires_in) > 0);
    const requestUri = pushed.body.request_uri as string;

    const authorize = await authorizeWithRequestUri(asUrl, clientId, requestUri);
    assert.equal(authorize.status, 302);
    const consent = new URL(authorize.headers.get("location") ?? "", asUrl);
    assert.equal(consent.pathname, "/consent");
    assert.equal(consent.searchParams.get("request_uri"), requestUri);

    const review = await json(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local" }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    const approve = await fetch(`${asUrl}/consent/approve`, {
      body: new URLSearchParams({
        approval_review_revision: review.body.approval_review_revision as string,
        confirm_reviewed_decision: "1",
        request_uri: requestUri,
      }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });
    assert.equal(approve.status, 302, await approve.clone().text());
    const back = new URL(approve.headers.get("location") ?? "");
    assert.equal(back.origin + back.pathname, REDIRECT_URI);
    assert.equal(back.searchParams.get("state"), "pushed-state");
    assert.ok(back.searchParams.get("code"), "the approval returns the client to its redirect_uri with a code");
  } finally {
    await closeTestServer(server);
  }
});

test("a pushed request that names parameters the AS does not know still succeeds", async () => {
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const clientId = await registerClient(asUrl, "Extra parameters");
    const pushed = await push(asUrl, pushedForm(clientId, manifest, { x_vendor_hint: "1", ui_locales: "en" }));
    assert.equal(pushed.status, 201, JSON.stringify(pushed.body));
  } finally {
    await closeTestServer(server);
  }
});

test("a pushed request is refused as OAuth refuses it", async () => {
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const clientId = await registerClient(asUrl, "Refused client");
    const unregisteredRedirect = await push(asUrl, pushedForm(clientId, manifest, { redirect_uri: "https://elsewhere.example/cb" }));
    assert.equal(unregisteredRedirect.status, 400);
    assert.equal(unregisteredRedirect.body.error, "invalid_request");
    const shortChallenge = await push(asUrl, pushedForm(clientId, manifest, { code_challenge: "too-short" }));
    assert.equal(shortChallenge.status, 400);
    assert.equal(shortChallenge.body.error, "invalid_request");
    const wrongMethod = await push(asUrl, pushedForm(clientId, manifest, { code_challenge_method: "plain" }));
    assert.equal(wrongMethod.status, 400);
    assert.equal(wrongMethod.body.error, "invalid_request");
    for (const name of ["redirect_uri", "response_type", "code_challenge", "code_challenge_method", "authorization_details"]) {
      const form = pushedForm(clientId, manifest);
      form.delete(name);
      const incomplete = await push(asUrl, form);
      assert.equal(incomplete.status, 400);
      assert.equal(incomplete.body.error, "invalid_request");
      assert.equal(incomplete.body.error_description, `${name} is required`);
    }
    const unknownClient = await push(asUrl, pushedForm("client_that_does_not_exist", manifest));
    assert.equal(unknownClient.status, 401);
    assert.equal(unknownClient.body.error, "invalid_client");
    const withRequestUri = await push(asUrl, pushedForm(clientId, manifest, { request_uri: "urn:x:y" }));
    assert.equal(withRequestUri.status, 400, "RFC 9126 Section 2.1: request_uri is not part of a pushed request");
    assert.equal(withRequestUri.body.error, "invalid_request");
  } finally {
    await closeTestServer(server);
  }
});

test("a request_uri is single use", async () => {
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const clientId = await registerClient(asUrl, "Single use");
    const requestUri = (await push(asUrl, pushedForm(clientId, manifest))).body.request_uri as string;
    assert.equal((await authorizeWithRequestUri(asUrl, clientId, requestUri)).status, 302);
    const again = await authorizeWithRequestUri(asUrl, clientId, requestUri);
    assert.equal(again.status, 400);
    assert.equal(((await again.json()) as { error: string }).error, "invalid_request");
  } finally {
    await closeTestServer(server);
  }
});

test("a request_uri expires", async () => {
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const clientId = await registerClient(asUrl, "Expiry");
    const requestUri = (await push(asUrl, pushedForm(clientId, manifest))).body.request_uri as string;
    getDb()
      .prepare("UPDATE oauth_authorization_codes SET expires_at = ? WHERE client_id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), clientId);
    assert.equal((await authorizeWithRequestUri(asUrl, clientId, requestUri)).status, 400);
  } finally {
    await closeTestServer(server);
  }
});

test("a client cannot use another client's request_uri", async () => {
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const owner = await registerClient(asUrl, "Pushing client");
    const other = await registerClient(asUrl, "Other client");
    const requestUri = (await push(asUrl, pushedForm(owner, manifest))).body.request_uri as string;
    assert.equal((await authorizeWithRequestUri(asUrl, other, requestUri)).status, 400);
    // The refusal does not use the request up: its own client still can.
    assert.equal((await authorizeWithRequestUri(asUrl, owner, requestUri)).status, 302);
  } finally {
    await closeTestServer(server);
  }
});

test("the first-party shape still works", async () => {
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const clientId = await registerClient(asUrl, "First party");
    const pushed = await json(`${asUrl}/oauth/par`, {
      body: JSON.stringify({ authorization_details: details(manifest), client_id: clientId }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(pushed.status, 201, JSON.stringify(pushed.body));
    assert.equal(pushed.headers.get("cache-control"), "no-store");
    assert.match(pushed.body.request_uri as string, /^urn:pdpp:pending-consent:/);
    assert.equal(typeof pushed.body.authorization_url, "string");
    // The shape still refuses a field it does not carry.
    const refused = await json(`${asUrl}/oauth/par`, {
      body: JSON.stringify({ authorization_details: details(manifest), client_id: clientId, nope: 1 }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(refused.status, 400);
  } finally {
    await closeTestServer(server);
  }
});

test("a request that names a source kind is refused on every way in, and the grant names the kind instead", async () => {
  const server = await startTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    const clientId = await registerClient(asUrl, "Names a kind");
    const [plain] = details(manifest) as Array<{ source: { id: string } }>;
    assert.ok(plain);
    for (const source of [
      { ...plain.source, kind: "connector" },
      { ...plain.source, kind: "provider_native" },
      { ...plain.source, kind: null },
      { id: "https://registry.pdpp.dev/connectors/not-here", kind: "connector" },
    ]) {
      const named: unknown[] = [{ ...plain, source }];
      const label = JSON.stringify(source);

      const form = await push(asUrl, pushedForm(clientId, manifest, { authorization_details: JSON.stringify(named) }));
      assert.equal(form.status, 400, label);
      assert.equal(form.body.error, "invalid_authorization_details", label);

      const postJson = (authorizationDetails: unknown[]) =>
        json(`${asUrl}/oauth/par`, {
          body: JSON.stringify({ authorization_details: authorizationDetails, client_id: clientId }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        });
      for (const refused of [await postJson(named), await postJson([plain, ...named])]) {
        assert.equal(refused.status, 400, label);
        assert.equal((refused.body.error as { code?: string }).code, "invalid_authorization_details", label);
      }

      const authorizeUrl = new URL(`${asUrl}/oauth/authorize`);
      authorizeUrl.search = pushedForm(clientId, manifest, { authorization_details: JSON.stringify(named) }).toString();
      const authorize = await fetch(authorizeUrl, { redirect: "manual" });
      assert.equal(authorize.status, 302, label);
      const back = new URL(authorize.headers.get("location") ?? "");
      assert.equal(back.origin, new URL(REDIRECT_URI).origin, label);
      assert.equal(back.searchParams.get("error"), "invalid_authorization_details", label);

      const device = await json(`${asUrl}/oauth/device_authorization`, {
        body: new URLSearchParams({
          authorization_details: JSON.stringify(named),
          client_id: clientId,
          resource: `http://localhost:${server.rsPort}/mcp`,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(device.status, 400, label);
      assert.equal(device.body.error, "invalid_authorization_details", label);
    }
    // The newer grant version is still accepted in a request.
    const versioned = [{ ...plain, grant_version: "0.2.0" }];
    const accepted = await push(asUrl, pushedForm(clientId, manifest, { authorization_details: JSON.stringify(versioned) }));
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  } finally {
    await closeTestServer(server);
  }
});

// The request_uri's single use and expiry are decided in SQL; Postgres runs the same statement shape on its own table.
const POSTGRES_URL = configuredPostgresTestUrl;
if (POSTGRES_URL) {
  test("Postgres: a request_uri is used once, by its own client, before it expires", async () => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    try {
      const stage = (deviceCode: string, clientId: string, expiresInSeconds: number) =>
        stageOAuthAuthorizationCodeRequest({
          clientId,
          codeChallenge: createHash("sha256").update(deviceCode).digest("base64url"),
          codeChallengeMethod: "S256",
          deviceCode,
          expiresInSeconds,
          redirectUri: REDIRECT_URI,
        });
      const tag = randomBytes(6).toString("hex");
      await stage(`dc_par_${tag}_a`, "client_a", 300);
      await stage(`dc_par_${tag}_b`, "client_b", -5);
      const uri = (code: string) => `urn:pdpp:pending-consent:${code}`;
      const claim = (code: string, clientId: string) =>
        claimPushedAuthorizationRequest({ baseUrl: "http://as.example", clientId, requestUri: uri(code) });
      assert.equal(await claim(`dc_par_${tag}_a`, "client_other"), null);
      assert.ok(await claim(`dc_par_${tag}_a`, "client_a"));
      assert.equal(await claim(`dc_par_${tag}_a`, "client_a"), null);
      assert.equal(await claim(`dc_par_${tag}_b`, "client_b"), null);
    } finally {
      await postgresQuery("DELETE FROM oauth_authorization_codes WHERE device_code LIKE 'dc_par_%'").catch(() => undefined);
      await closePostgresStorage();
      closeDb();
    }
  });
}
