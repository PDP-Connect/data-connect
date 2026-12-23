// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

// A power cut right after the reply must not undo what the reply confirmed (Core, Lifecycle durability).
test("a changing request on the sign-in side is on the disk before its reply", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "durable-reply-"));
  const server = await startServer({ asPort: 0, rsPort: 0, dbPath: join(dir, "server.db"), quiet: true });
  t.after(async () => {
    await closeTestServer(server);
    await rm(dir, { recursive: true, force: true });
  });
  const probe = await open(join(dir, "server.db"), "r");
  const fileHandle = Object.getPrototypeOf(probe) as { datasync: () => Promise<void> };
  await probe.close();
  const flush = t.mock.method(fileHandle, "datasync");
  const url = (path: string) => `http://127.0.0.1:${server.asPort}${path}`;
  const register = () =>
    fetch(url("/oauth/register"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Durable app", redirect_uris: ["https://app.example/callback"] }),
    });

  await (await fetch(url("/.well-known/oauth-authorization-server"))).arrayBuffer();
  await (await fetch(url("/introspect"), { method: "POST", body: new URLSearchParams({ token: "unknown" }) })).arrayBuffer();
  assert.equal(flush.mock.callCount(), 0, "reading waits for no flush");

  const registered = await register();
  await registered.arrayBuffer();
  assert.equal(flush.mock.callCount(), 1);

  flush.mock.mockImplementation(async () => {
    throw new Error("the disk is gone");
  });
  const refused = await register();
  assert.ok(refused.status >= 500, `a change that could not be saved was confirmed with ${refused.status}`);
});
