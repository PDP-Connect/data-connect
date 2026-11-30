// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The approvals queue says who is asking: the name the app gave, the domain
 * DataConnect verified (only when it did), the host the app sends the owner
 * back to, and when the app registered. It never carries the redirect path,
 * query, or any device credential.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import {
  getRegisteredClient,
  initiateOwnerDeviceAuthorization,
  registerDynamicClient,
  seedPreRegisteredClients,
} from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { listPendingApprovals, projectRefApprovalClient } from "../server/ref-control.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(process.env.PDPP_TEST_POSTGRES_URL);
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const REDIRECT = "https://app.acme.example/oauth/callback?code=SECRET-CODE&state=SECRET-STATE";

async function assertQueueSaysWhoIsAsking(): Promise<void> {
  await seedPreRegisteredClients([
    {
      client_id: "named_client",
      metadata: {
        client_name: "Acme Notes",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      },
    },
  ]);
  const nameless = await registerDynamicClient({
    redirect_uris: ["http://localhost:3000/cb"],
    token_endpoint_auth_method: "none",
  });
  const named = await initiateOwnerDeviceAuthorization("named_client", { expiresIn: 300, interval: 1 });
  const unnamed = await initiateOwnerDeviceAuthorization(String(nameless.client_id), { expiresIn: 300, interval: 1 });

  const approvals = await listPendingApprovals();
  const byClient = new Map(approvals.map((approval) => [approval.client_id, approval]));

  const namedItem = byClient.get("named_client");
  assert.equal(namedItem?.client?.display_name, "Acme Notes");
  assert.equal(namedItem?.client?.return_host, "app.acme.example");
  assert.equal(namedItem?.client?.verified_domain, null, "a registered name is not a verified domain");
  assert.match(String(namedItem?.client?.registered_at), /^\d{4}-\d\d-\d\dT/);

  const unnamedItem = byClient.get(String(nameless.client_id));
  assert.equal(unnamedItem?.client?.display_name, null, "no name given means no name, not the client id");
  assert.equal(unnamedItem?.client?.return_host, "localhost");

  const wire = JSON.stringify(approvals);
  for (const secret of ["/oauth/callback", "SECRET-CODE", "SECRET-STATE", named.device_code, named.user_code, unnamed.device_code, unnamed.user_code]) {
    assert.ok(!wire.includes(String(secret)), `approvals list must not carry ${String(secret).slice(0, 12)}`);
  }
}

test("approvals list carries who is asking, without redirect path or device codes (SQLite)", async () => {
  initDb(":memory:");
  try {
    await assertQueueSaysWhoIsAsking();
  } finally {
    closeDb();
  }
});

test(
  "approvals list carries who is asking, without redirect path or device codes (PostgreSQL)",
  { skip: POSTGRES_SKIP },
  async () => {
    assert.ok(TEST_POSTGRES_URL);
    const databaseName = `pdpp_test_approval_identity_${randomBytes(4).toString("hex")}_1`;
    await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
      initDb(":memory:");
      try {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await assertQueueSaysWhoIsAsking();
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    });
  }
);

test("one client whose identity lookup fails is listed nameless; other approvals still list", async () => {
  initDb(":memory:");
  try {
    await seedPreRegisteredClients([
      { client_id: "named_client", metadata: { client_name: "Acme Notes", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" } },
      { client_id: "broken_client", metadata: { client_name: "Broken", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" } },
    ]);
    await initiateOwnerDeviceAuthorization("named_client", { expiresIn: 300, interval: 1 });
    await initiateOwnerDeviceAuthorization("broken_client", { expiresIn: 300, interval: 1 });
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const approvals = await listPendingApprovals(async (clientId) => {
        if (clientId === "broken_client") {
          throw new Error("store unavailable");
        }
        return getRegisteredClient(clientId);
      });
      const byClient = new Map(approvals.map((approval) => [approval.client_id, approval]));
      assert.equal(approvals.length, 2);
      assert.equal(byClient.get("named_client")?.client?.display_name, "Acme Notes");
      assert.equal(byClient.get("broken_client")?.client, null);
    } finally {
      console.warn = warn;
    }
  } finally {
    closeDb();
  }
});

test("only a client that proved its domain gets a verified domain", () => {
  const base = { created_at: "2026-11-29T10:00:00.000Z", metadata: { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] } };
  assert.equal(
    projectRefApprovalClient({ ...base, client_id: "https://www.claude.ai/oauth/client.json", registration_mode: "client_id_metadata_document" })
      .verified_domain,
    "claude.ai"
  );
  assert.equal(projectRefApprovalClient({ ...base, client_id: "cli_abc", registration_mode: "dynamic" }).verified_domain, null);
  assert.equal(
    projectRefApprovalClient({ ...base, client_id: "https://claude.ai/x", registration_mode: "pre_registered_public" }).verified_domain,
    null
  );
});
