// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The names of DataConnect's own pages and connector runtime are reserved.
 * A program that signs in or asks for a grant under one of them is refused,
 * and what is not the server's own under such a name ends when the server
 * starts. The server's log says what ended.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pino from "pino";
import {
  approveOwnerDeviceAuthorization,
  initiateOwnerDeviceAuthorization,
  introspect,
  issueFirstPartyOwnerBearer,
  issueOwnerToken,
  issueToken,
  resolveOAuthClient,
} from "../server/auth.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const TEST_PASSWORD = "placeholder-test-password";
const SUBJECT = "owner_local";
const CONSOLE = "dataconnect-console";
const RUNTIME = "dataconnect-connector-runtime";
const RESERVED = [CONSOLE, RUNTIME] as const;
const GRANT_ID = "grant_reserved_name";

interface CloseableServer {
  close: (callback?: (err?: Error) => void) => unknown;
  closeAllConnections: () => void;
}

type StartedServer = Awaited<ReturnType<typeof startServer>> & {
  abortStartupBackfill?: (reason: string) => void;
  asServer: CloseableServer;
  rsServer: CloseableServer;
  schedulerManager?: { stop?: () => void };
};

interface Backend {
  readonly databaseUrl?: string;
  readonly dbPath: string;
}

/** Runs `use` against a started server, and stops it whatever happens. */
async function withServer<T>(
  backend: Backend,
  use: (server: StartedServer, asUrl: string, log: readonly Record<string, unknown>[]) => Promise<T>
): Promise<T> {
  const log: Record<string, unknown>[] = [];
  const server = (await startServer({
    asPort: 0,
    dbPath: backend.dbPath,
    logger: pino({ level: "info" }, { write: (line: string) => void log.push(JSON.parse(line)) }),
    ownerAuthPassword: TEST_PASSWORD,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" } : {}),
  })) as StartedServer;
  try {
    return await use(server, `http://localhost:${server.asPort}`, log);
  } finally {
    server.schedulerManager?.stop?.();
    server.abortStartupBackfill?.("test shutdown");
    for (const each of [server.asServer, server.rsServer]) each.closeAllConnections();
    await Promise.all(
      [server.asServer, server.rsServer].map((each) => new Promise<void>((resolve) => each.close(() => resolve())))
    );
    closeDb();
    if (backend.databaseUrl) await closePostgresStorage();
  }
}

/** One statement on either database. Write `?` for each value. */
async function rows<Row extends Record<string, unknown>>(
  { databaseUrl }: Backend,
  sql: string,
  values: readonly string[] = []
): Promise<Row[]> {
  if (databaseUrl) {
    const numbered = values.reduce((text, _, index) => text.replace("?", () => `$${index + 1}`), sql);
    return (await postgresQuery<Row>(numbered, [...values])).rows;
  }
  const statement = getDb().prepare(sql);
  if (sql.startsWith("SELECT")) return statement.all(...values) as Row[];
  statement.run(...values);
  return [];
}

const isActive = async (token: string): Promise<boolean> => (await introspect(token)).active === true;

const waitingRequests = async (backend: Backend): Promise<number> => {
  const [device] = await rows<{ n: number | string }>(
    backend,
    "SELECT COUNT(*) AS n FROM owner_device_auth WHERE status = 'pending'"
  );
  const [consent] = await rows<{ n: number | string }>(
    backend,
    "SELECT COUNT(*) AS n FROM pending_consents WHERE status = 'pending'"
  );
  return Number(device?.n) + Number(consent?.n);
};

const UNKNOWN_CLIENT = /invalid_client|unknown client/i;

const DETAIL = {
  access_mode: "continuous",
  purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
  purpose_description: "Answer questions about records.",
  source: { id: "https://sources.example/records/test" },
  streams: [{ fields: ["id"], name: "records" }],
  type: "https://pdpp.dev/data-access",
};

async function ask(url: string, body: Record<string, unknown>, form = false): Promise<{ status: number; text: string }> {
  const response = await fetch(url, {
    body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
    headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" },
    method: "POST",
    redirect: "manual",
  });
  return { status: response.status, text: await response.text() };
}

async function signIn(asUrl: string): Promise<string> {
  const response = await fetch(`${asUrl}/owner/login`, {
    body: JSON.stringify({ password: TEST_PASSWORD }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
    redirect: "manual",
  });
  const cookie = response.headers.getSetCookie().find((each) => each.startsWith("pdpp_owner_session="));
  assert.ok(cookie, `sign-in answered ${response.status}`);
  return cookie.split(";")[0] as string;
}

/** The entrances of the server that take a client name, asked as `client_id`. */
async function askEverywhere(asUrl: string, rsPort: number, cookie: string, client_id: string) {
  const authorize = new URLSearchParams({
    client_id,
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    redirect_uri: "http://localhost:9/callback",
    response_type: "code",
  });
  const authorized = await fetch(`${asUrl}/oauth/authorize?${authorize}`, { headers: { Cookie: cookie }, redirect: "manual" });
  return {
    authorize: { status: authorized.status, text: await authorized.text() },
    "device sign-in": await ask(`${asUrl}/oauth/device_authorization`, { client_id }, true),
    "device sign-in for an app": await ask(
      `${asUrl}/oauth/device_authorization`,
      { authorization_details: JSON.stringify([DETAIL]), client_id, resource: `http://localhost:${rsPort}/mcp` },
      true
    ),
    "pushed request": await ask(`${asUrl}/oauth/par`, { authorization_details: [DETAIL], client_id }),
  };
}

async function reservedNamesAreRefused(backend: Backend): Promise<void> {
  await withServer(backend, async (server, asUrl) => {
    const cookie = await signIn(asUrl);
    const unknown = await askEverywhere(asUrl, server.rsPort, cookie, "nobody-registered-this");
    for (const name of RESERVED) {
      const answers = await askEverywhere(asUrl, server.rsPort, cookie, name);
      for (const [entrance, answer] of Object.entries(answers)) {
        const expected = unknown[entrance as keyof typeof unknown];
        assert.ok(answer.status >= 400 && answer.status < 500, `${entrance} as ${name}: ${answer.status} ${answer.text}`);
        assert.equal(answer.status, expected.status, `${entrance} as ${name} answers as for an unknown program`);
        assert.match(answer.text, UNKNOWN_CLIENT, `${entrance} as ${name}`);
      }
      assert.match(answers["device sign-in"].text, /This name is reserved\. Sign in as pdpp_cli\./);
      // Agent connect, the token exchanges and a native server's grants look the name up here.
      assert.equal(await resolveOAuthClient(name), null);
    }
    assert.equal(await waitingRequests(backend), 0, "a refused request leaves nothing for the owner to approve");

    // The same requests under a name that is not reserved get past the name check.
    const cli = await askEverywhere(asUrl, server.rsPort, cookie, "pdpp_cli");
    assert.equal(cli["device sign-in"].status, 200, cli["device sign-in"].text);
    for (const [entrance, answer] of Object.entries(cli)) {
      assert.doesNotMatch(answer.text, UNKNOWN_CLIENT, `${entrance} as pdpp_cli`);
    }

    // The server gives its own pages and its runtime their keys.
    const page = (await issueFirstPartyOwnerBearer(CONSOLE, scopeFor(SUBJECT))).access_token as string;
    const runtime = await server.controller.issueRuntimeOwnerToken(SUBJECT);
    assert.deepEqual([await isActive(page), await isActive(runtime)], [true, true]);

    const metadata = await (await fetch(`${asUrl}/.well-known/oauth-authorization-server`)).text();
    for (const name of RESERVED) assert.ok(!metadata.includes(name), `${name} is not offered to programs`);
  });
}

async function addGrant(backend: Backend, clientId: string): Promise<string> {
  const issuedAt = new Date().toISOString();
  const grant = {
    access_mode: "continuous",
    client: { client_id: clientId },
    grant_id: GRANT_ID,
    issued_at: issuedAt,
    purpose_code: DETAIL.purpose_code,
    purpose_description: DETAIL.purpose_description,
    source: { ...DETAIL.source, kind: "connector" },
    source_declaration: { version: "reserved-name-test-v1" },
    streams: [{ fields: ["id"], instance_ids: ["test-instance"], name: "records", required_fields: ["id"] }],
    subject: { id: SUBJECT },
    version: "0.1.0",
  };
  await rows(
    backend,
    `INSERT INTO grants(grant_id, subject_id, client_id, grant_json, storage_binding_json, access_mode, status, issued_at)
     VALUES (?, ?, ?, ?, ?, 'continuous', 'active', ?)`,
    [GRANT_ID, SUBJECT, clientId, JSON.stringify(grant), JSON.stringify({ connector_id: "reserved-name-test" }), issuedAt]
  );
  return issueToken(GRANT_ID, SUBJECT, clientId, null);
}

async function addWaitingConsent(backend: Backend, id: string, clientId: string): Promise<void> {
  await rows(
    backend,
    `INSERT INTO pending_consents(device_code, user_code, params_json, status, created_at, expires_at, approval_id)
     VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
    [
      `device_${id}`,
      `user_${id}`,
      JSON.stringify({ client: { client_id: clientId } }),
      new Date().toISOString(),
      new Date(Date.now() + 3_600_000).toISOString(),
      `approval_${id}`,
    ]
  );
}

async function addWebhook(backend: Backend, clientId: string): Promise<void> {
  const now = new Date().toISOString();
  await rows(
    backend,
    `INSERT INTO client_event_subscriptions(subscription_id, authority_kind, client_id, subject_id, callback_url,
                                            secret_hash, secret_text, scope_json, status, created_at, updated_at)
     VALUES (?, 'trusted_owner_agent', ?, ?, 'https://hooks.example/records', 'hash', 'placeholder', '{}', 'active', ?, ?)`,
    [`webhook_${clientId}`, clientId, SUBJECT, now, now]
  );
}

async function whatIsNotTheServersOwnEndsAtTheStart(backend: Backend): Promise<void> {
  const before = await withServer(backend, async (server) => {
    const handedOut: string[] = [];
    for (const name of RESERVED) {
      handedOut.push(await issueOwnerToken(SUBJECT, { clientId: name }));
      // Another person's sign-in, approved from a device: a key of its own, never the server's.
      const device = await initiateOwnerDeviceAuthorization(name);
      const approved = await approveOwnerDeviceAuthorization(device.user_code, scopeFor("owner_other"));
      handedOut.push(approved.access_token as string);
      await initiateOwnerDeviceAuthorization(name);
      await addWaitingConsent(backend, name, name);
      await addWebhook(backend, name);
    }
    handedOut.push(await addGrant(backend, CONSOLE));
    await initiateOwnerDeviceAuthorization("pdpp_cli");
    await addWaitingConsent(backend, "other", "pdpp_cli");
    await addWebhook(backend, "pdpp_cli");
    const kept = {
      cli: await issueOwnerToken(SUBJECT, { clientId: "pdpp_cli" }),
      page: (await issueFirstPartyOwnerBearer(CONSOLE, scopeFor("owner_page"))).access_token as string,
      runtime: await server.controller.issueRuntimeOwnerToken("owner_runtime"),
    };
    for (const token of [...handedOut, ...Object.values(kept)]) assert.equal(await isActive(token), true);
    return { handedOut, kept };
  });

  // Twice: the second start finds nothing more to end, and ends nothing of the server's own.
  for (const start of ["first", "second"]) {
    await withServer(backend, async (_server, _asUrl, log) => {
      const ended = log.filter((line) => String(line.msg).startsWith("ended keys, grants, requests and webhooks"));
      assert.deepEqual(
        ended.map(({ closedRequests, endedGrants, endedKeys, endedWebhooks }) => ({
          closedRequests,
          endedGrants,
          endedKeys,
          endedWebhooks,
        })),
        start === "first" ? [{ closedRequests: 4, endedGrants: 1, endedKeys: 5, endedWebhooks: 2 }] : [],
        `${start} start: the log says what ended, and only when something did`
      );
      for (const [index, token] of before.handedOut.entries()) {
        assert.equal(await isActive(token), false, `${start} start: key ${index} under a reserved name ended`);
      }
      for (const [name, token] of Object.entries(before.kept)) {
        assert.equal(await isActive(token), true, `${start} start: the ${name} key still works`);
      }
      const [grant] = await rows<{ status: string }>(backend, "SELECT status FROM grants WHERE grant_id = ?", [GRANT_ID]);
      assert.equal(grant?.status, "revoked");
      const webhooks = await rows<{ client_id: string }>(
        backend,
        "SELECT client_id FROM client_event_subscriptions WHERE status = 'active'"
      );
      assert.deepEqual(webhooks.map((row) => row.client_id), ["pdpp_cli"], "only the other program's webhook stays on");
      const devices = await rows<{ client_id: string }>(
        backend,
        "SELECT client_id FROM owner_device_auth WHERE status = 'pending'"
      );
      assert.deepEqual(devices.map((row) => row.client_id), ["pdpp_cli"], "only the other program's sign-in still waits");
      const consents = await rows<{ device_code: string }>(
        backend,
        "SELECT device_code FROM pending_consents WHERE status = 'pending'"
      );
      assert.deepEqual(consents.map((row) => row.device_code), ["device_other"], "only the other program's request still waits");
    });
  }
}

const CASES = [
  ["a program cannot ask for access under a reserved name", reservedNamesAreRefused],
  ["what is not the server's own under a reserved name ends at the start", whatIsNotTheServersOwnEndsAtTheStart],
] as const;

async function withDataDir(use: (dbPath: string) => Promise<unknown>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-reserved-names-"));
  try {
    await use(join(dataDir, "pdpp.sqlite"));
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
}

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

for (const [index, [name, run]] of CASES.entries()) {
  test(`SQLite: ${name}`, () => withDataDir((dbPath) => run({ dbPath })));

  test(`Postgres: ${name}`, { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
    assert.ok(POSTGRES_URL);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: POSTGRES_URL,
        databaseName: `pdpp_reserved_names_${index}_${process.pid}`,
      },
      (databaseUrl) => withDataDir((dbPath) => run({ databaseUrl, dbPath }))
    );
  });
}
