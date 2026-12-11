// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

// A desktop install with remote access on: ChatGPT reaches the server through the route's public
// address, and ChatGPT's client metadata names private_key_jwt. The client signs its assertion for
// the token endpoint that discovery published, which is the public address. Walk 5 (2026-12-10)
// signed in, allowed the app, and then the token request got 401 in 1 ms.
const ROUTE = "https://fixture.app.lhr.life";
const REACHABILITY_FIELDS = ["PDPP_BIND_HOST", "PDPP_REFERENCE_ORIGIN", "PDPP_TRUSTED_HOSTS", "PDPP_TRUSTED_PROXIES"] as const;
const DESKTOP_REACHABILITY_ENV = JSON.parse(
  readFileSync(new URL("./fixtures/desktop-reachability-env.json", import.meta.url), "utf8")
) as Record<string, string>;
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const PASSWORD = "held route owner password 6604";

function applyDesktopReachabilityEnv(): () => void {
  const names = [...REACHABILITY_FIELDS, "CONSOLE_PUBLIC_URL", "AS_PUBLIC_URL", "AS_ISSUER", "PDPP_AS_URL", "PDPP_RS_URL"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of REACHABILITY_FIELDS) {
    if (name in DESKTOP_REACHABILITY_ENV) process.env[name] = DESKTOP_REACHABILITY_ENV[name];
    else delete process.env[name];
  }
  process.env.CONSOLE_PUBLIC_URL = "http://127.0.0.1:7664";
  delete process.env.AS_PUBLIC_URL;
  delete process.env.AS_ISSUER;
  return () => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  };
}

function signAssertion(privateKey: import("node:crypto").KeyObject, claims: Record<string, unknown>, keyId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: keyId, typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${body}`), privateKey).toString("base64url");
  return `${header}.${body}.${signature}`;
}

// Every level the server calls exists; only warnings are kept.
function quietLogger(warnings: string[]): Record<string, unknown> {
  const logger: Record<string, unknown> = {};
  for (const level of ["trace", "debug", "info", "error", "fatal"]) logger[level] = () => undefined;
  logger.warn = (fields: unknown, message?: string) => warnings.push(`${message ?? ""} ${JSON.stringify(fields)}`);
  logger.child = () => logger;
  return logger;
}

interface Walk {
  readonly clientId: string;
  readonly redirectUri: string;
  /** Runs the token exchange with an assertion whose `aud` is `audience`, sent through the route. */
  exchange(
    audience: string | string[],
    options?: { forwardedHost?: string }
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  /** What the server wrote to its log. */
  readonly logged: string[];
}

async function withChatGptThroughRoute(run: (walk: Walk) => Promise<void>): Promise<void> {
  const logged: string[] = [];
  const fixture = "./hosted-mcp-oauth.fixture.ts";
  const { fetchJson, hostedMcpAuthorizationDetails, mustExist, pkceChallenge, registerAuthorizedSpotify, reviewConsent } =
    (await import(fixture)) as typeof import("./hosted-mcp-oauth.fixture.ts");
  const clientId = `https://chatgpt.example/oauth/${randomBytes(6).toString("hex")}/client.json`;
  const redirectUri = `${new URL(clientId).origin}/connector/oauth/callback`;
  const jwksUri = `${new URL(clientId).origin}/oauth/jwks.json`;
  const keyId = "chatgpt-signing-key";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: keyId, use: "sig" }] };
  const doc = {
    client_id: clientId,
    client_name: "ChatGPT",
    grant_types: ["authorization_code", "refresh_token"],
    jwks_uri: jwksUri,
    redirect_uris: [redirectUri],
    response_types: ["code"],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "RS256",
  };
  const restore = applyDesktopReachabilityEnv();
  const server = await startServer({
    asPort: 0, rsPort: 0, dbPath: ":memory:", ownerAuthPassword: PASSWORD, quiet: true, ignoreAmbientPublicUrls: false,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    publishedOrigins: () => [ROUTE],
    logger: quietLogger(logged) as never,
    cimdFetchDependencies: {
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (input) =>
        new Response(JSON.stringify(String(input) === jwksUri ? jwks : doc), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      isGlobalUnicastAddressImpl: () => true,
    },
  });
  try {
    const asUrl = `http://127.0.0.1:${server.asPort}`;
    process.env.PDPP_AS_URL = asUrl;
    process.env.PDPP_RS_URL = `http://127.0.0.1:${server.rsPort}`;
    const login = await fetch(`${asUrl}/owner/login`, {
      body: JSON.stringify({ password: PASSWORD }), headers: { "Content-Type": "application/json" }, method: "POST", redirect: "manual",
    });
    const session = mustExist(
      login.headers.getSetCookie().find((cookie) => cookie.startsWith("pdpp_owner_session="))?.split(";")[0],
      "owner session cookie"
    );
    // Requests reach the listeners the way the console relays them: from loopback, carrying the route's host.
    const viaRoute = { "x-forwarded-host": new URL(ROUTE).host, "x-forwarded-proto": "http" };
    const manifest = await registerAuthorizedSpotify(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL(`${asUrl}/oauth/authorize`);
    for (const [name, value] of Object.entries({
      authorization_details: JSON.stringify(hostedMcpAuthorizationDetails(manifest)),
      client_id: clientId, code_challenge: pkceChallenge(verifier), code_challenge_method: "S256",
      redirect_uri: redirectUri, resource: `${ROUTE}/mcp`, response_type: "code", state: "walk-5",
    })) authorize.searchParams.set(name, value);
    const authorized = await fetch(authorize, { headers: { ...viaRoute, Cookie: session }, redirect: "manual" });
    assert.equal(authorized.status, 302, await authorized.clone().text());
    const requestUri = mustExist(
      new URL(mustExist(authorized.headers.get("location"), "consent redirect"), asUrl).searchParams.get("request_uri"),
      "request_uri"
    );
    const approved = await fetch(`${asUrl}/consent/approve`, {
      body: JSON.stringify({
        approval_review_revision: await reviewConsent(asUrl, requestUri, "owner_local", undefined, session),
        confirm_reviewed_decision: "1", request_uri: requestUri,
      }),
      headers: { ...viaRoute, Accept: "application/json", "Content-Type": "application/json", Cookie: session },
      method: "POST", redirect: "manual",
    });
    assert.equal(approved.status, 302, await approved.clone().text());
    const code = mustExist(new URL(mustExist(approved.headers.get("location"), "callback")).searchParams.get("code"), "code");
    let used = false;
    await run({
      clientId,
      redirectUri,
      logged,
      async exchange(audience, options = {}) {
        const now = Math.floor(Date.now() / 1000);
        const assertion = signAssertion(
          privateKey,
          { aud: audience, exp: now + 60, iat: now, iss: clientId, sub: clientId },
          keyId
        );
        assert.equal(used, false, "an authorization code is single use: one exchange per walk");
        used = true;
        return await fetchJson(`${asUrl}/oauth/token`, {
          body: new URLSearchParams({
            client_assertion: assertion, client_assertion_type: ASSERTION_TYPE, code, code_verifier: verifier,
            grant_type: "authorization_code", redirect_uri: redirectUri,
          }).toString(),
          headers: {
            ...viaRoute,
            ...(options.forwardedHost ? { "x-forwarded-host": options.forwardedHost } : {}),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          method: "POST",
        });
      },
    });
  } finally {
    await closeTestServer(server);
    restore();
  }
}

test("with remote access on, ChatGPT's private_key_jwt assertion for the public token endpoint authenticates", async () => {
  await withChatGptThroughRoute(async (walk) => {
    const result = await walk.exchange(`${ROUTE}/oauth/token`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(typeof result.body.access_token, "string");
  });
});

test("with remote access on, an assertion naming the issuer authenticates", async () => {
  await withChatGptThroughRoute(async (walk) => {
    const result = await walk.exchange(ROUTE);
    assert.equal(result.status, 200, JSON.stringify(result.body));
  });
});

test("with remote access on, an assertion for another server's token endpoint is refused", async () => {
  await withChatGptThroughRoute(async (walk) => {
    const result = await walk.exchange("https://another.example/oauth/token");
    assert.equal(result.status, 401, JSON.stringify(result.body));
    assert.equal(result.body.error, "invalid_client");
  });
});

test("a rejected assertion is logged with its reason and nothing secret", async () => {
  await withChatGptThroughRoute(async (walk) => {
    const result = await walk.exchange("https://another.example/oauth/token");
    assert.equal(result.status, 401);
    const rejections = walk.logged.filter((entry) => entry.startsWith("token endpoint rejected client authentication"));
    assert.equal(rejections.length, 1, walk.logged.join("\n"));
    const [line] = rejections;
    assert.match(line ?? "", /"reason":"audience_mismatch"/);
    assert.match(line ?? "", /"code":"invalid_client"/);
    assert.ok(!(line ?? "").includes("another.example"), "the assertion's contents stay out of the log");
  });
});

test("a host named only by a request header is never an accepted audience", async () => {
  await withChatGptThroughRoute(async (walk) => {
    // The assertion names exactly the address the forged headers spell (scheme from X-Forwarded-Proto, host from X-Forwarded-Host).
    const result = await walk.exchange("http://evil.example/oauth/token", { forwardedHost: "evil.example" });
    assert.equal(result.status, 401, JSON.stringify(result.body));
  });
});
