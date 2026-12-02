// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Where the owner decides a hosted-MCP request. The server redirects to the
// console only at an origin an operator or launcher configured. With none
// configured it shows its own approval page; it never guesses an address.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

const ORIGIN_ENV_NAMES = ["PDPP_REFERENCE_ORIGIN", "CONSOLE_PUBLIC_URL"] as const;

async function withConsoleOrigin<T>(
  env: Partial<Record<(typeof ORIGIN_ENV_NAMES)[number], string>>,
  run: (authorizeUrl: URL) => Promise<T>
): Promise<T> {
  const saved = ORIGIN_ENV_NAMES.map((name) => [name, process.env[name]] as const);
  for (const name of ORIGIN_ENV_NAMES) {
    delete process.env[name];
  }
  Object.assign(process.env, env);
  const server = await startServer({
    asPort: 0,
    rsPort: 0,
    dbPath: ":memory:",
    quiet: true,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  try {
    const asUrl = `http://127.0.0.1:${server.asPort}`;
    const registration = await fetch(`${asUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        application_type: "web",
        client_name: "Console origin test app",
        grant_types: ["authorization_code"],
        redirect_uris: ["https://client.example/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(registration.status, 201);
    const client = (await registration.json()) as { client_id: string };
    const authorize = new URL("/oauth/authorize", asUrl);
    authorize.search = new URLSearchParams({
      client_id: client.client_id,
      code_challenge: createHash("sha256").update("console-origin-verifier-long-enough-for-pkce").digest("base64url"),
      code_challenge_method: "S256",
      redirect_uri: "https://client.example/callback",
      response_type: "code",
      state: "console-origin-state",
    }).toString();
    return await run(authorize);
  } finally {
    await closeTestServer(server);
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

test("with no console origin configured, /oauth/authorize shows the server's own approval page", async () => {
  await withConsoleOrigin({}, async (authorize) => {
    const response = await fetch(authorize, { redirect: "manual" });

    assert.equal(response.status, 200, "no redirect to an address nobody configured");
    assert.equal(response.headers.get("location"), null);
    const html = await response.text();
    assert.match(html, /Console origin test app/, "the page names the requesting app");
    assert.match(html, /name="consent_challenge" value="cc_/, "the form carries the challenge it can approve");
    assert.doesNotMatch(html, /localhost:3000/);
  });
});

test("with CONSOLE_PUBLIC_URL set, /oauth/authorize redirects to that console", async () => {
  await withConsoleOrigin({ CONSOLE_PUBLIC_URL: "http://127.0.0.1:41234" }, async (authorize) => {
    const response = await fetch(authorize, { redirect: "manual" });

    assert.equal(response.status, 302);
    const location = new URL(response.headers.get("location") ?? "");
    assert.equal(location.origin, "http://127.0.0.1:41234");
    assert.equal(location.pathname, "/consent");
    assert.match(location.searchParams.get("challenge") ?? "", /^cc_/);
  });
});
