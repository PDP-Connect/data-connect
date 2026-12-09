// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The app no longer shows the sign-in secret it made for itself. People choose
 * a password when they need one (ONE PASSWORD). This pins that the old
 * `GET /v1/owner/credential/reveal` route is gone from the real server: it
 * answers as an unknown route whether or not the caller is signed in, and no
 * page or JSON body the server hands out links to it.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { startServer } from "../server/index.ts";

interface CloseableServer {
  close: (callback?: (err?: Error) => void) => unknown;
  closeAllConnections: () => void;
}

type StartedServer = Awaited<ReturnType<typeof startServer>> & {
  asServer: CloseableServer;
  rsServer: CloseableServer;
  schedulerManager?: { stop?: () => void };
};

const PASSWORD = "correct-horse-battery-staple";

test("the reveal route answers as removed on the real server, signed in or not", async () => {
  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: PASSWORD,
    quiet: true,
    rsPort: 0,
  })) as StartedServer;
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const anonymous = await fetch(`${rsUrl}/v1/owner/credential/reveal`);
    assert.equal(anonymous.status, 404);
    const login = await fetch(`${asUrl}/owner/login`, {
      body: JSON.stringify({ password: PASSWORD, return_to: "/" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      redirect: "manual",
    });
    const cookie = (login.headers.getSetCookie?.() ?? [])
      .find((value) => value.startsWith("pdpp_owner_session="))
      ?.split(";")[0];
    assert.ok(cookie, "owner login should issue a session cookie");
    const signedIn = await fetch(`${rsUrl}/v1/owner/credential/reveal`, { headers: { Cookie: cookie as string } });
    assert.equal(signedIn.status, 404);
    for (const path of ["/owner/password", "/owner/login"]) {
      const body = await (
        await fetch(`${asUrl}${path}`, { headers: { Accept: "application/json, text/html", Cookie: cookie as string } })
      ).text();
      assert.doesNotMatch(body, /credential\/reveal/, `${path} does not point at the removed route`);
    }
  } finally {
    server.schedulerManager?.stop?.();
    server.asServer.closeAllConnections();
    server.rsServer.closeAllConnections();
    await Promise.allSettled([
      new Promise((resolve) => server.asServer.close(resolve)),
      new Promise((resolve) => server.rsServer.close(resolve)),
    ]);
  }
});
