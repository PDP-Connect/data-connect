// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The server stores no access token a client could present (PDPP Core section 7, "Storage").
 *
 * Every scenario runs against real SQLite and, when configured, real PostgreSQL.
 */

import assert from "node:assert/strict";

import { accessTokenIdOf, deriveTokenAuditId, digestOfAccessTokenId } from "../lib/access-token-id.ts";
import {
  consumeConsentExchangeCode,
  createConsentExchangeCode,
  exchangeOAuthAuthorizationCode,
  exchangeOAuthRefreshToken,
  issueOAuthAuthorizationCodeForDeviceCode,
  issueOwnerToken,
  revokeGrant,
} from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { closePostgresStorage, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import {
  accessTokenFor,
  forgetHeldAccessTokensForTests,
  storedAccessTokenId,
} from "../server/stores/access-token-store.ts";
import { lookupGrantLifecycleByCredentialDigest } from "../server/stores/grant-lifecycle-storage.ts";
import { upgradeHistoryTokenNames } from "../server/stores/history-token-upgrade-store.ts";
import { revokePresentedToken } from "../server/stores/token-revocation.ts";
import {
  approveAndStageOAuthRequest,
  approveReviewedConsent,
  closeStorage,
  isActive,
  OAUTH_CLIENT_ID,
  OAUTH_REDIRECT_URI,
  openStorage,
  rows,
  type StorageSpec,
} from "./helpers/auth-kill-fixture.ts";
import { createScenario, packageWithRefreshToken } from "./helpers/auth-kill-scenarios.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

const scenario = createScenario({
  postgres: POSTGRES_URL
    ? (databaseName, run) =>
        withTemporaryPostgresDatabase(
          {
            closeConnections: closePostgresStorage,
            connectionString: POSTGRES_URL,
            databaseName,
          },
          run,
        )
    : null,
});

async function tableNames(spec: StorageSpec): Promise<string[]> {
  const listed =
    spec.backend === "postgres"
      ? (
          await postgresQuery<{ name: string }>(
            "SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename",
          )
        ).rows
      : getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all<{ name: string }>();
  return listed.map(({ name }) => name);
}

/** Every row of every table as text. */
async function everythingStored(spec: StorageSpec): Promise<Map<string, string>> {
  const stored = new Map<string, string>();
  for (const table of await tableNames(spec)) {
    const content = await rows(spec, `SELECT * FROM "${table}"`);
    stored.set(
      table,
      content
        .map((row) => JSON.stringify(row))
        .sort()
        .join("\n"),
    );
  }
  return stored;
}

async function assertStoredNowhere(spec: StorageSpec, tokens: Readonly<Record<string, string>>): Promise<void> {
  for (const [table, content] of await everythingStored(spec)) {
    for (const [name, token] of Object.entries(tokens)) {
      assert.ok(!content.includes(token), `${table} must not hold the ${name}`);
    }
  }
}

interface Issued {
  readonly exchanged: string;
  readonly grantId: string;
  readonly owner: string;
  readonly packageMember: string;
  readonly packageToken: string;
  readonly refreshed: string;
  readonly refreshToken: string;
}

/** One token from every way this server issues them. */
async function issueByEveryRoute(spec: StorageSpec): Promise<Issued> {
  const approved = await approveAndStageOAuthRequest(spec);
  const delivery = await issueOAuthAuthorizationCodeForDeviceCode(approved.deviceCode, {
    grantId: approved.grantId,
    token: approved.token,
  });
  const exchanged = await exchangeOAuthAuthorizationCode({
    clientId: OAUTH_CLIENT_ID,
    code: delivery?.code,
    codeVerifier: approved.pkce.verifier,
    redirectUri: OAUTH_REDIRECT_URI,
  });
  const refreshed = await exchangeOAuthRefreshToken({
    clientId: OAUTH_CLIENT_ID,
    refreshToken: exchanged.refresh_token,
  });
  const created = await packageWithRefreshToken(spec);
  return {
    exchanged: exchanged.access_token as string,
    grantId: approved.grantId,
    owner: await issueOwnerToken("owner_local"),
    packageMember: created.childTokens[0] as string,
    packageToken: created.packageToken,
    refreshed: refreshed.access_token as string,
    refreshToken: refreshed.refresh_token as string,
  };
}

const tokensOf = (issued: Issued): Record<string, string> =>
  Object.fromEntries(Object.entries(issued).filter(([name]) => name !== "grantId" && name !== "refreshToken"));

scenario("no table holds a token this server issued, and its stored id is no token", async (spec) => {
  const issued = await issueByEveryRoute(spec);
  await assertStoredNowhere(spec, {
    ...tokensOf(issued),
    "refresh token": issued.refreshToken,
  });
  for (const [name, token] of Object.entries(tokensOf(issued))) {
    assert.equal(await isActive(token), true, `${name} works`);
    assert.equal(await isActive(accessTokenIdOf(token)), false, `the stored id of ${name} is refused`);
    assert.equal(
      await lookupGrantLifecycleByCredentialDigest(digestOfAccessTokenId(accessTokenIdOf(accessTokenIdOf(token)))),
      undefined,
      `the stored id of ${name} identifies no grant`,
    );
  }
});

scenario("a token delivered again after a restart is a second token with the same life", async (spec) => {
  const approved = await approveReviewedConsent(spec);
  const tokenId = accessTokenIdOf(approved.token);
  assert.equal(await accessTokenFor(tokenId), approved.token, "the process that made the token delivers that token");

  forgetHeldAccessTokensForTests();
  const again = await accessTokenFor(tokenId);
  assert.notEqual(again, approved.token);
  assert.equal(await accessTokenFor(tokenId), again, "one restart adds one token, however often it is delivered");
  await assertStoredNowhere(spec, { first: approved.token, second: again });
  for (const token of [approved.token, again]) {
    assert.equal(await isActive(token), true);
  }

  // A consent code made for the second token hands out a token for the same grant.
  const code = await createConsentExchangeCode({
    grant: approved.grant,
    grantId: approved.grantId,
    token: again,
  });
  const redeemed = await consumeConsentExchangeCode(code);
  assert.ok(redeemed.ok);
  assert.equal(redeemed.grantId, approved.grantId);

  await revokeGrant(approved.grantId);
  for (const token of [approved.token, again]) {
    assert.equal(await isActive(token), false, "ending the grant ends both tokens");
  }
  for (const token of [approved.token, again]) {
    const lifecycle = await lookupGrantLifecycleByCredentialDigest(
      digestOfAccessTokenId(await storedAccessTokenId(token)),
    );
    assert.deepEqual(
      lifecycle?.grants.map(({ grantId }) => grantId),
      [approved.grantId],
      "both still identify the grant",
    );
  }
});

scenario("an app that ends its second token ends the first one too", async () => {
  const token = await issueOwnerToken("owner_local", {
    clientId: OAUTH_CLIENT_ID,
  });
  forgetHeldAccessTokensForTests();
  const again = await accessTokenFor(accessTokenIdOf(token));
  assert.equal(await isActive(again), true);
  const result = await revokePresentedToken({ clientId: OAUTH_CLIENT_ID, token: again }, Date.now(), {
    authenticateConfidentialClient: () => Promise.resolve(null),
    clientMustAuthenticate: () => Promise.resolve(false),
    onGrantEnded: () => Promise.resolve(),
    warn: () => undefined,
  });
  assert.equal(result.status, 200);
  assert.equal(await isActive(token), false);
  assert.equal(await isActive(again), false);
});

scenario("an app that ends its access and passes on the owner's answer to keep the data has that answer saved for every permission", async (spec) => {
  const pkg = await packageWithRefreshToken(spec);
  const result = await revokePresentedToken(
    { clientId: OAUTH_CLIENT_ID, disposition: { kind: "keep" }, token: pkg.refreshToken },
    Date.now(),
    {
      authenticateConfidentialClient: () => Promise.resolve(null),
      clientMustAuthenticate: () => Promise.resolve(false),
      onGrantEnded: () => Promise.resolve(),
      warn: () => undefined,
    },
  );
  assert.equal(result.status, 200);
  const saved = await rows<{ grant_id: string; owner_kept_at: string | null }>(spec, "SELECT grant_id, owner_kept_at FROM pdpp_lifecycle_grants");
  assert.equal(saved.length, 3);
  assert.ok(saved.every((row) => row.owner_kept_at !== null));
});

const TOKEN_COLUMNS = [
  ["tokens", "token_id"],
  ["consent_exchange_codes", "token_id"],
  ["pending_consents", "token_id"],
  ["owner_device_auth", "token_id"],
  ["oauth_authorization_codes", "token_id"],
  ["grant_package_members", "token_id"],
  ["agent_connect_attempts", "token"],
] as const;

/** Put the tokens themselves back where the ids are, as older versions stored them. */
async function storeAsOlderVersionsDid(spec: StorageSpec, tokens: readonly string[]): Promise<void> {
  if (spec.backend === "postgres") {
    await withPostgresTransaction(async (client) => {
      for (const token of tokens) {
        const updates = TOKEN_COLUMNS.map(
          ([table, column]) => `u_${table} AS (UPDATE ${table} SET ${column} = $1 WHERE ${column} = $2)`,
        );
        await client.query(`WITH ${updates.join(", ")} SELECT 1`, [token, accessTokenIdOf(token)]);
      }
    });
    return;
  }
  const db = getDb();
  db.transaction(() => {
    db.exec("PRAGMA defer_foreign_keys = ON");
    for (const [table, column] of TOKEN_COLUMNS) {
      const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`);
      for (const token of tokens) {
        update.run(token, accessTokenIdOf(token));
      }
    }
  })();
}

scenario("an upgrade replaces the tokens older versions stored, and every one keeps working", async (spec) => {
  const issued = await issueByEveryRoute(spec);
  const consent = await approveReviewedConsent(spec);
  const code = await createConsentExchangeCode({
    grant: consent.grant,
    grantId: consent.grantId,
    token: consent.token,
  });
  const tokens = { ...tokensOf(issued), consent: consent.token };
  const attempt = "attempt_older_version";
  await rows(
    spec,
    `INSERT INTO agent_connect_attempts(
       id, request_uri, polling_code_hash, status, approval_url, token_url, interval_seconds, created_at, expires_at_ms, token, response_json
     ) VALUES(?, ?, 'hash', 'approved', 'https://as.example/approve', 'https://as.example/token', 2, ?, ?, ?, ?) RETURNING id`,
    [
      attempt,
      "urn:pdpp:pending-consent:older",
      new Date().toISOString(),
      Date.now() + 60_000,
      accessTokenIdOf(consent.token),
      JSON.stringify({
        access_token: consent.token,
        grant_id: consent.grantId,
        token_type: "Bearer",
      }),
    ],
  );
  await storeAsOlderVersionsDid(spec, Object.values(tokens));
  const auditId = deriveTokenAuditId(issued.owner);
  await rows(spec, "UPDATE spine_events SET token_id = ?, object_id = ? WHERE token_id = ? RETURNING event_id", [
    issued.owner,
    issued.owner,
    auditId,
  ]);
  const before = await everythingStored(spec);
  for (const [name, token] of Object.entries(tokens)) {
    assert.ok(before.get("tokens")?.includes(token), `premise: ${name} is stored as it is`);
  }

  await closeStorage(spec);
  await openStorage(spec);
  forgetHeldAccessTokensForTests();
  await upgradeHistoryTokenNames({
    log: { info: () => undefined, warn: () => undefined },
    signal: new AbortController().signal,
  });

  await assertStoredNowhere(spec, tokens);
  for (const [name, token] of Object.entries(tokens)) {
    assert.equal(await isActive(token), true, `${name} keeps working`);
  }
  const events = await rows(spec, "SELECT event_id FROM spine_events WHERE token_id = ? AND object_id = ?", [
    auditId,
    auditId,
  ]);
  assert.equal(events.length, 1, "an old history event gets the audit id newer events use");
  const [reply] = await rows<{ response_json: string }>(
    spec,
    "SELECT response_json FROM agent_connect_attempts WHERE id = ?",
    [attempt],
  );
  assert.deepEqual(JSON.parse(reply?.response_json ?? "null"), {
    grant_id: consent.grantId,
    token_type: "Bearer",
  });
  const redeemed = await consumeConsentExchangeCode(code);
  assert.ok(redeemed.ok, "a code made before the upgrade still redeems");
  assert.equal(await isActive(redeemed.token as string), true);

  const upgraded = await everythingStored(spec);
  await closeStorage(spec);
  await openStorage(spec);
  for (const table of ["access_token_aliases", ...TOKEN_COLUMNS.map(([name]) => name)]) {
    assert.equal(
      (await everythingStored(spec)).get(table),
      upgraded.get(table),
      `a second start leaves ${table} alone`,
    );
  }
});

scenario("a token's audit id is the same from the token and from its stored id", async (spec) => {
  const token = await issueOwnerToken("owner_local");
  assert.equal(deriveTokenAuditId(accessTokenIdOf(token)), deriveTokenAuditId(token));
  const events = await rows(spec, "SELECT event_id FROM spine_events WHERE token_id = ?", [deriveTokenAuditId(token)]);
  assert.equal(events.length, 1, "the event of its creation names it");
});
