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

async function listWithFailingLookups(
  lookupFor: (clientId: string) => Promise<Awaited<ReturnType<typeof getRegisteredClient>>>,
  deadlineMs?: number
): Promise<{ approvals: Awaited<ReturnType<typeof listPendingApprovals>>; warnings: string[]; ms: number }> {
  await seedPreRegisteredClients([
    { client_id: "named_client", metadata: { client_name: "Acme Notes", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" } },
    { client_id: "broken_client", metadata: { client_name: "Broken", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" } },
  ]);
  await initiateOwnerDeviceAuthorization("named_client", { expiresIn: 300, interval: 1 });
  await initiateOwnerDeviceAuthorization("broken_client", { expiresIn: 300, interval: 1 });
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(" "));
  };
  const started = Date.now();
  try {
    const approvals = await listPendingApprovals(lookupFor, deadlineMs);
    return { approvals, ms: Date.now() - started, warnings };
  } finally {
    console.warn = warn;
  }
}

function assertOnlyTheBrokenOneIsNameless({ approvals, warnings }: Awaited<ReturnType<typeof listWithFailingLookups>>): void {
  const byClient = new Map(approvals.map((approval) => [approval.client_id, approval]));
  assert.equal(approvals.length, 2);
  assert.equal(byClient.get("named_client")?.client?.display_name, "Acme Notes");
  assert.equal(byClient.get("broken_client")?.client, null);
  assert.equal(warnings.length, 1, "one warning for the one unreadable app");
  assert.ok(!/broken_client|Broken|store unavailable|Acme/.test(warnings[0] ?? ""), "the warning carries no client or error data");
}

test("one client whose identity lookup fails is listed nameless; other approvals still list", async () => {
  initDb(":memory:");
  try {
    assertOnlyTheBrokenOneIsNameless(
      await listWithFailingLookups(async (clientId) => {
        if (clientId === "broken_client") {
          throw new Error("store unavailable: broken_client");
        }
        return getRegisteredClient(clientId);
      })
    );
  } finally {
    closeDb();
  }
});

test("one client whose identity lookup never answers is listed nameless after the deadline", async () => {
  initDb(":memory:");
  try {
    const result = await listWithFailingLookups(
      (clientId) => (clientId === "broken_client" ? new Promise<never>(() => undefined) : getRegisteredClient(clientId)),
      20
    );
    assertOnlyTheBrokenOneIsNameless(result);
    assert.ok(result.ms < 1000, `the list answered after the short deadline, not after the lookup (${String(result.ms)} ms)`);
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
