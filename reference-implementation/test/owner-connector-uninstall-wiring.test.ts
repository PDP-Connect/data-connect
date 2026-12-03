// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A server started the production way (no injected install service) must
 * build its install service with the uninstall hooks. Without them every
 * uninstall answers "Connector uninstall is unavailable." before it looks at
 * the connector, which is what a standalone server did on every row the
 * Settings page offered Uninstall for.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

async function fetchJson(url: string, init: RequestInit = {}): Promise<{ body: unknown; status: number }> {
  const response = await fetch(url, init);
  const text = await response.text();
  return { body: text ? JSON.parse(text) : null, status: response.status };
}

async function ownerHeaders(asUrl: string): Promise<Record<string, string>> {
  const login = await fetch(`${asUrl}/owner/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "test-password" }) });
  const session = login.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_session="))?.split(";")[0];
  assert.ok(session);
  const page = await fetch(`${asUrl}/owner/login`, { headers: { Cookie: session } });
  const csrf = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
  assert.ok(csrf);
  return { Cookie: `${session}; ${csrf}`, "x-pdpp-csrf": csrf.slice("pdpp_owner_csrf=".length), "Content-Type": "application/json" };
}

test("a server started without an injected install service can reach uninstall", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-uninstall-wiring-"));
  const previous = process.env.PDPP_DATA_DIR;
  process.env.PDPP_DATA_DIR = dataDir;
  try {
    const server = await startServer({
      asPort: 0,
      autoEnrollEligibleSchedules: false,
      dbPath: ":memory:",
      ownerAuthPassword: "test-password",
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      rsPort: 0,
    });
    try {
      const headers = await ownerHeaders(`http://localhost:${server.asPort}`);
      const response = await fetchJson(`http://localhost:${server.rsPort}/v1/owner/connector-install/uninstall`, {
        body: JSON.stringify({ connector_key: "gmail" }),
        headers,
        method: "POST",
      });
      const text = JSON.stringify(response.body);
      assert.doesNotMatch(text, /Connector uninstall is unavailable/, `uninstall never reached the connector: ${text}`);
      // Nothing is installed in this data directory, so the hooked service gets
      // as far as looking the connector up.
      assert.match(text, /not installed/i, text);
    } finally {
      await closeTestServer(server);
    }
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_DATA_DIR;
    } else {
      process.env.PDPP_DATA_DIR = previous;
    }
    rmSync(dataDir, { force: true, recursive: true });
  }
});
