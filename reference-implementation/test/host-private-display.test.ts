// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Who asks the desktop app for a private display, and what counts as a yes.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { asksForPrivateDisplay, hostHasPrivateDisplay, privateDisplayMissing } from "../runtime/host-private-display.ts";

/** A desktop app that gives this answer; `null` never answers. */
async function app(t: TestContext, answer: { body: string; status?: number } | null) {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url} ${request.headers.authorization}`);
    if (request.url !== "/browser-surface/capabilities") {
      response.writeHead(404).end();
    } else if (answer) {
      response.writeHead(answer.status ?? 200, { "content-type": "application/json" }).end(answer.body);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { asked, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const yes = { body: JSON.stringify({ private_display: true, protocol_version: 1 }) };

test("only a background sync on Linux asks for a private display", () => {
  assert.equal(asksForPrivateDisplay("background", "linux"), true);
  assert.equal(asksForPrivateDisplay("interactive", "linux"), false, "a sync the person starts, or a sign-in");
  assert.equal(asksForPrivateDisplay("background", "darwin"), false);
  assert.equal(asksForPrivateDisplay("background", "win32"), false);
});

test("the app is asked with its token, and only its clear yes counts", async (t) => {
  const { asked, endpoint } = await app(t, yes);
  assert.equal(await hostHasPrivateDisplay({ endpoint, token: "secret" }), true);
  assert.deepEqual(asked, ["GET /browser-surface/capabilities Bearer secret"]);
  for (const answer of [
    { body: "{}", status: 404 },
    { ...yes, status: 401 },
    { body: "null" },
    { body: "not json" },
    { body: JSON.stringify({ private_display: false, protocol_version: 1 }) },
    { body: JSON.stringify({ private_display: "true", protocol_version: 1 }) },
    { body: JSON.stringify({ private_display: true, protocol_version: 2 }) },
  ]) {
    const other = await app(t, answer);
    assert.equal(await hostHasPrivateDisplay({ endpoint: other.endpoint, token: "secret" }), false, JSON.stringify(answer));
  }
  const silent = await app(t, null);
  assert.equal(await hostHasPrivateDisplay({ endpoint: silent.endpoint, timeoutMs: 50, token: "secret" }), false);
});

test("a display is missing only on Linux under a desktop app that has none", async (t) => {
  const env = (endpoint: string) => ({
    PDPP_BROWSER_SURFACE_HOST_ENDPOINT: endpoint,
    PDPP_BROWSER_SURFACE_HOST_TOKEN: "secret",
    PDPP_BROWSER_SURFACE_MODE: "host",
  });
  const old = await app(t, { body: "{}", status: 404 });
  const able = await app(t, yes);
  assert.equal(await privateDisplayMissing(env(old.endpoint), "linux"), true);
  assert.equal(await privateDisplayMissing(env(able.endpoint), "linux"), false);
  assert.equal(await privateDisplayMissing({}, "linux"), false, "the Docker server");
  assert.equal(await privateDisplayMissing({ ...env(old.endpoint), PDPP_BROWSER_HEADLESS: "1" }, "linux"), false, "no window at all");
  old.asked.length = 0;
  assert.equal(await privateDisplayMissing(env(old.endpoint), "darwin"), false);
  assert.deepEqual(old.asked, []);
});
