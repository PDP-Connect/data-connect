// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import {
  hostedMcpAuthorizationDetails,
  mustExist,
  pkceChallenge,
  registerAuthCodeClient,
  registerAuthorizedSpotify,
} from "./hosted-mcp-oauth.fixture.ts";

const ROUTE = "https://fixture.app.lhr.life";
const OWNER_PASSWORD = "pending-consent-link-test-password";
const REDIRECT_URI = "https://client.example/callback";
const REACHABILITY_FIELDS = [
  "PDPP_BIND_HOST",
  "PDPP_REFERENCE_ORIGIN",
  "PDPP_TRUSTED_HOSTS",
  "PDPP_TRUSTED_PROXIES",
] as const;
const DESKTOP_ENV = JSON.parse(
  readFileSync(new URL("./fixtures/desktop-reachability-env.json", import.meta.url), "utf8")
) as Record<string, string>;

type Mode = "held" | "local";

function applyEnv(held: boolean): () => void {
  const names = [...REACHABILITY_FIELDS, "CONSOLE_PUBLIC_URL", "AS_PUBLIC_URL", "AS_ISSUER"];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of REACHABILITY_FIELDS) {
    if (held && n in DESKTOP_ENV) {
      process.env[n] = DESKTOP_ENV[n];
    } else {
      delete process.env[n];
    }
  }
  if (held) {
    process.env.CONSOLE_PUBLIC_URL = "http://127.0.0.1:7664";
  } else {
    delete process.env.CONSOLE_PUBLIC_URL;
  }
  delete process.env.AS_PUBLIC_URL;
  delete process.env.AS_ISSUER;
  return () => {
    for (const n of names) {
      if (saved[n] === undefined) {
        delete process.env[n];
      } else {
        process.env[n] = saved[n];
      }
    }
  };
}

interface Ctx {
  asPort: number;
  asUrl: string;
  clientId: string;
  manifest: Awaited<ReturnType<typeof registerAuthorizedSpotify>>;
  session: string;
}

async function withServer(mode: Mode, run: (c: Ctx) => Promise<void>): Promise<void> {
  const restore = applyEnv(mode === "held");
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: false,
    ownerAuthPassword: OWNER_PASSWORD,
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    ...(mode === "held" ? { publishedOrigins: () => [ROUTE] } : {}),
  } as never);
  try {
    const asUrl = `http://127.0.0.1:${server.asPort}`;
    const login = await fetch(`${asUrl}/owner/login`, {
      body: JSON.stringify({ password: OWNER_PASSWORD }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      redirect: "manual",
    });
    const session = mustExist(
      login.headers
        .getSetCookie()
        .find((c) => c.startsWith("pdpp_owner_session="))
        ?.split(";")[0],
      "owner session cookie"
    );
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    await run({ asPort: server.asPort, asUrl, clientId: client.client_id, manifest, session });
  } finally {
    await closeTestServer(server);
    restore();
  }
}

function modeHeaders(mode: Mode): Record<string, string> {
  if (mode === "held") {
    return { "x-forwarded-host": new URL(ROUTE).host, "x-forwarded-proto": "http" };
  }
  return {};
}

function expectedOrigin(mode: Mode, c: Ctx): string {
  return mode === "held" ? ROUTE : `http://127.0.0.1:${c.asPort}`;
}

interface RawResponse {
  body: string;
  location: string | undefined;
  status: number;
}

// Raw HTTP so each mode can set its own Host and forwarding headers.
function raw(c: Ctx, mode: Mode, method: string, path: string, body?: unknown): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      {
        headers: {
          ...modeHeaders(mode),
          Cookie: c.session,
          ...(payload === undefined
            ? {}
            : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
        },
        host: "127.0.0.1",
        method,
        path,
        port: c.asPort,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            body: Buffer.concat(chunks).toString("utf8"),
            location: res.headers.location,
            status: res.statusCode ?? 0,
          })
        );
      }
    );
    req.on("error", reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function authorizePath(c: Ctx, mode: Mode): string {
  const u = new URL("/oauth/authorize", c.asUrl);
  const resource = mode === "held" ? `${ROUTE}/mcp` : `${c.asUrl}/mcp`;
  for (const [k, v] of Object.entries({
    authorization_details: JSON.stringify(hostedMcpAuthorizationDetails(c.manifest)),
    client_id: c.clientId,
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")),
    code_challenge_method: "S256",
    redirect_uri: REDIRECT_URI,
    resource,
    response_type: "code",
    state: "consent-link-origin",
  })) {
    u.searchParams.set(k, v);
  }
  return u.pathname + u.search;
}

function assertConsentOrigin(mode: Mode, c: Ctx, url: string, label: string): void {
  const parsed = new URL(url, c.asUrl);
  assert.equal(parsed.origin, expectedOrigin(mode, c), `${label}: consent link origin`);
}

for (const mode of ["held", "local"] as const) {
  test(`pending consent link origin (${mode}): direct authorize`, async () => {
    await withServer(mode, async (c) => {
      const res = await raw(c, mode, "GET", authorizePath(c, mode));
      assert.equal(res.status, 302, res.body);
      const location = mustExist(res.location, "consent redirect");
      assertConsentOrigin(mode, c, location, "authorize");
      assert.ok(new URL(location, c.asUrl).searchParams.get("request_uri"), "carries request_uri");
    });
  });

  test(`pending consent link origin (${mode}): standard PAR then authorize`, async () => {
    await withServer(mode, async (c) => {
      const par = await raw(c, mode, "POST", "/oauth/par", {
        authorization_details: hostedMcpAuthorizationDetails(c.manifest),
        client_id: c.clientId,
        code_challenge: pkceChallenge(randomBytes(32).toString("base64url")),
        code_challenge_method: "S256",
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        state: "consent-link-origin",
      });
      assert.equal(par.status, 201, par.body);
      const requestUri = mustExist(
        (JSON.parse(par.body) as { request_uri?: string }).request_uri,
        "PAR request_uri"
      );
      const res = await raw(
        c,
        mode,
        "GET",
        `/oauth/authorize?client_id=${encodeURIComponent(c.clientId)}&request_uri=${encodeURIComponent(requestUri)}`
      );
      assert.equal(res.status, 302, res.body);
      assertConsentOrigin(mode, c, mustExist(res.location, "consent redirect"), "standard PAR");
    });
  });

  test(`pending consent link origin (${mode}): first-party PAR authorization_url`, async () => {
    await withServer(mode, async (c) => {
      const par = await raw(c, mode, "POST", "/oauth/par", {
        authorization_details: hostedMcpAuthorizationDetails(c.manifest),
        client_id: c.clientId,
      });
      assert.equal(par.status, 201, par.body);
      const authorizationUrl = mustExist(
        (JSON.parse(par.body) as { authorization_url?: string }).authorization_url,
        "first-party PAR authorization_url"
      );
      assertConsentOrigin(mode, c, authorizationUrl, "first-party PAR");
    });
  });
}
