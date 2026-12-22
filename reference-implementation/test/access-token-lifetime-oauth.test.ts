// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

// Keep this in its own Node test file: auth.ts reads the setting on import.
test("a 30-second access-token setting bounds OAuth code and refresh replies", async () => {
  const previous = process.env.PDPP_ACCESS_TOKEN_LIFETIME_SECONDS;
  process.env.PDPP_ACCESS_TOKEN_LIFETIME_SECONDS = "30";
  try {
    const { closeServer, completeOauthCodeFlow, fetchJson, registerAuthCodeClient, registerAuthorizedSpotify, startOpenTestServer } =
      await import("./hosted-mcp-oauth.fixture.ts");
    const server = await startOpenTestServer();
    try {
      const asUrl = `http://localhost:${server.asPort}`;
      const manifest = await registerAuthorizedSpotify(asUrl);
      const client = await registerAuthCodeClient(asUrl);
      const issued = await completeOauthCodeFlow({ asUrl, client, manifest });
      assert.ok(issued.expiresIn !== null && issued.expiresIn > 0 && issued.expiresIn <= 30);
      assert.ok(issued.refreshToken);
      const refreshed = await fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: client.client_id,
          grant_type: "refresh_token",
          refresh_token: issued.refreshToken,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(refreshed.status, 200);
      assert.ok(typeof refreshed.body.expires_in === "number" && refreshed.body.expires_in > 0 && refreshed.body.expires_in <= 30);
    } finally {
      await closeServer(server);
    }
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_ACCESS_TOKEN_LIFETIME_SECONDS;
    } else {
      process.env.PDPP_ACCESS_TOKEN_LIFETIME_SECONDS = previous;
    }
  }
});
