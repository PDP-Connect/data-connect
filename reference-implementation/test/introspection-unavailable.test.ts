// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A valid access is not called invalid while the server cannot look it up. It opens nothing meanwhile, and works again after. */

import assert from "node:assert/strict";
import test from "node:test";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

async function post(url: string, fields: Record<string, string>): Promise<Record<string, unknown>> {
  const reply = await fetch(url, { body: new URLSearchParams(fields).toString(), headers: FORM, method: "POST" });
  assert.equal(reply.status, 200, url);
  return (await reply.json().catch(() => ({}))) as Record<string, unknown>;
}

async function issueOwnerToken(asUrl: string): Promise<string> {
  const device = await post(`${asUrl}/oauth/device_authorization`, { client_id: "pdpp_cli" });
  await post(`${asUrl}/device/approve`, { user_code: String(device.user_code) });
  const { access_token } = await post(`${asUrl}/oauth/token`, {
    client_id: "pdpp_cli", device_code: String(device.device_code), grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  return String(access_token);
}

test("a failed token lookup answers 503 with Retry-After, opens nothing, and leaves the access as it was", async () => {
  let fetchImpl: typeof fetch = fetch;
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    introspectionFetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => fetchImpl(input, init),
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
  });
  try {
    const token = await issueOwnerToken(`http://localhost:${server.asPort}`);
    const read = (bearer: string) =>
      fetch(`http://localhost:${server.rsPort}/v1/streams`, { headers: { Authorization: `Bearer ${bearer}` } });
    const assertUnavailable = async (bearer: string) => {
      const reply = await read(bearer);
      assert.equal(reply.status, 503);
      assert.equal(reply.headers.get("Retry-After"), "5");
      assert.equal(reply.headers.get("WWW-Authenticate"), null, "the app is not asked to connect again");
      const body = (await reply.json()) as { data?: unknown; error: { code: string } };
      assert.equal(body.error.code, "temporarily_unavailable");
      assert.equal(body.data, undefined);
    };
    assert.equal((await read(token)).status, 200);

    getDb().exec("ALTER TABLE tokens RENAME TO tokens_away");
    try {
      await assertUnavailable(token);
      await assertUnavailable("no-such-token");
    } finally {
      getDb().exec("ALTER TABLE tokens_away RENAME TO tokens");
    }
    assert.equal((await read(token)).status, 200, "the same access works again");

    fetchImpl = () => Promise.reject(new TypeError("fetch failed"));
    await assertUnavailable(token);
    fetchImpl = fetch;

    const refused = await read("no-such-token");
    assert.equal(refused.status, 401, "an unknown token is still refused as one");
    assert.match(refused.headers.get("WWW-Authenticate") ?? "", /invalid_token/u);
  } finally {
    await closeTestServer(server);
  }
});
