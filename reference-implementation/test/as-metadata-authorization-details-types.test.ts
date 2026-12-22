// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The authorization-server metadata names the authorization detail types the server accepts.
 *
 * Core, "Authentication": "An AS MUST advertise `https://pdpp.dev/data-access` in `authorization_details_types_supported`
 * in its OAuth authorization-server metadata ... Unknown detail types MUST be rejected." RFC 9396 Section 10 names the
 * member. The earlier first-party name `pdpp_authorization_details_types_supported` stays for the CLI that reads it.
 *
 * The document is read over real HTTP from a default server and from one configured with a public issuer, the way a
 * hosted deployment is. Both come from the same builder.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closeTestServer, type TestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

const DATA_ACCESS = "https://pdpp.dev/data-access";
const GRANT_LIFECYCLE = "https://pdpp.dev/grant-lifecycle";

function start(extra: Record<string, unknown> = {}): Promise<TestServer> {
  return startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    ...extra,
  }) as Promise<TestServer>;
}

async function metadata(asUrl: string): Promise<Record<string, unknown>> {
  const resp = await fetch(`${asUrl}/.well-known/oauth-authorization-server`);
  assert.equal(resp.status, 200);
  return (await resp.json()) as Record<string, unknown>;
}

for (const [label, extra] of [
  ["a default server", {}],
  ["a server with a public issuer (hosted)", { asIssuer: "https://as.example.test", asPublicUrl: "https://as.example.test" }],
] as const) {
  test(`${label} advertises the standard detail-types member and keeps the earlier name`, async () => {
    const server = await start(extra);
    try {
      const doc = await metadata(`http://localhost:${server.asPort}`);
      assert.deepEqual(doc.authorization_details_types_supported, [DATA_ACCESS, GRANT_LIFECYCLE]);
      assert.deepEqual(doc.ui_locales_supported, ["en"]);
      assert.deepEqual(doc.pdpp_authorization_details_types_supported, [DATA_ACCESS, GRANT_LIFECYCLE]);
    } finally {
      await closeTestServer(server);
    }
  });
}

test("every advertised type is one the pushed-request route accepts, and an unadvertised type is refused", async () => {
  const server = await start();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const advertised = (await metadata(asUrl)).authorization_details_types_supported as string[];
    const clientResp = await fetch(`${asUrl}/oauth/register`, {
      body: JSON.stringify({
        application_type: "web",
        client_name: "Types client",
        grant_types: ["authorization_code"],
        redirect_uris: ["https://client.example/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const clientId = ((await clientResp.json()) as { client_id: string }).client_id;
    const attempt = async (type: string): Promise<{ message: string; status: number }> => {
      const resp = await fetch(`${asUrl}/oauth/par`, {
        body: JSON.stringify({ authorization_details: [{ type }], client_id: clientId }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body = (await resp.json()) as { error?: { message?: string } };
      return { message: body.error?.message ?? "", status: resp.status };
    };
    for (const type of advertised) {
      // The probe carries no selection, so it is refused for that; it must not be refused for its type.
      const { message } = await attempt(type);
      assert.doesNotMatch(message, /\/type must be equal to constant/, `${type} is advertised and must not be refused as a type`);
    }
    const unknown = await attempt("https://pdpp.dev/not-a-real-type");
    assert.equal(unknown.status, 400);
    assert.match(unknown.message, /\/type must be equal to constant/);
  } finally {
    await closeTestServer(server);
  }
});
