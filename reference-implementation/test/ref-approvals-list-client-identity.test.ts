// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The approvals queue says who is asking: the name the app gave, the domain
 * DataConnect verified (only when it did), the host the app sends the owner
 * back to, and when the app registered. It never carries the redirect path,
 * query, or any device credential.
 */

import { scopeFor } from "./helpers/scope-for.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import {
  approveGrant,
  buildPendingConsentRequestUri,
  canReadPendingConsent,
  denyGrant,
  getPersonalPendingConsent,
  getRegisteredClient,
  initiateOwnerDeviceAuthorization,
  registerDynamicClient,
  seedPreRegisteredClients,
  stageOAuthAuthorizationCodeRequest,
} from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  isPostgresStorageBackend,
  postgresQuery,
} from "../server/postgres-storage.ts";
import { mountAsConsent } from "../server/routes/as-consent.ts";
import { createConsentStore } from "../server/stores/consent-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { listPendingApprovals, projectRefApprovalClient, requestBoundClientFacts } from "../server/ref-control.ts";
import { resolveClientTrust } from "../server/client-trust-registry.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

// The consent routes act for the signed-in person, so every request carries one.
const SIGNED_IN = await mintReadAuthority("person_session", "owner_local");

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const REDIRECT = "https://app.acme.example/oauth/callback?code=SECRET-CODE&state=SECRET-STATE";
const UNUSED_REDIRECT = "https://unused.acme.example/oauth/callback";

async function assertQueueSaysWhoIsAsking(): Promise<void> {
  await seedPreRegisteredClients([
    {
      client_id: "named_client",
      metadata: {
        client_name: "Acme Notes",
        redirect_uris: [UNUSED_REDIRECT, REDIRECT],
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

  const consentCode = await insertPendingConsent("selected", GOOD_PAYLOAD, new Date().toISOString());
  await sql("UPDATE pending_consents SET subject_id = ? WHERE device_code = ? RETURNING device_code", ["owner_local", consentCode]);
  await stageOAuthAuthorizationCodeRequest({
    clientId: "named_client", deviceCode: consentCode, redirectUri: REDIRECT,
    codeChallenge: "A".repeat(43), codeChallengeMethod: "S256",
  });
  const approvals = await listPendingApprovals(scopeFor("owner_local"), true);
  const byClient = new Map(approvals.filter((approval) => approval.kind === "owner_device").map((approval) => [approval.client_id, approval]));
  assert.equal(approvals.find((approval) => approval.approval_id === "appr_selected")?.client?.return_host, "app.acme.example");
  const otherPerson = await listPendingApprovals(scopeFor("another_person"), true);
  assert.ok(otherPerson.every((approval) => approval.approval_id !== "appr_selected"));
  assert.doesNotMatch(JSON.stringify(otherPerson), /app\.acme\.example/);

  const namedItem = byClient.get("named_client");
  assert.equal(namedItem?.client?.display_name, "Acme Notes");
  assert.equal(namedItem?.client?.return_host, null, "device authorization has no callback");
  assert.equal(namedItem?.client?.verified_domain, null, "a registered name is not a verified domain");
  assert.match(String(namedItem?.client?.registered_at), /^\d{4}-\d\d-\d\dT/);

  const unnamedItem = byClient.get(String(nameless.client_id));
  assert.equal(unnamedItem?.client?.display_name, null, "no name given means no name, not the client id");
  assert.equal(unnamedItem?.client?.return_host, null, "a registered loopback URI is not used by device authorization");

  const wire = JSON.stringify(approvals);
  for (const secret of ["/oauth/callback", "SECRET-CODE", "SECRET-STATE", named.device_code, named.user_code, unnamed.device_code, unnamed.user_code, consentCode]) {
    assert.ok(!wire.includes(String(secret)), `approvals list must not carry ${String(secret).slice(0, 12)}`);
  }
}

test("approvals list carries who is asking, without redirect path or device codes (SQLite)", async () => {
  initDb(":memory:");
  await createPeopleStore().adoptInstallOwner("owner_local");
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
        // The people list lives in the database the tests run against, so the install owner is adopted after the switch.
        await createPeopleStore().adoptInstallOwner("owner_local");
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
    const approvals = await listPendingApprovals(scopeFor("owner_local"), true, lookupFor, deadlineMs);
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
  await createPeopleStore().adoptInstallOwner("owner_local");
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
  await createPeopleStore().adoptInstallOwner("owner_local");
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

// The hosted review reads the client the server stored with the request. The queue says the same thing about the same
// request, with or without a registered-client row: a client the server resolved from its metadata document has none.
const FIELD_JOURNAL = "https://field-journal.example/client.json";
const pendingFrom = (client: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(GOOD_PAYLOAD), client });

test("the queue reads the client stored with the request: a metadata-document client is verified without a registered row", async () => {
  initDb(":memory:");
  await createPeopleStore().adoptInstallOwner("owner_local");
  try {
    const stored = { client_id: FIELD_JOURNAL, client_display: { name: "Field Journal" }, registration_mode: "client_id_metadata_document" };
    await insertPendingConsent("verified", pendingFrom(stored), "2026-11-29T10:00:03.000Z");
    await insertPendingConsent("dynamic", pendingFrom({ client_id: "cli_dynamic", client_display: { name: "Dynamic App" }, registration_mode: "dynamic" }), "2026-11-29T10:00:02.000Z");
    await insertPendingConsent("older", pendingFrom({ client_id: "cli_older" }), "2026-11-29T10:00:01.000Z");
    const byId = new Map((await listedApprovals()).map((approval) => [approval.approval_id, approval]));
    const verified = byId.get("appr_verified")?.client;
    assert.equal(verified?.verified_domain, "field-journal.example");
    assert.equal(verified?.display_name, "Field Journal");
    // The same answer the hosted review derives from the same stored client.
    assert.equal(verified?.verified_domain, resolveClientTrust({ client_id: stored.client_id, registration_mode: stored.registration_mode }).verifiedDomain);
    const dynamic = byId.get("appr_dynamic")?.client;
    assert.equal(dynamic?.display_name, "Dynamic App");
    assert.equal(dynamic?.verified_domain, null, "a name the app gave is not a verified domain");
    assert.equal(byId.get("appr_older")?.client, null, "a request that stored no registration mode and has no registered row is still unknown");
  } finally {
    closeDb();
  }
});

test("a registered row for another client never describes this request", () => {
  const registered = { client_id: "cli_other", created_at: "2026-11-01T00:00:00.000Z", metadata: { client_name: "Other" }, registration_mode: "dynamic" };
  const stored = { client_id: FIELD_JOURNAL, name: null, registration_mode: "client_id_metadata_document" };
  const facts = requestBoundClientFacts(stored, registered);
  assert.equal(facts?.metadata.client_name, null);
  assert.equal(facts?.created_at, null);
  assert.equal(requestBoundClientFacts(null, registered), registered, "a request with nothing stored falls back to the registered row");
});

// A pending request whose stored payload is damaged must not hide the other waiting requests, must
// be dismissable, and must never be approvable. PostgreSQL stores the payload as JSONB, so only
// well-formed JSON of the wrong shape can reach it there.
const KIND_AND_CLIENT = { client: { client_id: "named_client" }, request_version: "reference.v1" };
const WRONG_SHAPE_PAYLOADS = [
  "null",
  "[]",
  '"text"',
  "{}",
  '{"client":null}',
  // Right kind and client, but display and deny would reject them.
  JSON.stringify({ ...KIND_AND_CLIENT, request_kind: "pdpp_selection_request" }),
  JSON.stringify({ ...KIND_AND_CLIENT, request_kind: "pdpp_selection_request", selection: { streams: "oops" } }),
  JSON.stringify({ client: KIND_AND_CLIENT.client, request_kind: "pdpp_selection_request_batch", entries: [] }),
];
const UNPARSEABLE_PAYLOADS = ["{not json", ""];
const GOOD_PAYLOAD = JSON.stringify({
  client: { client_id: "named_client" },
  request_kind: "pdpp_selection_request",
  request_version: "reference.v1",
  selection: {
    access_mode: "single_use",
    streams: [{ name: "saved_tracks" }],
    type: "https://pdpp.dev/data-access",
  },
  source_binding: { id: "spotify", kind: "connector" },
  storage_binding: { connector_id: "spotify" },
});
const ROW_DATA = /not json|USER-|dev_|appr_|text/;
const QUESTION_MARK = /\?/g;

async function sql(statement: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  if (isPostgresStorageBackend()) {
    let position = 0;
    const numbered = statement.replace(QUESTION_MARK, () => {
      position += 1;
      return `$${String(position)}`;
    });
    return (await postgresQuery(numbered, values)).rows;
  }
  return getDb()
    .prepare(statement)
    .all(...values) as Record<string, unknown>[];
}

async function insertPendingConsent(id: string, paramsJson: string, createdAt: string): Promise<string> {
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const columns = "device_code, user_code, params_json, status, created_at, expires_at, approval_id";
  const payload = isPostgresStorageBackend() ? "?::jsonb" : "?";
  await sql(`INSERT INTO pending_consents(${columns}) VALUES(?, ?, ${payload}, 'pending', ?, ?, ?) RETURNING device_code`, [
    `dev_${id}`,
    `USER-${id}`,
    paramsJson,
    createdAt,
    expiresAt,
    `appr_${id}`,
  ]);
  return `dev_${id}`;
}

async function count(table: string): Promise<number> {
  return Number((await sql(`SELECT COUNT(*) AS n FROM ${table}`))[0]?.n);
}

async function listedApprovals(): Promise<Awaited<ReturnType<typeof listPendingApprovals>>> {
  return await listPendingApprovals(scopeFor("owner_local"), true, async () => null);
}

async function assertDamagedRowDoesNotHideTheQueue(damagedPayloads: string[]): Promise<void> {
  await insertPendingConsent("good", GOOD_PAYLOAD, "2026-11-29T10:00:00.000Z");
  await Promise.all(
    damagedPayloads.map((payload, index) => insertPendingConsent(`bad${String(index)}`, payload, "2026-11-29T09:00:00.000Z"))
  );
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(" "));
  };
  try {
    const approvals = await listedApprovals();
    assert.equal(approvals.length, damagedPayloads.length + 1, "every waiting request is listed");
    const byId = new Map(approvals.map((approval) => [approval.approval_id, approval]));
    assert.equal(byId.get("appr_good")?.client_id, "named_client");
    assert.equal((byId.get("appr_good") as { damaged?: boolean }).damaged, false);
    for (const index of damagedPayloads.keys()) {
      const damaged = byId.get(`appr_bad${String(index)}`) as
        | { client: unknown; client_id: string | null; damaged?: boolean }
        | undefined;
      assert.ok(damaged, `the damaged request ${String(index)} is still listed`);
      assert.equal(damaged.client_id, null);
      assert.equal(damaged.client, null);
      assert.equal(damaged.damaged, true);
    }
  } finally {
    console.warn = warn;
  }
  assert.ok(
    warnings.every((warning) => !ROW_DATA.test(warning)),
    "a warning carries no row data"
  );
}

async function assertDamagedRowCanBeDeniedNotApproved(damagedPayloads: string[]): Promise<void> {
  const deviceCodes = await Promise.all(
    damagedPayloads.map((payload, index) => insertPendingConsent(`bad${String(index)}`, payload, "2026-11-29T09:00:00.000Z"))
  );
  const issuedBefore = { grants: await count("grants"), tokens: await count("tokens") };
  for (const [index, deviceCode] of deviceCodes.entries()) {
    const shape = JSON.stringify(damagedPayloads[index]);
    await assert.rejects(approveGrant(deviceCode), { code: "invalid_request" }, `approve is refused for ${shape}`);
    const [row] = await sql("SELECT status, approved_at FROM pending_consents WHERE device_code = ?", [deviceCode]);
    assert.equal(row?.status, "pending", `approve left ${shape} pending`);
    assert.equal(row?.approved_at ?? null, null);
  }
  assert.deepEqual({ grants: await count("grants"), tokens: await count("tokens") }, issuedBefore, "approve issued nothing");
  assert.equal((await listedApprovals()).length, deviceCodes.length, "refused approvals leave the requests listed");

  for (const [index, deviceCode] of deviceCodes.entries()) {
    assert.equal(await denyGrant(deviceCode, { scope: scopeFor("owner_local") }), true, `deny succeeds for ${JSON.stringify(damagedPayloads[index])}`);
  }
  assert.deepEqual(await listedApprovals(), [], "denied damaged requests leave the pending list");
  assert.deepEqual({ grants: await count("grants"), tokens: await count("tokens") }, issuedBefore, "deny issued nothing");
  const denied = await sql("SELECT client_id, status FROM spine_events WHERE event_type = 'consent.denied'");
  assert.equal(denied.length, deviceCodes.length, "each denial is recorded");
  assert.ok(
    denied.every((event) => event.client_id === "unknown" && event.status === "denied"),
    "the record says the client is unknown"
  );
  const recorded = await sql("SELECT data_json FROM spine_events WHERE event_type = 'consent.denied'");
  assert.ok(!JSON.stringify(recorded).includes("USER-"), "the record carries no user code");
}

function inSqliteAndPostgres(
  name: string,
  damagedOnSqlite: string[],
  damagedOnPostgres: string[],
  run: (payloads: string[]) => Promise<void>
): void {
  test(`${name} (SQLite)`, async () => {
    initDb(":memory:");
    await createPeopleStore().adoptInstallOwner("owner_local");
    try {
      await run(damagedOnSqlite);
    } finally {
      closeDb();
    }
  });
  test(`${name} (PostgreSQL)`, { skip: POSTGRES_SKIP }, async () => {
    assert.ok(TEST_POSTGRES_URL);
    const databaseName = `pdpp_test_approval_damaged_${randomBytes(4).toString("hex")}_1`;
    await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
      initDb(":memory:");
      try {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        // The people list lives in the database the tests run against, so the install owner is adopted after the switch.
        await createPeopleStore().adoptInstallOwner("owner_local");
        await run(damagedOnPostgres);
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    });
  });
}

inSqliteAndPostgres(
  "a damaged pending request is listed as damaged; the other requests still list",
  [...UNPARSEABLE_PAYLOADS, ...WRONG_SHAPE_PAYLOADS],
  WRONG_SHAPE_PAYLOADS,
  assertDamagedRowDoesNotHideTheQueue
);

inSqliteAndPostgres(
  "a damaged pending request can be denied and can never be approved",
  [...UNPARSEABLE_PAYLOADS, ...WRONG_SHAPE_PAYLOADS],
  WRONG_SHAPE_PAYLOADS,
  assertDamagedRowCanBeDeniedNotApproved
);

// The owner's console reaches a damaged request through the consent routes, not the store.
async function assertConsentRoutesDenyButNeverApprove(damagedPayloads: string[]): Promise<void> {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get: () => app,
    post: (path: string, ...chain: Array<(req: unknown, res: unknown) => Promise<void>>) => {
      handlers.set(path, chain.at(-1) as (req: unknown, res: unknown) => Promise<void>);
      return app;
    },
  };
  const noop = () => "";
  const ctx = {
    agentConnectAttemptStore: { complete: async () => undefined, fail: async () => undefined },
    buildPendingConsentRequestUri,
    canReadPendingConsent,
    consentStore: createConsentStore(),
    consentUi: { renderHostedDocument: noop, renderPageIntro: noop, renderResultState: noop, renderSurface: noop },
    handleError: (_res: unknown, err: unknown) => {
      throw err;
    },
    getPersonalPendingConsent,
    ownerAuth: {
      enabled: false,
      requireCsrf: (_req: unknown, _res: unknown, next: () => void) => next(),
      requireOwnerSession: (_req: unknown, _res: unknown, next: () => void) => next(),
      subjectId: "owner_local",
    },
    pdppError: (res: { sent?: unknown }, status: number, code: string) => {
      res.sent = { code, status };
    },
    providerName: "PDPP",
    requireReadAuthority: (_req: unknown, _res: unknown, next: () => void) => next(),
    resolveBaseUrl: () => "https://pdpp.test",
    setReferenceTraceId: () => undefined,
  };
  mountAsConsent(app as never, ctx as never);
  const routeHandler = (path: string) => {
    const handler = handlers.get(path);
    assert.ok(handler, `${path} is mounted`);
    return handler;
  };
  const respond = () => {
    const res: { sent?: unknown; send: (body: unknown) => void; setHeader: () => void } = {
      send(body) {
        res.sent = { body };
      },
      setHeader: () => undefined,
    };
    return res;
  };

  await Promise.all(
    damagedPayloads.map((payload, index) => insertPendingConsent(`bad${String(index)}`, payload, "2026-11-29T09:00:00.000Z"))
  );
  const issuedBefore = { grants: await count("grants"), tokens: await count("tokens") };
  for (const index of damagedPayloads.keys()) {
    const approvalId = `appr_bad${String(index)}`;
    const requestUri = buildPendingConsentRequestUri(`dev_bad${String(index)}`);
    const refused = respond();
    await assert.rejects(
      routeHandler("/consent/approve")({ body: { confirm_reviewed_decision: "1", approval_id: approvalId, approval_review_revision: "r1", request_uri: requestUri }, query: {}, readAuthority: SIGNED_IN }, refused),
      { code: "invalid_request" }
    );
    const denied = respond();
    await routeHandler("/consent/deny")({ body: { approval_id: approvalId }, query: {}, readAuthority: SIGNED_IN }, denied);
    assert.ok(denied.sent && "body" in (denied.sent as object), `deny answers with the page for ${JSON.stringify(damagedPayloads[index])}`);
  }
  assert.deepEqual(await listedApprovals(), [], "every damaged request was dismissed");
  assert.deepEqual({ grants: await count("grants"), tokens: await count("tokens") }, issuedBefore, "nothing was issued");
}

inSqliteAndPostgres(
  "the consent routes deny a damaged request and refuse to approve it",
  [...UNPARSEABLE_PAYLOADS, ...WRONG_SHAPE_PAYLOADS],
  WRONG_SHAPE_PAYLOADS,
  assertConsentRoutesDenyButNeverApprove
);
