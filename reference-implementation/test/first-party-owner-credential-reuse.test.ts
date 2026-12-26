// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * On every app start the desktop starts the reference server, signs in as the
 * owner (`finish_bootstrap` in src-tauri/src/unified.rs), and starts the
 * console. The console mints an owner bearer through `/oauth/owner_bearer`
 * (`apps/console/src/app/(console)/lib/owner-token.ts`, client
 * `dataconnect-console`), and the connector runtime mints one for every
 * connector run (`issueRuntimeOwnerToken` in runtime/controller.ts). Earlier
 * versions minted these as `pdpp-polyfill-owner-bootstrap` and the demo
 * client `cli_longview`, and reused or revoked nothing, so Settings filled
 * with owner sessions and year-long owner bearers.
 *
 * These tests start the server repeatedly on one data directory, sign in and
 * mint the way the desktop, the console and the runtime do, and count the
 * live owner sessions and bearers.
 */

import { accessTokenIdOf } from "../lib/access-token-id.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { OWNER_BEARER_CACHE_ID_HEADER } from "../server/owner-session-constants.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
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
  seedPreRegisteredClients,
} from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { listPendingApprovals } from "../server/ref-control.ts";
import { readAppHistory } from "../lib/app-history.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS } from "../server/reference-local-defaults.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { introspectionHeaders } from "./helpers/introspection.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_PASSWORD = "placeholder-test-password";
const SUBJECT = "owner_local";
const CONSOLE_CLIENT = "dataconnect-console";
const RUNTIME_CLIENT = "dataconnect-connector-runtime";
const STANDALONE_APP_CLIENT = "session-binding-test-app";
const STANDALONE_APP_GRANT_ID = "grant_session_binding_test_app";

interface CloseableServer {
  close: (callback?: (err?: Error) => void) => unknown;
  closeAllConnections: () => void;
}

type StartedServer = Awaited<ReturnType<typeof startServer>> & {
  asServer: CloseableServer;
  rsServer: CloseableServer;
  schedulerManager?: { stop?: () => void };
  abortStartupBackfill?: (reason: string) => void;
};

async function stop(server: StartedServer): Promise<void> {
  server.schedulerManager?.stop?.();
  server.abortStartupBackfill?.("test shutdown");
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  await Promise.all(
    [server.asServer, server.rsServer].map((srv) => new Promise<void>((resolve) => srv.close(() => resolve())))
  );
  closeDb();
}

/** Starts the server with its default clients. */
async function start(
  dbPath: string,
  databaseUrl?: string,
  ownerAuthPassword = TEST_PASSWORD
): Promise<{ server: StartedServer; asUrl: string }> {
  const server = (await startServer({
    asPort: 0,
    dbPath,
    logger: pino({ level: "silent" }),
    ownerAuthPassword,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" } : {}),
  })) as StartedServer;
  return { server, asUrl: `http://localhost:${server.asPort}` };
}

function sessionCookieFrom(setCookie: readonly string[]): string {
  const pair = setCookie.map((header) => header.split(";")[0]).find((p) => p?.startsWith("pdpp_owner_session="));
  assert.ok(pair, "login sets an owner session cookie");
  return pair;
}

/**
 * The desktop's sign-in (`login_reference_server_with_password_and_host` in
 * src-tauri/src/commands/ref_server.rs): a JSON POST with no User-Agent, and
 * the session label only when `label` is given. `fetch` always sends a
 * User-Agent, so this uses node:http.
 */
function desktopSignIn(asUrl: string, label?: string): Promise<string> {
  const body = JSON.stringify({ password: TEST_PASSWORD });
  return new Promise((resolve, reject) => {
    const req = request(
      `${asUrl}/owner/login`,
      {
        headers: {
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(body),
          "Content-Type": "application/json",
          ...(label ? { "X-PDPP-Owner-Session-Label": label } : {}),
        },
        method: "POST",
      },
      (res) => {
        res.resume();
        try {
          resolve(sessionCookieFrom(res.headers["set-cookie"] ?? []));
        } catch (err) {
          reject(err);
        }
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function post(url: string, cookie: string, body: Record<string, unknown>): Promise<Response> {
  const resp = await fetch(url, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Cookie: cookie },
    method: "POST",
  });
  assert.equal(resp.ok, true, `${url} -> ${resp.status}`);
  return resp;
}

/** The one POST `mintOwnerToken` in the console's owner-token.ts sends. */
async function mintLikeConsole(asUrl: string, cookie: string): Promise<string> {
  const token = (await (await post(`${asUrl}/oauth/owner_bearer`, cookie, { client_id: CONSOLE_CLIENT })).json()) as {
    access_token?: unknown;
  };
  assert.equal(typeof token.access_token, "string");
  return token.access_token as string;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function liveBearerLabels(): Promise<string[]> {
  return (await getOwnerSessionStore().listOwnerBearers(SUBJECT, nowSeconds())).map((b) => b.label).sort();
}

async function liveSessionLabels(): Promise<string[]> {
  return (await getOwnerSessionStore().listSessions(SUBJECT, nowSeconds())).map((s) => s.label ?? "").sort();
}

async function isActive(token: string): Promise<boolean> {
  return (await introspect(token)).active === true;
}

async function introspectFromServer(asUrl: string, token: string): Promise<{ active: boolean }> {
  const response = await fetch(`${asUrl}/introspect`, {
    body: JSON.stringify({ token }),
    headers: introspectionHeaders(),
    method: "POST",
  });
  assert.equal(response.status, 200, "authenticated introspection succeeds");
  return (await response.json()) as { active: boolean };
}

async function issueStandaloneAppBearer(isPostgres: boolean): Promise<string> {
  await seedPreRegisteredClients([
    {
      client_id: STANDALONE_APP_CLIENT,
      metadata: { client_name: "Session binding test app", token_endpoint_auth_method: "none" },
    },
  ]);
  const issuedAt = new Date().toISOString();
  const grant = {
    access_mode: "continuous",
    client: { client_id: STANDALONE_APP_CLIENT },
    grant_id: STANDALONE_APP_GRANT_ID,
    issued_at: issuedAt,
    purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
    purpose_description: "Use this data for personal ai assistant.",
    source: { id: "https://sources.example/records/test", kind: "connector" },
    source_declaration: { version: "session-binding-test-v1" },
    streams: [{ fields: ["id"], required_fields: ["id"], instance_ids: ["test-instance"], name: "records" }],
    subject: { id: SUBJECT },
    version: "0.1.0",
  };
  const columns = "grant_id, subject_id, client_id, grant_json, storage_binding_json, access_mode, status, issued_at";
  if (isPostgres) {
    await postgresQuery(
      `INSERT INTO grants(${columns}) VALUES ($1, $2, $3, $4, $5, 'continuous', 'active', $6)`,
      [
        STANDALONE_APP_GRANT_ID,
        SUBJECT,
        STANDALONE_APP_CLIENT,
        JSON.stringify(grant),
        JSON.stringify({ connector_id: "session-binding-test" }),
        issuedAt,
      ]
    );
  } else {
    getDb()
      .prepare(`INSERT INTO grants(${columns}) VALUES (?, ?, ?, ?, ?, 'continuous', 'active', ?)`)
      .run(
        STANDALONE_APP_GRANT_ID,
        SUBJECT,
        STANDALONE_APP_CLIENT,
        JSON.stringify(grant),
        JSON.stringify({ connector_id: "session-binding-test" }),
        issuedAt
      );
  }
  return issueToken(STANDALONE_APP_GRANT_ID, SUBJECT, STANDALONE_APP_CLIENT, null);
}

async function ownerSessionHash(token: string, isPostgres: boolean): Promise<string | null> {
  if (isPostgres) {
    const row = (
      await postgresQuery<{ owner_session_id_hash: string | null }>(
        "SELECT owner_session_id_hash FROM tokens WHERE token_id = $1",
        [accessTokenIdOf(token)]
      )
    ).rows[0];
    assert.ok(row, "the bearer row exists");
    return row.owner_session_id_hash;
  }
  const row = getDb()
    .prepare("SELECT owner_session_id_hash FROM tokens WHERE token_id = ?")
    .get<{ owner_session_id_hash: string | null }>(accessTokenIdOf(token));
  assert.ok(row, "the bearer row exists");
  return row.owner_session_id_hash;
}

async function assertAuthenticatedConsoleBindingBoundary(asUrl: string, server: StartedServer, isPostgres: boolean) {
  const cookie = await desktopSignIn(asUrl, "Older Console sign-in");
  // The pre-session Console still sends this same request; the new server binds
  // its bearer from the sign-in cookie without needing a new Console protocol.
  const boundConsole = await mintLikeConsole(asUrl, cookie);
  assert.notEqual(await ownerSessionHash(boundConsole, isPostgres), null);
  assert.equal((await introspectFromServer(asUrl, boundConsole)).active, true);

  // issueOwnerToken is the supported synthetic legacy writer fixture. It
  // creates a Console owner row without a session hash after startup/migration.
  const unboundConsole = await issueOwnerToken(SUBJECT, { clientId: CONSOLE_CLIENT });
  assert.equal(await ownerSessionHash(unboundConsole, isPostgres), null);
  assert.equal((await introspectFromServer(asUrl, unboundConsole)).active, false);

  const cliDevice = await initiateOwnerDeviceAuthorization("pdpp_cli");
  await approveOwnerDeviceAuthorization(cliDevice.user_code, scopeFor(SUBJECT));
  const cliExchange = await fetch(`${asUrl}/oauth/token`, {
    body: JSON.stringify({
      client_id: "pdpp_cli",
      device_code: cliDevice.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(cliExchange.status, 200, "the ordinary CLI device flow still returns a valid owner bearer");
  const cliExchangeBody = (await cliExchange.json()) as { access_token?: unknown };
  assert.equal(typeof cliExchangeBody.access_token, "string");
  const cliBearer = cliExchangeBody.access_token as string;
  assert.equal(await ownerSessionHash(cliBearer, isPostgres), null);

  const inventoryResponse = await fetch(`${asUrl}/owner/sessions`, { headers: { Cookie: cookie } });
  assert.equal(inventoryResponse.status, 200);
  const inventory = (await inventoryResponse.json()) as { bearers: Array<{ id: string }> };
  const bearerIds = inventory.bearers.map((bearer) => bearer.id);
  const publicBearerId = (token: string) =>
    `tok_${createHash("sha256").update(token).digest("base64url")}`;
  assert.ok(
    bearerIds.includes(publicBearerId(boundConsole)),
    "the signed-in browser sees its bound bearer"
  );
  assert.ok(
    bearerIds.includes(publicBearerId(cliBearer)),
    "the inventory keeps standalone CLI bearers"
  );
  assert.ok(
    !bearerIds.includes(publicBearerId(unboundConsole)),
    "an unbound legacy Console bearer is not listed as live"
  );

  const appGrantBearer = await issueStandaloneAppBearer(isPostgres);
  const revokeAttempt = await fetch(`${asUrl}/grants/${STANDALONE_APP_GRANT_ID}/revoke`, {
    body: JSON.stringify({ pdpp_disposition: "keep" }),
    headers: { Authorization: `Bearer ${unboundConsole}`, "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(revokeAttempt.status, 401, "an unbound Console bearer cannot revoke a grant");
  assert.equal((await introspectFromServer(asUrl, appGrantBearer)).active, true, "the grant stays active");

  const legacyDevice = await initiateOwnerDeviceAuthorization(CONSOLE_CLIENT);
  const legacyApproval = (await approveOwnerDeviceAuthorization(legacyDevice.user_code, scopeFor(SUBJECT))) as {
    access_token?: unknown;
  };
  assert.equal(typeof legacyApproval.access_token, "string");
  const legacyDeviceBearer = legacyApproval.access_token as string;
  assert.equal(await ownerSessionHash(legacyDeviceBearer, isPostgres), null);
  const exchange = await fetch(`${asUrl}/oauth/token`, {
    body: JSON.stringify({
      client_id: CONSOLE_CLIENT,
      device_code: legacyDevice.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(exchange.status, 400, "device polling cannot return an unbound Console bearer");
  const exchangeBody = (await exchange.json()) as { access_token?: unknown };
  assert.equal(typeof exchangeBody.access_token, "undefined");

  const runtimeBearer = await server.controller.issueRuntimeOwnerToken(SUBJECT);
  for (const [label, token] of [
    ["connector runtime", runtimeBearer],
    ["CLI", cliBearer],
    ["ordinary Apps grant", appGrantBearer],
  ] as const) {
    assert.equal((await introspectFromServer(asUrl, token)).active, true, `${label} remains active`);
  }
}

async function sessionStatus(asUrl: string, cookie: string): Promise<number> {
  return (
    await fetch(`${asUrl}/owner/session`, {
      headers: { Cookie: cookie },
      redirect: "manual",
    })
  ).status;
}

function rowCount(table: "owner_sessions" | "tokens" | "spine_events"): number {
  return getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get<{ n: number }>()?.n ?? 0;
}

function registeredClientIds(): string[] {
  return getDb()
    .prepare("SELECT client_id FROM oauth_clients ORDER BY client_id")
    .all<{ client_id: string }>()
    .map((row) => row.client_id);
}

/**
 * Runs with a fresh data directory. `env` is applied for the duration, e.g.
 * `PDPP_MANAGED_DESKTOP_HOST=1`, which the desktop app starts the server with.
 */
function withDataDir(run: (dataDir: string) => Promise<void>, env: Record<string, string> = {}): () => Promise<void> {
  return async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pdpp-owner-credential-reuse-"));
    const applied = { ...env, PDPP_DATA_DIR: dataDir };
    const previous = Object.fromEntries(Object.keys(applied).map((key) => [key, process.env[key]]));
    Object.assign(process.env, applied);
    try {
      await run(dataDir);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dataDir, { force: true, recursive: true });
    }
  };
}

const PRODUCT_CLIENT_IDS = ["dataconnect-connector-runtime", "dataconnect-console", "pdpp-web-dashboard", "pdpp_cli"];

test(
  "authenticated introspection requires a Console session binding and preserves other credential families",
  withDataDir(async (dataDir) => {
    const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      await assertAuthenticatedConsoleBindingBoundary(asUrl, server, false);
    } finally {
      await stop(server);
    }
  })
);

test(
  "open local introspection continues to accept an unbound Console owner bearer",
  withDataDir(async (dataDir) => {
    const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"), undefined, "");
    try {
      const unboundConsole = await issueOwnerToken(SUBJECT, { clientId: CONSOLE_CLIENT });
      assert.equal(await ownerSessionHash(unboundConsole, false), null);
      assert.equal((await introspectFromServer(asUrl, unboundConsole)).active, true);
    } finally {
      await stop(server);
    }
  })
);

test(
  "signing out retires only that session's console bearer",
  withDataDir(async (dataDir) => {
    const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const firstCookie = await desktopSignIn(asUrl, "First session");
      const secondCookie = await desktopSignIn(asUrl, "Second session");
      assert.equal(await sessionStatus(asUrl, firstCookie), 204);
      assert.equal(await sessionStatus(asUrl, secondCookie), 204);

      const [firstBearer, concurrentBearer] = await Promise.all([
        mintLikeConsole(asUrl, firstCookie),
        mintLikeConsole(asUrl, firstCookie),
      ]);
      assert.equal(concurrentBearer, firstBearer);
      const secondBearer = await mintLikeConsole(asUrl, secondCookie);
      const runtimeBearer = await server.controller.issueRuntimeOwnerToken(SUBJECT);
      assert.equal(await isActive(firstBearer), true);
      assert.equal(await isActive(secondBearer), true);
      assert.equal(await isActive(runtimeBearer), true);
      assert.equal((await mintLikeConsole(asUrl, firstCookie)) === firstBearer, true, "the same session reuses its bearer");

      const logout = await post(`${asUrl}/owner/logout`, firstCookie, {});
      assert.equal(logout.status, 204);
      assert.equal(await sessionStatus(asUrl, firstCookie), 401);
      assert.equal(await sessionStatus(asUrl, secondCookie), 204);
      assert.deepEqual(
        {
          separateConsoleBearers: firstBearer !== secondBearer,
          signedOutBearerActive: await isActive(firstBearer),
          otherSessionBearerActive: await isActive(secondBearer),
          runtimeBearerActive: await isActive(runtimeBearer),
        },
        {
          separateConsoleBearers: true,
          signedOutBearerActive: false,
          otherSessionBearerActive: true,
          runtimeBearerActive: true,
        }
      );
    } finally {
      await stop(server);
    }
  })
);

test(
  "an expired owner session no longer authorizes its console bearer",
  withDataDir(async (dataDir) => {
    const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const cookie = await desktopSignIn(asUrl, "Expiring session");
      const bearer = await mintLikeConsole(asUrl, cookie);
      assert.equal(await sessionStatus(asUrl, cookie), 204);
      assert.equal(await isActive(bearer), true);

      const expired = getDb()
        .prepare("UPDATE owner_sessions SET expires_at = ? WHERE subject_id = ? AND revoked_at IS NULL")
        .run(nowSeconds() - 1, SUBJECT);
      assert.equal(expired.changes, 1, "expire the only session in this fixture");
      assert.equal(await sessionStatus(asUrl, cookie), 401);
      assert.equal(await isActive(bearer), false);
    } finally {
      await stop(server);
    }
  })
);

test(
  "authenticated upgrade rejects pre-session Console bearers and preserves independent credentials",
  withDataDir(async (dataDir) => {
    const dbPath = join(dataDir, "pdpp.sqlite");
    const original = await start(dbPath);
    let oldConsole: string;
    let runtime: string;
    let cli: string;
    try {
      oldConsole = await issueOwnerToken(SUBJECT, { clientId: CONSOLE_CLIENT });
      runtime = await original.server.controller.issueRuntimeOwnerToken(SUBJECT);
      cli = await issueOwnerToken(SUBJECT, { clientId: "pdpp_cli" });
    } finally {
      await stop(original.server);
    }
    await initDb(dbPath);
    getDb().exec("DROP INDEX idx_tokens_live_owner_session");
    getDb().exec("ALTER TABLE tokens DROP COLUMN owner_session_id_hash");
    closeDb();

    const upgraded = await start(dbPath);
    let replacement: string;
    try {
      assert.equal((await introspectFromServer(upgraded.asUrl, oldConsole)).active, false);
      assert.equal(await isActive(runtime), true);
      assert.equal(await isActive(cli), true);
      const cookie = await desktopSignIn(upgraded.asUrl, "Console after upgrade");
      replacement = await mintLikeConsole(upgraded.asUrl, cookie);
      assert.equal(await isActive(replacement), true);
    } finally {
      await stop(upgraded.server);
    }
    const restarted = await start(dbPath);
    try {
      assert.equal(await isActive(replacement), true);
      assert.equal(await isActive(runtime), true);
      assert.equal(await isActive(cli), true);
    } finally {
      await stop(restarted.server);
    }
  })
);

test(
  "local-open upgrade ends a Console bearer the server did not make for itself",
  withDataDir(async (dataDir) => {
    const dbPath = join(dataDir, "pdpp.sqlite");
    const original = await start(dbPath, undefined, "");
    let oldConsole: string;
    try {
      oldConsole = await issueOwnerToken(SUBJECT, { clientId: CONSOLE_CLIENT });
      assert.equal(await ownerSessionHash(oldConsole, false), null);
    } finally {
      await stop(original.server);
    }
    await initDb(dbPath);
    getDb().exec("DROP INDEX idx_tokens_live_owner_session");
    getDb().exec("ALTER TABLE tokens DROP COLUMN owner_session_id_hash");
    closeDb();

    const upgraded = await start(dbPath, undefined, "");
    try {
      assert.equal((await introspectFromServer(upgraded.asUrl, oldConsole)).active, false);
    } finally {
      await stop(upgraded.server);
    }
  })
);

for (const [mode, env] of [
  ["a dev server", {}],
  ["the desktop app", { PDPP_MANAGED_DESKTOP_HOST: "1" }],
  ["a production build", { NODE_ENV: "production" }],
] as const) {
  test(
    `${mode} registers only the product clients`,
    withDataDir(async (dataDir) => {
      const { server } = await start(join(dataDir, "pdpp.sqlite"));
      try {
        assert.deepEqual(registeredClientIds(), PRODUCT_CLIENT_IDS);
      } finally {
        await stop(server);
      }
    }, env)
  );
}

test(
  "desktop app starts and connector runs add no owner session or bearer rows after the first start",
  withDataDir(
    async (dataDir) => {
      const dbPath = join(dataDir, "pdpp.sqlite");
      const starts = 3;
      const runsPerStart = 2;
      const desktopCookies: string[] = [];
      const consoleTokens: string[] = [];
      const runtimeTokens: string[] = [];
      let rowsAfterFirstStart: { sessions: number; tokens: number } | null = null;
      for (let i = 0; i < starts; i++) {
        const { server, asUrl } = await start(dbPath);
        try {
          const cookie = await desktopSignIn(asUrl, "This computer");
          desktopCookies.push(cookie);
          consoleTokens.push(await mintLikeConsole(asUrl, cookie));
          for (let run = 0; run < runsPerStart; run++) {
            runtimeTokens.push(await server.controller.issueRuntimeOwnerToken(SUBJECT));
          }
          assert.equal(await isActive(consoleTokens.at(-1) as string), true, "the console bearer works");
          assert.equal(await isActive(runtimeTokens.at(-1) as string), true, "the runtime bearer works");
          assert.equal(await sessionStatus(asUrl, cookie), 204, "this start's desktop session works");
          for (const earlier of desktopCookies.slice(0, -1)) {
            assert.equal(await sessionStatus(asUrl, earlier), 401, "an earlier start's desktop session is gone");
          }
          for (const earlier of consoleTokens.slice(0, -1)) {
            assert.equal(await isActive(earlier), false, "an earlier desktop session cannot authorize requests");
          }
          assert.deepEqual(await liveSessionLabels(), ["This computer"]);
          assert.deepEqual(
            await liveBearerLabels(),
            ["DataConnect connector runtime", "DataConnect console"],
            `after ${i + 1} starts x (1 console mint + ${runsPerStart} runtime mints)`
          );
          const bearers = await getOwnerSessionStore().listOwnerBearers(SUBJECT, nowSeconds());
          assert.equal(bearers.find((bearer) => bearer.clientId === RUNTIME_CLIENT)?.internal, true);
          assert.ok(bearers.some((bearer) => bearer.clientId === CONSOLE_CLIENT && bearer.ownPages === true && bearer.internal === undefined));
          assert.deepEqual(
            getDb().prepare("SELECT DISTINCT client_id FROM tokens ORDER BY client_id").all(),
            [{ client_id: RUNTIME_CLIENT }, { client_id: CONSOLE_CLIENT }],
            "the bearers carry the product client ids"
          );
          const rows = {
            sessions: rowCount("owner_sessions"),
            tokens: rowCount("tokens"),
          };
          rowsAfterFirstStart ??= rows;
          assert.deepEqual(rows, rowsAfterFirstStart, `start ${i + 1} adds no session or token rows`);
        } finally {
          await stop(server);
        }
      }
      assert.deepEqual(rowsAfterFirstStart, { sessions: 1, tokens: 2 });
      assert.equal(new Set(consoleTokens).size, consoleTokens.length, "each new desktop session gets its own bearer");
      assert.equal(new Set(runtimeTokens).size, 1, "every connector run gets the same bearer");
    },
    { PDPP_MANAGED_DESKTOP_HOST: "1" }
  )
);

test(
  "only a key that the server gave to itself is listed as DataConnect's own pages",
  withDataDir(async (dataDir) => {
    const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const outsideIds = new Set<string>();
      const consoleBearer = async () => (await getOwnerSessionStore().listOwnerBearers(SUBJECT, nowSeconds()))
        .filter((entry) => entry.clientId === CONSOLE_CLIENT && !outsideIds.has(entry.id))
        .map(({ internal, ownPages }) => ({ internal, ownPages }));
      // A sign-in that a person approved, with the client id of the pages.
      const outside = await approveAs(CONSOLE_CLIENT);
      assert.equal(await isActive(outside.access_token), true);
      assert.deepEqual(await consoleBearer(), [{ internal: undefined, ownPages: undefined }], "an approved sign-in is an app");
      for (const { id } of await getOwnerSessionStore().listOwnerBearers(SUBJECT, nowSeconds())) outsideIds.add(id);

      const cookie = await desktopSignIn(asUrl, "This computer");
      const own = await mintLikeConsole(asUrl, cookie);
      assert.deepEqual(await consoleBearer(), [{ internal: undefined, ownPages: true }]);

      // Approved in the same session, a sign-in gets the same key. From then on the key is listed as an app.
      const sessionIdHash = await ownerSessionHash(own, false);
      assert.ok(sessionIdHash);
      const device = await initiateOwnerDeviceAuthorization(CONSOLE_CLIENT);
      const shared = await approveOwnerDeviceAuthorization(device.user_code, scopeFor(SUBJECT), { authorizationFence: { sessionIdHash } });
      assert.equal(shared.access_token, own);
      assert.deepEqual(await consoleBearer(), [{ internal: undefined, ownPages: undefined }], "it is an app like any other, with a way to remove it");
      assert.equal(await mintLikeConsole(asUrl, cookie), own);
      assert.deepEqual(await consoleBearer(), [{ internal: undefined, ownPages: undefined }], "the pages' next start does not take it back");
      assert.equal(await isActive(own), true, "the key works as before");
    } finally {
      await stop(server);
    }
  })
);

/** The spine events of one type for one client, oldest first. */
function spineEvents(eventType: string, clientId: string): Record<string, unknown>[] {
  return getDb()
    .prepare("SELECT actor_type, data_json FROM spine_events WHERE event_type = ? AND client_id = ? ORDER BY event_seq")
    .all<{ actor_type: string; data_json: string }>(eventType, clientId)
    .map((row) => ({ actor_type: row.actor_type, ...(JSON.parse(row.data_json) as Record<string, unknown>) }));
}

/** Approve an owner device request the way the console and the runtime do. */
async function approveAs(clientId: string, subjectId = SUBJECT): Promise<{ access_token: string; expires_in: number }> {
  const device = await initiateOwnerDeviceAuthorization(clientId);
  return (await approveOwnerDeviceAuthorization(device.user_code, scopeFor(subjectId))) as {
    access_token: string;
    expires_in: number;
  };
}

const DAY_SECONDS = 24 * 60 * 60;

/** Revoke an owner bearer the way Settings does, by its public id. */
async function revokeInSettings(token: string): Promise<void> {
  const publicId = `tok_${createHash("sha256").update(token).digest("base64url")}`;
  assert.equal(await getOwnerSessionStore().revokeOwnerBearer(SUBJECT, publicId, nowSeconds()), true);
}

function setExpiry(token: string, secondsFromNow: number): void {
  getDb()
    .prepare("UPDATE tokens SET expires_at = ? WHERE token_id = ?")
    .run(new Date(Date.now() + secondsFromNow * 1000).toISOString(), accessTokenIdOf(token));
}

test(
  "an approval never reuses a revoked, another subject's, or half-expired bearer",
  withDataDir(async (dataDir) => {
    const { server } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const revokedBearer = (await approveAs(RUNTIME_CLIENT)).access_token;
      await revokeInSettings(revokedBearer);
      assert.equal(await isActive(revokedBearer), false);
      const afterRevoke = (await approveAs(RUNTIME_CLIENT)).access_token;
      assert.notEqual(afterRevoke, revokedBearer, "a revoked bearer is not reused");
      assert.equal(await isActive(afterRevoke), true);

      const otherSubject = "owner_other";
      const othersBearer = await issueOwnerToken(otherSubject, { clientId: CONSOLE_CLIENT });
      const othersRow = () => getDb().prepare("SELECT * FROM tokens WHERE token_id = ?").get(accessTokenIdOf(othersBearer));
      const othersRowBefore = othersRow();
      const mine = await approveAs(CONSOLE_CLIENT);
      assert.notEqual(mine.access_token, othersBearer, "another subject's bearer is not returned");
      assert.equal((await introspect(mine.access_token)).subject_id, SUBJECT);
      assert.deepEqual(othersRow(), othersRowBefore, "the other subject's bearer is unchanged");

      // Less than half of its lifetime left: not reused.
      setExpiry(mine.access_token, 100 * DAY_SECONDS);
      const fresh = await approveAs(CONSOLE_CLIENT);
      assert.notEqual(fresh.access_token, mine.access_token, "a bearer below half its lifetime is not reused");
      assert.equal(fresh.expires_in, 365 * DAY_SECONDS);

      // More than half left: reused, with the lifetime it has left.
      setExpiry(fresh.access_token, 200 * DAY_SECONDS);
      const reused = await approveAs(CONSOLE_CLIENT);
      assert.equal(reused.access_token, fresh.access_token);
      assert.ok(
        reused.expires_in <= 200 * DAY_SECONDS && reused.expires_in > 200 * DAY_SECONDS - 60,
        `a reused bearer reports its remaining lifetime, got ${reused.expires_in}`
      );
      assert.deepEqual(
        spineEvents("consent.approved", CONSOLE_CLIENT).map((event) => event.reused ?? false),
        [false, false, true],
        "consent.approved marks the approval that reused a bearer"
      );
    } finally {
      await stop(server);
    }
  })
);

test(
  "connector runs reuse the runtime's bearer without a device approval per run",
  withDataDir(async (dataDir) => {
    const { server } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const deviceRows = () =>
        getDb()
          .prepare("SELECT COUNT(*) AS n FROM owner_device_auth WHERE client_id = ?")
          .get<{ n: number }>(RUNTIME_CLIENT)?.n;
      const runs = 5;
      const tokens = new Set<string>();
      for (let run = 0; run < runs; run++) tokens.add(await server.controller.issueRuntimeOwnerToken(SUBJECT));
      assert.equal(tokens.size, 1);
      assert.equal(deviceRows(), 1, `${runs} runs create one device-auth row`);
      assert.equal(spineEvents("consent.approved", RUNTIME_CLIENT).length, 1, "and one consent.approved event");

      const [cached] = tokens;
      await revokeInSettings(cached as string);
      const afterRevoke = await server.controller.issueRuntimeOwnerToken(SUBJECT);
      assert.notEqual(afterRevoke, cached, "a revoked cached bearer is replaced");
      assert.equal(await isActive(afterRevoke), true);
      assert.equal(deviceRows(), 2);
    } finally {
      await stop(server);
    }
  })
);

test(
  "the runtime's cached bearer is per subject and replaced below half its lifetime",
  withDataDir(async (dataDir) => {
    const { server } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const mine = await server.controller.issueRuntimeOwnerToken(SUBJECT);
      const theirs = await server.controller.issueRuntimeOwnerToken("owner_other");
      assert.equal((await introspect(theirs)).subject_id, "owner_other", "a run for another subject gets that subject's bearer");
      assert.equal((await introspect(mine)).subject_id, SUBJECT);
      setExpiry(mine, 100 * DAY_SECONDS);
      const replaced = await server.controller.issueRuntimeOwnerToken(SUBJECT);
      assert.notEqual(replaced, mine, "a cached bearer below half its lifetime is replaced");
      assert.ok(((await introspect(replaced)).exp ?? 0) * 1000 > Date.now() + 364 * DAY_SECONDS * 1000);
    } finally {
      await stop(server);
    }
  })
);

test(
  "owner_bearer asks for the same proof /device/approve asks for, and nothing a cross-site page can send",
  withDataDir(async (dataDir) => {
    const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const cookie = await desktopSignIn(asUrl, "This computer");
      const tokensBefore = rowCount("tokens");
      // A cross-site page can send a form or text/plain POST that carries the
      // owner's cookie; without the CSRF pair both are refused, as on /device/approve.
      for (const [contentType, body] of [
        ["application/x-www-form-urlencoded", `client_id=${CONSOLE_CLIENT}`],
        ["text/plain", JSON.stringify({ client_id: CONSOLE_CLIENT })],
      ] as const) {
        for (const path of ["/oauth/owner_bearer", "/device/approve"]) {
          const resp = await fetch(`${asUrl}${path}`, {
            body,
            headers: { "Content-Type": contentType, Cookie: cookie },
            method: "POST",
          });
          assert.equal(resp.status, 403, `${path} as ${contentType}`);
        }
      }
      // A JSON POST from another origin needs a preflight, and the server does not grant one.
      const preflight = await fetch(`${asUrl}/oauth/owner_bearer`, {
        headers: {
          "Access-Control-Request-Headers": "content-type",
          "Access-Control-Request-Method": "POST",
          Origin: "https://evil.example",
        },
        method: "OPTIONS",
      });
      assert.equal(preflight.headers.get("access-control-allow-origin"), null);
      assert.equal(rowCount("tokens"), tokensBefore, "no refused call issued a bearer");
      assert.deepEqual(await pendingRequestClientIds(), []);

      // The console bearer lasts at most as long as the session that issued it.
      const viaEndpoint = (await (
        await post(`${asUrl}/oauth/owner_bearer`, cookie, { client_id: CONSOLE_CLIENT })
      ).json()) as { expires_in: number; subject_id: string };
      assert.equal(viaEndpoint.subject_id, SUBJECT);
      const [session] = await getOwnerSessionStore().listSessions(SUBJECT, nowSeconds());
      assert.ok(session);
      assert.ok(viaEndpoint.expires_in > 0);
      assert.ok(Math.abs(viaEndpoint.expires_in - (session.exp - nowSeconds())) <= 1);
    } finally {
      await stop(server);
    }
  })
);

test(
  "a bearer the console issues to itself is recorded as such, and no submitted/approved record is left unpaired",
  withDataDir(async (dataDir) => {
    const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const cookie = await desktopSignIn(asUrl, "This computer");
      await mintLikeConsole(asUrl, cookie);
      // A person approving a request through the device flow, for contrast.
      const device = await initiateOwnerDeviceAuthorization("pdpp_cli");
      await approveOwnerDeviceAuthorization(device.user_code, scopeFor(SUBJECT));

      const bearer = (await getOwnerSessionStore().listOwnerBearers(SUBJECT, nowSeconds()))
        .find((entry) => entry.clientId === CONSOLE_CLIENT);
      assert.ok(bearer);
      assert.equal(bearer.internal, undefined, "the bearer stays in the inventory");
      assert.equal(bearer.ownPages, true, "it is named as DataConnect's own, because the server issued it to itself");

      assert.deepEqual(spineEvents("request.submitted", CONSOLE_CLIENT), [], "no submitted record for a request nobody decided");
      const [approval, ...more] = getDb()
        .prepare("SELECT actor_id, actor_type, client_id, subject_id, occurred_at, data_json FROM spine_events WHERE event_type = 'consent.approved' AND client_id = ?")
        .all<{ actor_id: string; actor_type: string; client_id: string; subject_id: string; occurred_at: string; data_json: string }>(CONSOLE_CLIENT);
      assert.equal(more.length, 0);
      assert.ok(approval);
      assert.equal(approval.actor_type, "client");
      assert.equal(approval.actor_id, CONSOLE_CLIENT);
      assert.equal(approval.subject_id, SUBJECT);
      assert.ok(Number.isFinite(Date.parse(approval.occurred_at)));
      assert.deepEqual(JSON.parse(approval.data_json), {
        issuance_path: "first_party_self_issue",
        reason: "first_party_self_issue",
      });
      assert.deepEqual(
        spineEvents("token.issued", CONSOLE_CLIENT).map((event) => event.issuance_path),
        ["first_party_self_issue"]
      );

      // Every device request that has an approval has a submitted record, unless the app issued it to itself.
      const unpaired = getDb()
        .prepare(
          `SELECT a.object_id FROM spine_events a
            WHERE a.event_type = 'consent.approved' AND a.object_type = 'owner_device_auth'
              AND json_extract(a.data_json, '$.reason') IS NOT 'first_party_self_issue'
              AND NOT EXISTS (SELECT 1 FROM spine_events s WHERE s.event_type = 'request.submitted' AND s.object_id = a.object_id)`
        )
        .all();
      assert.deepEqual(unpaired, []);
      const undecided = getDb()
        .prepare(
          `SELECT s.object_id FROM spine_events s
            WHERE s.event_type = 'request.submitted' AND s.object_type = 'owner_device_auth'
              AND NOT EXISTS (SELECT 1 FROM spine_events a WHERE a.event_type IN ('consent.approved','request.rejected') AND a.object_id = s.object_id)`
        )
        .all();
      assert.deepEqual(undecided, []);

      // The one reader that lists approvals by app leaves the console out and shows the other app once.
      const today = new Date().toISOString().slice(0, 10);
      const history = (await readAppHistory(SUBJECT, { first: today, last: today, offset: 0 })) as { changes: { client_id: string; change: string }[] };
      assert.deepEqual(
        history.changes.map((change) => [change.client_id, change.change]),
        [["pdpp_cli", "allowed"]]
      );
    } finally {
      await stop(server);
    }
  })
);

/** What the owner sees in Home and Approvals as waiting for a decision. */
async function pendingRequestClientIds(): Promise<string[]> {
  return (await listPendingApprovals(scopeFor("owner_local"), true)).map((approval) => approval.client_id ?? "");
}

const forcedFault = (stage: string) => () => {
  throw Object.assign(new Error(`forced ${stage}`), { code: "forced_fault" });
};

test(
  "the console's sign-in leaves no request for the owner to see, and a failed one leaves none either",
  withDataDir(async (dataDir) => {
    const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"));
    try {
      const cookie = await desktopSignIn(asUrl, "This computer");
      const bearer = await mintLikeConsole(asUrl, cookie);
      assert.equal(await isActive(bearer), true);
      assert.deepEqual(await pendingRequestClientIds(), [], "a successful mint leaves nothing pending");

      // A mint that fails part way is rolled back with its request.
      setExpiry(bearer, 100 * DAY_SECONDS);
      const rowsBefore = rowCount("tokens");
      await assert.rejects(
        issueFirstPartyOwnerBearer(CONSOLE_CLIENT, scopeFor(SUBJECT), { faultHook: forcedFault("before_token_insert") }),
        { code: "forced_fault" }
      );
      assert.deepEqual(await pendingRequestClientIds(), [], "a failed mint leaves nothing pending");
      assert.equal(rowCount("tokens"), rowsBefore, "and issues no bearer");
      assert.equal(
        getDb().prepare("SELECT COUNT(*) AS n FROM owner_device_auth WHERE status != 'approved'").get<{ n: number }>()?.n,
        0,
        "and leaves no device request in any other state"
      );

      // Only the console, and only for a signed-in owner.
      const eventsBefore = rowCount("spine_events");
      const tokensBefore = rowCount("tokens");
      for (const body of [
        { client_id: "pdpp_cli" },
        { client_id: RUNTIME_CLIENT },
        { client_id: CONSOLE_CLIENT, scope: "admin" },
        { client_id: CONSOLE_CLIENT, subject_id: "owner_someone_else" },
      ]) {
        const refused = await fetch(`${asUrl}/oauth/owner_bearer`, {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json", Cookie: cookie },
          method: "POST",
        });
        assert.equal(refused.status, 400, JSON.stringify(body));
      }
      assert.equal(rowCount("tokens"), tokensBefore, "a refused call issues no bearer");
      assert.equal(rowCount("spine_events"), eventsBefore, "and records no event");
      const anonymous = await fetch(`${asUrl}/oauth/owner_bearer`, {
        body: JSON.stringify({ client_id: CONSOLE_CLIENT }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(anonymous.status, 401);
      assert.deepEqual(await pendingRequestClientIds(), []);

      // The check sees what it is for: the device flow does leave a request waiting.
      await initiateOwnerDeviceAuthorization(CONSOLE_CLIENT);
      assert.deepEqual(await pendingRequestClientIds(), [CONSOLE_CLIENT]);
    } finally {
      await stop(server);
    }
  })
);

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

if (POSTGRES_URL) {
  test(
    "Postgres: authenticated introspection requires a Console session binding and preserves other credential families",
    withDataDir(async (dataDir) => {
      await withTemporaryPostgresDatabase(
        {
          closeConnections: closePostgresStorage,
          connectionString: POSTGRES_URL,
          databaseName: `pdpp_console_binding_${process.pid}`,
        },
        async (databaseUrl) => {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"), databaseUrl);
          try {
            await assertAuthenticatedConsoleBindingBoundary(asUrl, server, true);
          } finally {
            await stop(server);
          }
        }
      );
    })
  );

  test(
    "Postgres: local-open upgrade ends a Console bearer the server did not make for itself",
    withDataDir(async (dataDir) => {
      await withTemporaryPostgresDatabase(
        {
          closeConnections: closePostgresStorage,
          connectionString: POSTGRES_URL,
          databaseName: `pdpp_console_open_local_upgrade_${process.pid}`,
        },
        async (databaseUrl) => {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          let oldConsole: string;
          try {
            oldConsole = await issueOwnerToken(SUBJECT, { clientId: CONSOLE_CLIENT });
            assert.equal(await ownerSessionHash(oldConsole, true), null);
            await postgresQuery("DROP INDEX idx_pg_tokens_live_owner_session");
            await postgresQuery("ALTER TABLE tokens DROP COLUMN owner_session_id_hash");
          } finally {
            await closePostgresStorage();
          }

          const upgraded = await start(join(dataDir, "pdpp.sqlite"), databaseUrl, "");
          try {
            assert.equal((await introspectFromServer(upgraded.asUrl, oldConsole)).active, false);
          } finally {
            await stop(upgraded.server);
          }
        }
      );
    })
  );

  test(
    "Postgres: console bearers follow their own session and authenticated upgrade rejects historical unbound bearers",
    withDataDir(async (dataDir) => {
      await withTemporaryPostgresDatabase(
        {
          closeConnections: closePostgresStorage,
          connectionString: POSTGRES_URL,
          databaseName: `pdpp_owner_bearer_session_${process.pid}`,
        },
        async (databaseUrl) => {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          let oldConsole: string;
          let runtimeBearer: string;
          try {
            oldConsole = await issueOwnerToken(SUBJECT, { clientId: CONSOLE_CLIENT });
            runtimeBearer = await issueOwnerToken(SUBJECT, { clientId: RUNTIME_CLIENT });
            // As the runtime's own mint marks it; a bearer without the mark ends at the start.
            await postgresQuery("UPDATE tokens SET internal_owner_bearer = TRUE WHERE token_id = $1", [
              accessTokenIdOf(runtimeBearer),
            ]);
            await postgresQuery("DROP INDEX idx_pg_tokens_live_owner_session");
            await postgresQuery("ALTER TABLE tokens DROP COLUMN owner_session_id_hash");
          } finally {
            await closePostgresStorage();
          }
          const { server, asUrl } = await start(join(dataDir, "pdpp.sqlite"), databaseUrl);
          try {
            assert.equal((await introspectFromServer(asUrl, oldConsole)).active, false);
            assert.equal(await isActive(runtimeBearer), true);
            const firstCookie = await desktopSignIn(asUrl, "First session");
            const secondCookie = await desktopSignIn(asUrl, "Second session");
            const [firstBearer, concurrentBearer] = await Promise.all([
              mintLikeConsole(asUrl, firstCookie),
              mintLikeConsole(asUrl, firstCookie),
            ]);
            const secondBearer = await mintLikeConsole(asUrl, secondCookie);
            assert.notEqual(firstBearer, secondBearer);
            assert.equal(concurrentBearer, firstBearer);
            assert.equal(await mintLikeConsole(asUrl, firstCookie), firstBearer);
            assert.equal(await isActive(firstBearer), true);
            assert.equal(await isActive(secondBearer), true);

            const publicId = `tok_${createHash("sha256").update(firstBearer).digest("base64url")}`;
            const sessionCheck = (cookie: string) => fetch(`${asUrl}/owner/session`, {
              headers: { Cookie: cookie, [OWNER_BEARER_CACHE_ID_HEADER]: publicId },
            });
            const matching = await sessionCheck(firstCookie);
            assert.equal(matching.status, 204);
            assert.equal(matching.headers.get(OWNER_BEARER_CACHE_ID_HEADER), publicId);
            const other = await sessionCheck(secondCookie);
            assert.equal(other.status, 204);
            assert.equal(other.headers.get(OWNER_BEARER_CACHE_ID_HEADER), null);
            await post(`${asUrl}/owner/bearers/${publicId}/revoke`, firstCookie, {});
            const afterRevoke = await sessionCheck(firstCookie);
            assert.equal(afterRevoke.status, 204);
            assert.equal(afterRevoke.headers.get(OWNER_BEARER_CACHE_ID_HEADER), null);
            const renewed = await mintLikeConsole(asUrl, firstCookie);
            assert.notEqual(renewed, firstBearer);
            assert.equal(await mintLikeConsole(asUrl, secondCookie), secondBearer);

            await post(`${asUrl}/owner/logout`, firstCookie, {});
            assert.equal(await isActive(firstBearer), false);
            assert.equal(await isActive(renewed), false);
            assert.equal(await isActive(secondBearer), true);
            assert.equal(await isActive(runtimeBearer), true);

            const expired = await postgresQuery(
              "UPDATE owner_sessions SET expires_at = $1 WHERE subject_id = $2 AND revoked_at IS NULL",
              [nowSeconds() - 1, SUBJECT]
            );
            assert.equal(expired.rowCount, 1);
            assert.equal(await sessionStatus(asUrl, secondCookie), 401);
            assert.equal(await isActive(secondBearer), false);
            assert.equal(await isActive(runtimeBearer), true);

            const raceCookie = await desktopSignIn(asUrl, "Session for the issuance fence");
            const [raceSession] = await getOwnerSessionStore().listSessions(SUBJECT, nowSeconds());
            assert.ok(raceSession);
            let reportBeforeInsert!: () => void;
            let finishInsert!: () => void;
            const beforeInsert = new Promise<void>((resolve) => { reportBeforeInsert = resolve; });
            const insertAllowed = new Promise<void>((resolve) => { finishInsert = resolve; });
            const authorizationFence = { sessionIdHash: raceSession.idHash };
            await assert.rejects(issueFirstPartyOwnerBearer(CONSOLE_CLIENT, scopeFor("owner_other"), { authorizationFence }), {
              code: "approval_conflict",
            });
            const mint = issueFirstPartyOwnerBearer(CONSOLE_CLIENT, scopeFor(SUBJECT), {
              authorizationFence,
              faultHook: async (stage) => {
                if (stage !== "before_token_insert") return;
                reportBeforeInsert();
                await insertAllowed;
              },
            });
            try {
              await Promise.race([
                beforeInsert,
                mint.then(() => { throw new Error("mint did not reach the insertion boundary"); }),
              ]);
              await assert.rejects(
                postgresQuery("SELECT id_hash FROM owner_sessions WHERE id_hash = $1 FOR UPDATE NOWAIT", [raceSession.idHash]),
                { code: "55P03" },
                "logout cannot update the issuing session while mint holds its row lock"
              );
            } finally {
              finishInsert();
              await mint;
            }
            const racingBearer = (await mint).access_token;
            assert.ok(typeof racingBearer === "string");
            assert.equal(await isActive(racingBearer), true);
            await post(`${asUrl}/owner/logout`, raceCookie, {});
            await assert.rejects(issueFirstPartyOwnerBearer(CONSOLE_CLIENT, scopeFor(SUBJECT), { authorizationFence }), {
              code: "approval_conflict",
            });
            assert.equal(await isActive(racingBearer), false);
            assert.equal(await isActive(runtimeBearer), true);
          } finally {
            await stop(server);
          }
        }
      );
    })
  );

  test("Postgres: approvals reuse the live product bearer", async () => {
    await initPostgresStorage({
      backend: "postgres",
      databaseUrl: POSTGRES_URL,
    });
    try {
      await seedPreRegisteredClients(
        DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS.map((client) => ({
          ...client,
          metadata: { ...client.metadata },
        }))
      );
      const approveOwnerDevice = async (clientId: string) => {
        const device = await initiateOwnerDeviceAuthorization(clientId);
        return (await approveOwnerDeviceAuthorization(device.user_code, scopeFor(SUBJECT))).access_token as string;
      };

      const othersBearer = await issueOwnerToken("owner_other", { clientId: CONSOLE_CLIENT });
      const consoleBearer = await approveOwnerDevice(CONSOLE_CLIENT);
      assert.notEqual(consoleBearer, othersBearer, "another subject's bearer is not returned");
      assert.equal((await introspect(othersBearer)).subject_id, "owner_other");
      assert.equal(await approveOwnerDevice(CONSOLE_CLIENT), consoleBearer, "the console reuses its bearer");
      assert.deepEqual(
        (
          await postgresQuery<{ reused: boolean | null }>(
            `SELECT (data_json->>'reused')::boolean AS reused FROM spine_events
              WHERE event_type = 'consent.approved' AND client_id = $1 ORDER BY event_seq`,
            [CONSOLE_CLIENT]
          )
        ).rows.map((row) => row.reused ?? false),
        [false, true],
        "consent.approved marks the approval that reused a bearer"
      );
      await revokeInSettings(consoleBearer);
      const afterRevoke = await approveOwnerDevice(CONSOLE_CLIENT);
      assert.notEqual(afterRevoke, consoleBearer, "a revoked bearer is not reused");
      assert.equal(await isActive(afterRevoke), true);
      await postgresQuery("UPDATE tokens SET expires_at = $1 WHERE token_id = $2", [
        new Date(Date.now() + 100 * DAY_SECONDS * 1000).toISOString(),
        accessTokenIdOf(afterRevoke),
      ]);
      const device = await initiateOwnerDeviceAuthorization(CONSOLE_CLIENT);
      const fresh = await approveOwnerDeviceAuthorization(device.user_code, scopeFor(SUBJECT));
      assert.notEqual(fresh.access_token, afterRevoke, "a bearer below half its lifetime is not reused");
      assert.equal(fresh.expires_in, 365 * DAY_SECONDS);
      const runtime = await approveOwnerDevice(RUNTIME_CLIENT);
      assert.equal(await approveOwnerDevice(RUNTIME_CLIENT), runtime, "runs reuse one bearer");
      const cli = await approveOwnerDevice("pdpp_cli");
      assert.notEqual(await approveOwnerDevice("pdpp_cli"), cli, "other clients still get a new bearer");
    } finally {
      await closePostgresStorage();
    }
  });

  test("Postgres: the console's sign-in is never a pending request, even mid-mint or failed", async () => {
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    try {
      await seedPreRegisteredClients(
        DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS.map((client) => ({ ...client, metadata: { ...client.metadata } }))
      );
      // A subject with no live bearer, so the mint inserts one (a reused bearer skips the hook).
      const MINTER = "owner_mint_window";
      // The hook runs inside the mint's transaction, after the request row is
      // written and before the bearer is: what Home would read in that window.
      let seenMidMint: string[] | null = null;
      const bearer = (
        await issueFirstPartyOwnerBearer(CONSOLE_CLIENT, scopeFor(MINTER), {
          faultHook: async (stage) => {
            if (stage === "before_token_insert") seenMidMint = await pendingRequestClientIds();
          },
        })
      ).access_token as string;
      assert.deepEqual(seenMidMint, [], "mid-mint, no request is pending");
      assert.equal(await isActive(bearer), true);
      assert.deepEqual(await pendingRequestClientIds(), []);

      assert.equal(await getOwnerSessionStore().revokeOwnerBearer(MINTER, `tok_${createHash("sha256").update(bearer).digest("base64url")}`, nowSeconds()), true);
      await assert.rejects(
        issueFirstPartyOwnerBearer(CONSOLE_CLIENT, scopeFor(MINTER), {
          faultHook: (stage) => {
            if (stage === "after_token_insert") throw Object.assign(new Error("forced"), { code: "forced_fault" });
          },
        }),
        { code: "forced_fault" }
      );
      assert.deepEqual(await pendingRequestClientIds(), [], "a failed mint leaves nothing pending");
      assert.equal(
        (
          await postgresQuery<{ n: string }>(
            "SELECT COUNT(*)::text AS n FROM owner_device_auth WHERE client_id = $1 AND status != 'approved'",
            [CONSOLE_CLIENT]
          )
        ).rows[0]?.n,
        "0"
      );
    } finally {
      await closePostgresStorage();
    }
  });
} else {
  test(
    "Postgres: approvals reuse the live product bearer (skipped: PDPP_TEST_POSTGRES_URL unset)",
    { skip: true },
    () => undefined
  );
}
