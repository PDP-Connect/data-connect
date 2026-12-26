// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: hosted-flow assertions keep semantic patterns beside the assertion.
// biome-ignore-all lint/suspicious/useAwait: async helper wrappers preserve the existing test API and call-site behavior.

import { accessTokenIdOf } from "../lib/access-token-id.ts";
import { accessTokenFor } from "../server/stores/access-token-store.ts";
import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "./helpers/sqlite-driver.ts";
import { getGrantPackageAccess, revokeGrant, revokeGrantPackage } from "../server/auth.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { encodeHostedMcpSelection } from "../server/hosted-mcp-selection.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import {
  closeServer,
  completeMultiSourcePackageFlow,
  completeOauthCodeFlow,
  errorOf,
  fetchJson,
  fetchPickerConsentModel,
  introspectAccessToken,
  mustExist,
  pickerConsentAcceptBody,
  pkceChallenge,
  postMcpJson,
  postMcpWithHostHeader,
  postPickerConsentChallenge,
  prepareOauthCodeFlow,
  registerAuthCodeClient,
  registerAuthorizedGithub,
  registerAuthorizedSpotify,
  registerGithub,
  registerSpotify,
  resultOf,
  schemaStreamRows,
  seedDefaultHostedInstance,
  startOpenTestServer,
  startPickerConsentChallenge,
  stringField,
  structuredContentData,
  type GrantPackageAccess,
} from "./hosted-mcp-oauth.fixture.ts";

interface SchemaPackageSource extends Record<string, unknown> {
  connector_id: string;
  grant_id: string;
}

interface SchemaPackageMetadata extends Record<string, unknown> {
  grant_package: unknown;
  member_count: number;
  sources: SchemaPackageSource[];
}

function schemaPackageMetadata(schemaBody: Record<string, unknown>): SchemaPackageMetadata | null {
  const data = (schemaBody.data ?? schemaBody) as Record<string, unknown>;
  return (data.package as SchemaPackageMetadata | undefined) ?? null;
}

test("hosted MCP OAuth code flow issues a scoped client token usable at /mcp", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const {
      accessToken,
      expiresIn,
      refreshToken: maybeRefreshToken,
      grantId: maybeGrantId,
      code,
    } = await completeOauthCodeFlow({
      asUrl,
      client,
      manifest,
    });
    const refreshToken = mustExist(maybeRefreshToken, "authorization code flow must issue a refresh token");
    const grantId = mustExist(maybeGrantId, "authorization code flow must issue a grant id");
    assert.equal(refreshToken.startsWith("rt_"), true);
    assert.ok(expiresIn !== null && expiresIn > 0 && expiresIn <= 600, "code access token reports its short lifetime");

    const reused = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: randomBytes(32).toString("base64url"),
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(reused.status, 400);
    assert.equal(reused.body.error, "invalid_grant");

    const refreshed = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.token_type, "Bearer");
    assert.equal(Number.isInteger(refreshed.body.expires_in), true);
    assert.ok((refreshed.body.expires_in as number) > 0);
    assert.ok((refreshed.body.expires_in as number) <= 600);
    assert.notEqual(refreshed.body.refresh_token, refreshToken);
    assert.equal(refreshed.body.grant_id, grantId);
    assert.ok(refreshed.body.access_token);
    assert.notEqual(refreshed.body.access_token, accessToken);
    const refreshedAccessToken = stringField(refreshed.body, "access_token");
    const rotatedRefreshToken = stringField(refreshed.body, "refresh_token");

    const wrongClient = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: "cli_wrong",
        grant_type: "refresh_token",
        refresh_token: rotatedRefreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(wrongClient.status, 400);
    assert.equal(wrongClient.body.error, "invalid_grant");

    const initialize = await postMcpJson(rsUrl, accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "hosted-test", version: "0.0.0" },
        protocolVersion: "2025-06-18",
      },
    });
    assert.equal(initialize.status, 200, JSON.stringify(initialize.body));
    const initializeServerInfo = resultOf(initialize).serverInfo as Record<string, unknown>;
    assert.equal(initializeServerInfo.name, "pdpp-reference-mcp");
    assert.deepEqual(initializeServerInfo.icons, [
      { mimeType: "image/svg+xml", sizes: ["any"], src: `${rsUrl}/icon` },
      { mimeType: "image/png", sizes: ["180x180"], src: `${rsUrl}/apple-icon` },
    ]);
    assert.equal(initialize.resp.headers.get("link"), `<${rsUrl}/icon>; rel="icon"; type="image/svg+xml"`);

    const tools = await postMcpJson(rsUrl, accessToken, {
      id: 2,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });
    assert.equal(tools.status, 200);
    const toolList = resultOf(tools).tools as Array<{ name: string }>;
    const toolNames = toolList.map((tool) => tool.name).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(toolNames, ["aggregate", "fetch", "query_records", "read_record_field", "schema", "search"]);
    assert.equal(toolNames.includes("list_streams"), false);
    assert.equal(toolNames.includes("fetch_blob"), false);
    assert.equal(
      toolNames.some((name) => name.includes("event_subscription")),
      false
    );
    const refreshedTools = await postMcpJson(rsUrl, refreshedAccessToken, {
      id: 22,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });
    assert.equal(refreshedTools.status, 200);

    const schema = await postMcpJson(rsUrl, accessToken, {
      id: 3,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: {}, name: "schema" },
    });
    assert.equal(schema.status, 200);
    assert.equal(resultOf(schema).isError, undefined);

    const untrustedHost = await postMcpWithHostHeader({
      host: "attacker.example",
      message: {
        id: 4,
        jsonrpc: "2.0",
        method: "tools/list",
        params: {},
      },
      rsPort: server.rsPort,
      token: accessToken,
    });
    assert.equal(untrustedHost.status, 421);

    await revokeGrant(grantId, { request_id: "hosted-mcp-refresh-test" });
    const afterRevoke = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: rotatedRefreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(afterRevoke.status, 400);
    assert.equal(afterRevoke.body.error, "invalid_grant");

    const replayFlow = await completeOauthCodeFlow({ asUrl, client, manifest });
    const replayedRefreshToken = mustExist(replayFlow.refreshToken, "replay flow must issue a refresh token");
    const firstRotation = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: replayedRefreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(firstRotation.status, 200);
    const successorRefreshToken = stringField(firstRotation.body, "refresh_token");
    assert.notEqual(successorRefreshToken, replayedRefreshToken);

    const replayed = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: replayedRefreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(replayed.status, 400);
    assert.equal(replayed.body.error, "invalid_grant");
    assert.equal(replayed.body.fresh_authorization_required, true);

    const replayFamilyId = (
      getDb()
        .prepare("SELECT family_id FROM oauth_refresh_tokens WHERE refresh_token_hash = ?")
        .get(createHash("sha256").update(replayedRefreshToken).digest("base64url")) as { family_id: string }
    ).family_id;
    const replayFamilyBearers = getDb()
      .prepare(
        `SELECT token_id, expires_at, revoked
           FROM tokens
          WHERE refresh_family_id = ?
          ORDER BY created_at, token_id`
      )
      .all(replayFamilyId) as Array<{ expires_at: string; revoked: number; token_id: string }>;
    assert.equal(replayFamilyBearers.length, 2, "the initial and attacker-minted bearer are linked to the family");
    for (const bearer of replayFamilyBearers) {
      assert.equal(bearer.revoked, 1, "replay revokes every family-linked bearer row");
      const lifetimeSeconds = (Date.parse(bearer.expires_at) - Date.now()) / 1000;
      assert.ok(lifetimeSeconds > 0 && lifetimeSeconds <= 600, "every family bearer has a short token-specific expiry");
      // biome-ignore lint/performance/noAwaitInLoops: The attacker-first oracle introspects every family bearer.
      assert.equal((await introspectAccessToken(asUrl, await accessTokenFor(bearer.token_id))).active, false);
    }

    const successorAfterReplay = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: successorRefreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(successorAfterReplay.status, 400);
    assert.equal(successorAfterReplay.body.error, "invalid_grant");

    const concurrentFlow = await completeOauthCodeFlow({ asUrl, client, manifest });
    const concurrentRefreshToken = mustExist(
      concurrentFlow.refreshToken,
      "SQLite concurrency flow must issue a refresh token"
    );
    const exchangeConcurrently = () =>
      fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: client.client_id,
          grant_type: "refresh_token",
          refresh_token: concurrentRefreshToken,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    const concurrentResults = await Promise.all([exchangeConcurrently(), exchangeConcurrently()]);
    assert.deepEqual(concurrentResults.map(({ status }) => status).sort(), [200, 400]);
    const concurrentFailure = concurrentResults.find(({ status }) => status === 400);
    assert.equal(concurrentFailure?.body.error, "invalid_grant");
    assert.equal(concurrentFailure?.body.fresh_authorization_required, true);
    const familyRows = getDb()
      .prepare(
        `SELECT generation, status
           FROM oauth_refresh_tokens
          WHERE family_id = (
            SELECT family_id FROM oauth_refresh_tokens WHERE refresh_token_hash = ?
          )
          ORDER BY generation`
      )
      .all(createHash("sha256").update(concurrentRefreshToken).digest("base64url")) as Array<{
      generation: number;
      status: string;
    }>;
    assert.deepEqual(familyRows, [
      { generation: 0, status: "revoked" },
      { generation: 1, status: "revoked" },
    ]);
  } finally {
    await closeServer(server);
  }
});

test("OAuth token lifetime and refresh eligibility follow the persisted grant contract", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);

    const noRefreshClient = await registerAuthCodeClient(asUrl, { refreshToken: false });
    const continuous = await completeOauthCodeFlow({ asUrl, client: noRefreshClient, manifest });
    assert.equal(continuous.refreshToken, null);
    const year = 365 * 86_400;
    assert.ok(continuous.expiresIn !== null && continuous.expiresIn > year - 600 && continuous.expiresIn <= year, "a token that cannot be renewed ends after a year at the latest");
    const continuousIntrospection = await introspectAccessToken(asUrl, continuous.accessToken);
    assert.equal(continuousIntrospection.active, true);
    assert.equal(typeof continuousIntrospection.exp, "number");

    const refreshCapableClient = await registerAuthCodeClient(asUrl);
    const singleUse = await completeOauthCodeFlow({
      accessMode: "single_use",
      asUrl,
      client: refreshCapableClient,
      manifest,
    });
    assert.equal(singleUse.refreshToken, null, "single_use grants never issue refresh tokens");
    assert.ok(singleUse.expiresIn !== null && singleUse.expiresIn > 0, "single_use reports its actual token expiry");
    assert.ok(singleUse.expiresIn <= 24 * 60 * 60);
    const singleUseIntrospection = await introspectAccessToken(asUrl, singleUse.accessToken);
    assert.equal(typeof singleUseIntrospection.exp, "number");
  } finally {
    await closeServer(server);
  }
});

test("SQLite authorization-code failure rolls back consumption with initial refresh issuance", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const prepared = await prepareOauthCodeFlow({ asUrl, client, manifest });
    getDb().exec(`
      CREATE TRIGGER fail_initial_refresh_issuance
      BEFORE INSERT ON oauth_refresh_tokens
      BEGIN
        SELECT RAISE(ABORT, 'injected initial refresh failure');
      END
    `);
    const redeem = () =>
      fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: client.client_id,
          code: prepared.code,
          code_verifier: prepared.verifier,
          grant_type: "authorization_code",
          redirect_uri: "https://client.example/callback",
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });

    const failed = await redeem();
    assert.notEqual(failed.status, 200);
    const afterFailure = getDb()
      .prepare("SELECT status, consumed_at FROM oauth_authorization_codes WHERE code = ?")
      .get(prepared.code) as { consumed_at: string | null; status: string };
    assert.deepEqual(afterFailure, { consumed_at: null, status: "issued" });
    assert.equal(
      (getDb().prepare("SELECT COUNT(*) AS count FROM oauth_refresh_tokens").get() as { count: number }).count,
      0
    );

    getDb().exec("DROP TRIGGER fail_initial_refresh_issuance");
    const retried = await redeem();
    assert.equal(retried.status, 200);
    assert.equal(typeof retried.body.refresh_token, "string");
  } finally {
    await closeServer(server);
  }
});

test("pre-family SQLite refresh rows are rejected without reconstruction", async () => {
  const tempDirectory = mkdtempSync(join(tmpdir(), "pdpp-refresh-legacy-"));
  const dbPath = join(tempDirectory, "legacy.sqlite");
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE oauth_refresh_tokens (
      refresh_token_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      grant_id TEXT,
      package_id TEXT,
      subject_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT
    )
  `);
  legacy.close();

  const server = await startServer({
    asPort: 0,
    dbPath,
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const client = await registerAuthCodeClient(asUrl);
    const legacyRefreshToken = `rt_${randomBytes(32).toString("base64url")}`;
    const legacyHash = createHash("sha256").update(legacyRefreshToken).digest("base64url");
    getDb()
      .prepare(
        `INSERT INTO oauth_refresh_tokens(
           refresh_token_hash, client_id, grant_id, subject_id, status, created_at
         ) VALUES(?, ?, ?, ?, 'active', ?)`
      )
      .run(legacyHash, client.client_id, "grt_legacy", "owner_local", new Date().toISOString());

    const response = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: legacyRefreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "invalid_grant");
    const row = getDb()
      .prepare(
        `SELECT family_id, generation, parent_generation, status
           FROM oauth_refresh_tokens
          WHERE refresh_token_hash = ?`
      )
      .get(legacyHash) as Record<string, unknown>;
    assert.deepEqual(row, {
      family_id: null,
      generation: null,
      parent_generation: null,
      status: "active",
    });

    const failedIssuanceToken = `rt_${randomBytes(32).toString("base64url")}`;
    const failedIssuanceHash = createHash("sha256").update(failedIssuanceToken).digest("base64url");
    getDb()
      .prepare(
        `INSERT INTO oauth_refresh_tokens(
           refresh_token_hash, family_id, generation, parent_generation, client_id,
           grant_id, subject_id, status, created_at
         ) VALUES(?, ?, 0, NULL, ?, ?, ?, 'active', ?)`
      )
      .run(
        failedIssuanceHash,
        "rtf_failed_access_issuance",
        client.client_id,
        "grt_missing_for_fault_injection",
        "owner_local",
        new Date().toISOString()
      );
    const failedIssuance = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: failedIssuanceToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.notEqual(failedIssuance.status, 200);
    const failedFamilyRows = getDb()
      .prepare("SELECT status FROM oauth_refresh_tokens WHERE family_id = ?")
      .all("rtf_failed_access_issuance") as Array<{ status: string }>;
    assert.ok(failedFamilyRows.length >= 1);
    assert.equal(
      failedFamilyRows.every(({ status }) => status === "revoked"),
      true,
      "access-token issuance failure revokes every persisted refresh generation"
    );
  } finally {
    await closeServer(server);
    closeDb();
    rmSync(tempDirectory, { force: true, recursive: true });
  }
});

test("SQLite migration revokes unlinked legacy refresh families and their bound bearers", () => {
  const tempDirectory = mkdtempSync(join(tmpdir(), "pdpp-refresh-family-migration-"));
  const dbPath = join(tempDirectory, "legacy-family.sqlite");
  try {
    initDb(dbPath);
    getDb()
      .prepare(
        `INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind)
         VALUES('tok_legacy_family', 'grt_legacy_family', 'owner_local', 'client_legacy', 'client')`
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO oauth_refresh_tokens(
           refresh_token_hash, family_id, generation, client_id, grant_id,
           subject_id, status, created_at
         ) VALUES('hash_legacy_family', 'rtf_legacy_family', 0, 'client_legacy',
                  'grt_legacy_family', 'owner_local', 'active', ?)`
      )
      .run(new Date().toISOString());
    closeDb();

    initDb(dbPath);
    const refresh = getDb()
      .prepare("SELECT status, revoked_at FROM oauth_refresh_tokens WHERE family_id = 'rtf_legacy_family'")
      .get() as { revoked_at: string | null; status: string };
    const bearer = getDb()
      .prepare("SELECT refresh_family_id, revoked FROM tokens WHERE token_id = ?")
      .get(accessTokenIdOf("tok_legacy_family")) as { refresh_family_id: string | null; revoked: number };
    assert.equal(refresh.status, "revoked", "unlinked pre-migration family requires fresh authorization");
    assert.ok(refresh.revoked_at);
    assert.deepEqual(bearer, { refresh_family_id: null, revoked: 1 });
  } finally {
    closeDb();
    rmSync(tempDirectory, { force: true, recursive: true });
  }
});

test("SQLite refresh failure rolls back rotation and bearer issuance together", async () => {
  const tempDirectory = mkdtempSync(join(tmpdir(), "pdpp-refresh-fail-closed-"));
  const dbPath = join(tempDirectory, "refresh.sqlite");
  const server = await startServer({
    asPort: 0,
    dbPath,
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    await seedDefaultHostedInstance(manifest);
    const client = await registerAuthCodeClient(asUrl);
    const issued = await completeOauthCodeFlow({ asUrl, client, manifest });
    const refreshToken = mustExist(issued.refreshToken, "fault flow must issue a refresh token");
    const grantId = mustExist(issued.grantId, "fault flow must issue a grant id");
    const activeBefore = getDb()
      .prepare("SELECT COUNT(*) AS count FROM tokens WHERE grant_id = ? AND revoked = 0")
      .get(grantId) as { count: number };

    getDb().exec(`
      CREATE TRIGGER fail_refresh_token_issued_event
      BEFORE INSERT ON spine_events
      WHEN NEW.event_type = 'token.issued'
       AND json_extract(NEW.data_json, '$.issuance_path') = 'oauth_refresh_token'
      BEGIN
        SELECT RAISE(ABORT, 'injected refresh token event failure');
      END
    `);

    const failed = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(failed.status, 400);

    const family = getDb()
      .prepare(
        `SELECT generation, status
           FROM oauth_refresh_tokens
          WHERE family_id = (
            SELECT family_id FROM oauth_refresh_tokens WHERE refresh_token_hash = ?
          )
          ORDER BY generation`
      )
      .all(createHash("sha256").update(refreshToken).digest("base64url")) as Array<{
      generation: number;
      status: string;
    }>;
    assert.deepEqual(family, [{ generation: 0, status: "active" }]);
    const activeAfter = getDb()
      .prepare("SELECT COUNT(*) AS count FROM tokens WHERE grant_id = ? AND revoked = 0")
      .get(grantId) as { count: number };
    assert.equal(activeAfter.count, activeBefore.count, "failed refresh does not add an active bearer");
  } finally {
    await closeServer(server);
    closeDb();
    rmSync(tempDirectory, { force: true, recursive: true });
  }
});

test("SQLite refresh replay containment rolls back the family and bearers together on failure", async () => {
  const tempDirectory = mkdtempSync(join(tmpdir(), "pdpp-refresh-replay-fail-closed-"));
  const server = await startServer({
    asPort: 0,
    dbPath: join(tempDirectory, "refresh.sqlite"),
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    await seedDefaultHostedInstance(manifest);
    const client = await registerAuthCodeClient(asUrl);
    const issued = await completeOauthCodeFlow({ asUrl, client, manifest });
    const generationZero = mustExist(issued.refreshToken, "replay-fault flow must issue generation zero");
    const rotated = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: generationZero,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(rotated.status, 200);
    const generationOne = stringField(rotated.body, "refresh_token");

    getDb().exec(`
      CREATE TRIGGER fail_family_bearer_revoke
      BEFORE UPDATE OF revoked ON tokens
      WHEN OLD.revoked = 0 AND NEW.revoked = 1 AND NEW.refresh_family_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'injected family bearer revoke failure');
      END
    `);
    try {
      const failedReplay = await fetch(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: client.client_id,
          grant_type: "refresh_token",
          refresh_token: generationZero,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.notEqual(failedReplay.status, 200, "failed bearer revoke cannot commit partial containment");
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS fail_family_bearer_revoke");
    }

    const refreshHash = createHash("sha256").update(generationZero).digest("base64url");
    const family = getDb()
      .prepare(
        `SELECT generation, status
           FROM oauth_refresh_tokens
          WHERE family_id = (
            SELECT family_id FROM oauth_refresh_tokens WHERE refresh_token_hash = ?
          )
          ORDER BY generation`
      )
      .all(refreshHash) as Array<{ generation: number; status: string }>;
    assert.deepEqual(family, [
      { generation: 0, status: "superseded" },
      { generation: 1, status: "active" },
    ]);
    const bearers = getDb()
      .prepare(
        `SELECT revoked
           FROM tokens
          WHERE refresh_family_id = (
            SELECT family_id FROM oauth_refresh_tokens WHERE refresh_token_hash = ?
          )
          ORDER BY created_at, token_id`
      )
      .all(refreshHash) as Array<{ revoked: number }>;
    assert.deepEqual(
      bearers.map(({ revoked }) => revoked),
      [0, 0],
      "failed containment rolls bearer revocation back atomically"
    );

    const successor = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: generationOne,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(successor.status, 200, "rolled-back successor remains usable");
  } finally {
    await closeServer(server);
    closeDb();
    rmSync(tempDirectory, { force: true, recursive: true });
  }
});

test("SQLite supersede failure rolls back the newly inserted family bearer", async () => {
  const tempDirectory = mkdtempSync(join(tmpdir(), "pdpp-refresh-supersede-fail-"));
  const server = await startServer({
    asPort: 0,
    dbPath: join(tempDirectory, "refresh.sqlite"),
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerSpotify(asUrl);
    await seedDefaultHostedInstance(manifest);
    const client = await registerAuthCodeClient(asUrl);
    const issued = await completeOauthCodeFlow({ asUrl, client, manifest });
    const generationZero = mustExist(issued.refreshToken, "supersede-fault flow must issue generation zero");
    const refreshHash = createHash("sha256").update(generationZero).digest("base64url");

    getDb().exec(`
      CREATE TRIGGER fail_refresh_supersede
      BEFORE UPDATE OF status ON oauth_refresh_tokens
      WHEN OLD.status = 'active' AND NEW.status = 'superseded'
      BEGIN
        SELECT RAISE(ABORT, 'injected refresh supersede failure');
      END
    `);
    try {
      const failure = await fetch(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: client.client_id,
          grant_type: "refresh_token",
          refresh_token: generationZero,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.notEqual(failure.status, 200);
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS fail_refresh_supersede");
    }

    const family = getDb()
      .prepare(
        `SELECT generation, status
           FROM oauth_refresh_tokens
          WHERE family_id = (
            SELECT family_id FROM oauth_refresh_tokens WHERE refresh_token_hash = ?
          )
          ORDER BY generation`
      )
      .all(refreshHash) as Array<{ generation: number; status: string }>;
    assert.deepEqual(family, [{ generation: 0, status: "active" }]);
    const bearers = getDb()
      .prepare(
        `SELECT revoked
           FROM tokens
          WHERE refresh_family_id = (
            SELECT family_id FROM oauth_refresh_tokens WHERE refresh_token_hash = ?
          )`
      )
      .all(refreshHash) as Array<{ revoked: number }>;
    assert.deepEqual(bearers, [{ revoked: 0 }], "failed supersede leaves no orphan refresh-derived bearer");

    const retried = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: generationZero,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(retried.status, 200, "generation zero remains usable after rollback");
  } finally {
    await closeServer(server);
    closeDb();
    rmSync(tempDirectory, { force: true, recursive: true });
  }
});

test("picker approval uses the MCP resource advertised at the configured public address", async () => {
  const published = "https://rs.example.test";
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    rsPublicUrl: published,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const discovery = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource/mcp`, {
      headers: { Host: new URL(published).host },
    });
    assert.equal(discovery.status, 200, JSON.stringify(discovery.body));
    const resource = stringField(discovery.body, "resource");
    assert.equal(resource, `${published}/mcp`);
    const { packageId } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
      resource,
    });
    const pkg = await getGrantPackageAccess(packageId) as GrantPackageAccess | null;
    assert.ok(pkg);
    assert.deepEqual(pkg.members.map(({ grant }) => grant.version), ["0.2.0", "0.2.0"]);
  } finally {
    await closeServer(server);
  }
});

test("multi-source hosted MCP picker issues a package token usable at /mcp with source-tagged reads", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const { accessToken, refreshToken, packageId } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
    });
    assert.ok(refreshToken, "multi-source package issues a refresh token");
    assert.equal(refreshToken.startsWith("rt_"), true);

    const initialize = await postMcpJson(rsUrl, accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "hosted-multi-source-test", version: "0.0.0" },
        protocolVersion: "2025-06-18",
      },
    });
    assert.equal(initialize.status, 200);
    assert.equal((resultOf(initialize).serverInfo as Record<string, unknown>).name, "pdpp-reference-mcp");

    // schema fan-out: streams from both children should appear, each
    // tagged with the source's connector_id and grant_id.
    const schemaCall = await postMcpJson(rsUrl, accessToken, {
      id: 2,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: {}, name: "schema" },
    });
    assert.equal(schemaCall.status, 200);
    assert.equal(resultOf(schemaCall).isError, undefined);
    const schemaData = structuredContentData(resultOf(schemaCall));
    const schemaPackage = mustExist(schemaPackageMetadata(schemaData), "schema response carries package metadata");
    assert.ok(schemaPackage.grant_package, "schema response carries package metadata");
    assert.equal(schemaPackage.member_count, 2);
    const schemaConnectors = (schemaData.connectors as Record<string, unknown>[] | undefined) || [];
    const schemaStreams = schemaConnectors.flatMap((connector) =>
      ((connector.streams as Record<string, unknown>[] | undefined) || []).map((stream) => ({
        ...stream,
        source: stream.source || connector.source,
      }))
    );
    const schemaConnectorIds = new Set(
      schemaStreams
        .map((s) => {
          const source = s.source as Record<string, unknown> | undefined;
          const connectorId = source?.connector_id || source?.connector_key;
          return typeof connectorId === "string" ? (canonicalConnectorKey(connectorId) ?? connectorId) : connectorId;
        })
        .filter(Boolean)
    );
    assert.ok(schemaConnectorIds.has(spotify.connector_id), "schema fanout includes spotify streams");
    assert.ok(schemaConnectorIds.has(github.connector_id), "schema fanout includes github streams");
    const schemaGrantIds = new Set(
      schemaStreams.map((s) => (s.source as Record<string, unknown> | undefined)?.grant_id).filter(Boolean)
    );
    assert.equal(schemaGrantIds.size, 2, "each stream is tagged with its child grant_id");

    // The package token MUST NOT reach a non-/mcp REST surface. The
    // canonical REST surfaces are gated by `requireClient` (returns 403
    // permission_error for package tokens) or by manifest resolution
    // that does not know how to interpret a package token's missing
    // grant binding (surfaces as a typed 4xx). Either way the response
    // is not 200 and is not an OK envelope.
    const restProbe = await fetchJson(`${rsUrl}/v1/schema`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.notEqual(restProbe.status, 200, "package tokens MUST NOT serve REST /v1/schema");
    assert.ok(
      restProbe.status === 403 || restProbe.status === 404,
      `expected REST surface to reject package token, got ${restProbe.status}`
    );

    // Refresh-token exchange must succeed and return a fresh package token.
    const refreshed = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(refreshed.status, 200);
    assert.equal(Number.isInteger(refreshed.body.expires_in), true);
    assert.ok((refreshed.body.expires_in as number) > 0);
    assert.equal(refreshed.body.grant_package_id, packageId);
    assert.equal(refreshed.body.grant_id, undefined);
    assert.ok(refreshed.body.access_token);
    assert.notEqual(refreshed.body.access_token, accessToken);
    const refreshedAccessToken = stringField(refreshed.body, "access_token");

    // The refreshed package token still reaches /mcp with both children.
    const refreshedSchema = await postMcpJson(rsUrl, refreshedAccessToken, {
      id: 4,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: {}, name: "schema" },
    });
    assert.equal(refreshedSchema.status, 200);
    const refreshedSchemaData = structuredContentData(resultOf(refreshedSchema));
    assert.equal(
      mustExist(schemaPackageMetadata(refreshedSchemaData), "schema response carries package metadata").member_count,
      2
    );
  } finally {
    await closeServer(server);
  }
});

test("package member with a tampered client binding is excluded from hosted MCP access", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const issued = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
    });
    const before = await getGrantPackageAccess(issued.packageId);
    assert.equal((before?.members as unknown[] | undefined)?.length, 2, "both package members start bound");
    const member = getDb()
      .prepare("SELECT token_id FROM grant_package_members WHERE package_id = ? ORDER BY grant_id LIMIT 1")
      .get(issued.packageId) as { token_id: string } | undefined;
    assert.ok(member, "package has a child member token");
    getDb().prepare("UPDATE tokens SET client_id = ? WHERE token_id = ?").run("tampered-client", member.token_id);
    const tamperedToken = getDb()
      .prepare("SELECT client_id FROM tokens WHERE token_id = ?")
      .get(member.token_id) as { client_id: string } | undefined;
    assert.equal(tamperedToken?.client_id, "tampered-client");

    const access = await getGrantPackageAccess(issued.packageId);

    assert.ok(access, "the package remains active");
    assert.equal((access.members as unknown[]).length, 1, "the mismatched child binding is dropped");

    const schema = await postMcpJson(rsUrl, issued.accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: {}, name: "schema" },
    });
    assert.equal(schema.status, 200);
    const packageInfo = schemaPackageMetadata(structuredContentData(resultOf(schema)));
    assert.equal(packageInfo?.member_count, 1, "hosted MCP output contains only the bound child");
  } finally {
    await closeServer(server);
  }
});

test("mcp_package bearer is rejected by an owner route", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const issued = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
    });

    const response = await fetchJson(`http://localhost:${server.rsPort}/v1/owner/control`, {
      headers: { Authorization: `Bearer ${issued.accessToken}` },
    });

    assert.equal(response.status, 403);
    assert.equal((response.body.error as Record<string, unknown>).code, "permission_error");
  } finally {
    await closeServer(server);
  }
});

test("expired package bearer is rejected at /mcp", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const issued = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
    });
    getDb()
      .prepare("UPDATE tokens SET expires_at = ? WHERE token_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), accessTokenIdOf(issued.accessToken));

    const expired = await postMcpJson(rsUrl, issued.accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });

    assert.equal(expired.status, 401);
  } finally {
    await closeServer(server);
  }
});

test("package refresh replay deactivates every family-linked package bearer", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const issued = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
    });
    const initialRefreshToken = mustExist(issued.refreshToken, "continuous package issues refresh");
    const attackerRotation = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: initialRefreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(attackerRotation.status, 200);
    const attackerAccessToken = stringField(attackerRotation.body, "access_token");

    const legitimateReplay = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: initialRefreshToken,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(legitimateReplay.status, 400);
    assert.equal(legitimateReplay.body.fresh_authorization_required, true);

    const familyId = (
      getDb()
        .prepare("SELECT family_id FROM oauth_refresh_tokens WHERE refresh_token_hash = ?")
        .get(createHash("sha256").update(initialRefreshToken).digest("base64url")) as { family_id: string }
    ).family_id;
    const familyBearers = getDb()
      .prepare("SELECT token_id, token_kind, revoked FROM tokens WHERE refresh_family_id = ? ORDER BY token_id")
      .all(familyId) as Array<{ revoked: number; token_id: string; token_kind: string }>;
    assert.deepEqual(
      new Set(familyBearers.map((bearer) => bearer.token_kind)),
      new Set(["mcp_package"]),
      "package refresh families contain package bearers only"
    );
    assert.equal(familyBearers.length, 2);
    assert.ok(familyBearers.some((bearer) => bearer.token_id === accessTokenIdOf(issued.accessToken)));
    assert.ok(familyBearers.some((bearer) => bearer.token_id === accessTokenIdOf(attackerAccessToken)));
    for (const bearer of familyBearers) {
      assert.equal(bearer.revoked, 1);
      // biome-ignore lint/performance/noAwaitInLoops: The containment oracle introspects every package bearer.
      assert.equal((await introspectAccessToken(asUrl, await accessTokenFor(bearer.token_id))).active, false);
    }
  } finally {
    await closeServer(server);
  }
});

test("revoking one child grant silently removes that source from the package /mcp fanout", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const { accessToken, packageId } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
    });

    await postMcpJson(rsUrl, accessToken, {
      id: 0,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "revoke-child-test", version: "0.0.0" },
        protocolVersion: "2025-06-18",
      },
    });

    // Baseline: both sources present.
    const before = await postMcpJson(rsUrl, accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: {}, name: "schema" },
    });
    assert.equal(before.status, 200);
    const beforeData = structuredContentData(resultOf(before));
    const beforePackage = mustExist(schemaPackageMetadata(beforeData), "schema response carries package metadata");
    assert.equal(beforePackage.member_count, 2);
    const childGrants = beforePackage.sources.map((s) => ({
      connector_id: canonicalConnectorKey(s.connector_id) ?? s.connector_id,
      grant_id: s.grant_id,
    }));
    const spotifyChild = mustExist(
      childGrants.find((c) => c.connector_id === spotify.connector_id),
      "spotify child must exist"
    );
    const githubChild = childGrants.find((c) => c.connector_id === github.connector_id);
    assert.ok(spotifyChild && githubChild, "package exposes one child grant per source");

    // Revoke just the spotify child grant. The package and the github child
    // stay active.
    await revokeGrant(spotifyChild.grant_id, { request_id: "multi-source-child-revoke-test" });

    const after = await postMcpJson(rsUrl, accessToken, {
      id: 2,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: {}, name: "schema" },
    });
    assert.equal(after.status, 200);
    const afterData = structuredContentData(resultOf(after));
    const afterPackage = mustExist(schemaPackageMetadata(afterData), "schema response carries package metadata");
    assert.equal(afterPackage.member_count, 1, "revoked child is no longer counted in the package fanout");
    const afterConnectorIds = new Set(
      schemaStreamRows(afterData).map((stream) => {
        const connectorId = stream.source?.connector_id;
        return canonicalConnectorKey(connectorId) ?? connectorId;
      })
    );
    assert.ok(
      !afterConnectorIds.has(spotify.connector_id),
      "spotify streams are absent after its child grant is revoked"
    );
    assert.ok(afterConnectorIds.has(github.connector_id), "github streams still present");
    const afterSourceConnectorIds = afterPackage.sources.map(
      (source) => canonicalConnectorKey(source.connector_id) ?? source.connector_id
    );
    assert.deepEqual(afterSourceConnectorIds, [github.connector_id]);

    // The package token itself stays valid because the package is still
    // active and has one active member.
    assert.equal(resultOf(after).isError, undefined);

    // Sanity: the package is still active, only the child is revoked.
    assert.ok(packageId);
  } finally {
    await closeServer(server);
  }
});

test("revoking every package member refuses record reads and makes introspection inactive", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { accessToken, packageId } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id],
    });
    const members = await getGrantPackageAccess(packageId);
    assert.ok(members);
    const grantId = (members.members as Array<{ grant_id: string }>)[0]?.grant_id;
    assert.ok(grantId);
    await revokeGrant(grantId, { request_id: "package-record-read-revocation-test" });
    const read = await postMcpJson(rsUrl, accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: { limit: 1, stream: "tracks" }, name: "query_records" },
    });
    assert.equal(read.status, 401, "record reads must be refused");
    assert.equal((await introspectAccessToken(asUrl, accessToken)).active, false);
  } finally {
    await closeServer(server);
  }
});

test("revoking a package's last child makes its token introspect as inactive", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { accessToken } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id],
    });
    const packageAccess = await introspectAccessToken(asUrl, accessToken);
    const packageId = stringField(packageAccess, "grant_package_id");
    const packageMembers = (await getGrantPackageAccess(packageId)) as { members?: Array<{ grant_id?: string }> } | null;
    const packageMember = packageMembers?.members?.[0];
    assert.ok(packageMember?.grant_id);
    assert.equal(packageMembers?.members?.length, 1);
    await revokeGrant(packageMember.grant_id, {
      request_id: "mcp-package-last-child-revoked-test",
    });
    assert.equal((await introspectAccessToken(asUrl, accessToken)).active, false);
    const emptyPackageAccess = await getGrantPackageAccess(packageId);
    assert.equal((emptyPackageAccess?.members as unknown[] | undefined)?.length, 0);

    const after = await postMcpJson(rsUrl, accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });
    assert.equal(after.status, 401);
    assert.equal(
      after.resp.headers.get("www-authenticate"),
      `Bearer resource_metadata="${rsUrl}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`
    );
    assert.equal(errorOf(after).code, "authentication_error");
    assert.equal(errorOf(after).resource_metadata, `${rsUrl}/.well-known/oauth-protected-resource/mcp`);
  } finally {
    await closeServer(server);
  }
});

test("revoking the package invalidates /mcp access and the refresh-token exchange", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const { accessToken, refreshToken, packageId } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
    });

    // Confirm the token works before revocation.
    const before = await postMcpJson(rsUrl, accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "pkg-revoke-test", version: "0.0.0" },
        protocolVersion: "2025-06-18",
      },
    });
    assert.equal(before.status, 200);

    // Revoke the package.
    await revokeGrantPackage(packageId, { request_id: "multi-source-package-revoke-test" });

    // /mcp must now reject the package bearer. introspection marks the
    // token inactive with `inactive_reason = 'package_revoked'`; requireToken
    // reports the generic authentication error with an invalid-token challenge.
    const after = await postMcpJson(rsUrl, accessToken, {
      id: 2,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    });
    assert.equal(after.status, 401);
    assert.equal(errorOf(after).code, "authentication_error");
    assert.equal(errorOf(after).resource_metadata, `${rsUrl}/.well-known/oauth-protected-resource/mcp`);

    // The refresh-token exchange must also fail — the package's refresh
    // token row gets revoked alongside the package.
    const refreshAttempt = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: mustExist(refreshToken, "multi-source package flow must issue a refresh token"),
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(refreshAttempt.status, 400);
    assert.equal(refreshAttempt.body.error, "invalid_grant");
  } finally {
    await closeServer(server);
  }
});

// G1 regression: source-targeted read routing in a live multi-source package.
//
// The fan-out tests above prove that /mcp/schema returns rows from both
// children. This test proves the other side of the routing contract: supplying
// a connection_id argument to a normal read tool routes to exactly one child.
//
// Source-targeted routing only activates when the package members carry a
// non-null connection_id. That requires connection-scoped (not just
// connector-scoped) selections. We seed two named connector instances so the
// picker can render per-connection rows and the resulting child grants bind to
// specific cin_* ids that PackageRsClient uses for routing.
//
// The unit suite in package-rs-client.test.js stubs fetch; this test
// exercises the full stack from MCP tool call → PackageRsClient → live RI RS.

test("query_records with connection_id routes to one source only (G1 source-targeted routing)", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const spotify = await registerSpotify(asUrl);
    const github = await registerGithub(asUrl);

    // Seed one named connection per connector so the picker renders
    // per-connection rows and the resulting members carry connection_id.
    const store = createSqliteConnectorInstanceStore();
    const now = new Date().toISOString();
    const spotifyConnId = "cin_g1_spotify";
    const githubConnId = "cin_g1_github";
    await store.upsert({
      connectorId: spotify.connector_id,
      connectorInstanceId: spotifyConnId,
      createdAt: now,
      displayName: "My Spotify",
      ownerSubjectId: "owner_local",
      sourceBinding: { account: "spotify@example.com" },
      sourceBindingKey: "spotify@example.com",
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });
    await store.upsert({
      connectorId: github.connector_id,
      connectorInstanceId: githubConnId,
      createdAt: now,
      displayName: "My GitHub",
      ownerSubjectId: "owner_local",
      sourceBinding: { account: "github@example.com" },
      sourceBindingKey: "github@example.com",
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });

    const client = await registerAuthCodeClient(asUrl);
    const verifier = randomBytes(32).toString("base64url");
    const codeChallenge = pkceChallenge(verifier);
    const state = "g1-routing-test";

    // The picker branch parks the request under a consent challenge; the
    // console's render model publishes one row per named connection. Approving
    // every stream of both rows is the same connection-scoped whole-source
    // approval the picker form used to submit — the routing contract under test
    // depends on the resulting members carrying a connection_id, which is what
    // the per-connection rows produce.
    const challenge = await startPickerConsentChallenge({
      asUrl,
      clientId: client.client_id,
      codeChallenge,
      state,
    });
    const model = await fetchPickerConsentModel(asUrl, challenge);
    const bySelection = new Map(model.sources.map((source) => [source.selectionValue, source]));
    const spotifySourceRow = mustExist(
      bySelection.get(encodeHostedMcpSelection({ connectionId: spotifyConnId, connectorId: spotify.connector_id })),
      "the model must publish a row for the named spotify connection"
    );
    const githubSourceRow = mustExist(
      bySelection.get(encodeHostedMcpSelection({ connectionId: githubConnId, connectorId: github.connector_id })),
      "the model must publish a row for the named github connection"
    );
    const chosen = [
      { source: spotifySourceRow, streams: spotifySourceRow.streams },
      { source: githubSourceRow, streams: githubSourceRow.streams },
    ];

    const approve = await postPickerConsentChallenge(
      asUrl,
      challenge,
      "accept",
      pickerConsentAcceptBody({ chosen, clientId: client.client_id, model })
    );
    assert.equal(approve.status, 200, JSON.stringify(approve.body));
    const callback = new URL(stringField(approve.body, "redirect_url"));
    const code = mustExist(callback.searchParams.get("code"), "redirect must carry an authorization code");
    assert.ok(code);

    const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.ok(tokenBody.grant_package_id, "connection-scoped multi-source package issued");
    const accessToken = stringField(tokenBody, "access_token");

    await postMcpJson(rsUrl, accessToken, {
      id: 0,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "g1-routing-test", version: "0.0.0" },
        protocolVersion: "2025-06-18",
      },
    });

    // Step 1: fan-out schema to confirm both connection_id values are present.
    const schemaCall = await postMcpJson(rsUrl, accessToken, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: {}, name: "schema" },
    });
    assert.equal(schemaCall.status, 200);
    assert.equal(resultOf(schemaCall).isError, undefined);
    const schemaData = structuredContentData(resultOf(schemaCall));
    // biome-ignore lint/suspicious/noUnnecessaryConditions: the helper intentionally returns null for absent package metadata.
    const sources = schemaPackageMetadata(schemaData)?.sources ?? [];
    assert.equal(sources.length, 2, "package exposes two sources");

    const spotifySource = sources.find((s) => s.connection_id === spotifyConnId);
    const githubSource = sources.find((s) => s.connection_id === githubConnId);
    assert.ok(spotifySource, "spotify connection is present in package sources");
    assert.ok(githubSource, "github connection is present in package sources");

    // Step 2: schema fan-out exposes stream names and source tags for both
    // children. Pick one stream per source for targeted read calls.
    const allRows = schemaStreamRows(schemaData);
    assert.ok(allRows.length > 0, "schema returns streams from package sources");
    const allConnectorIds = new Set(allRows.map((r) => r.source?.connector_id).filter(Boolean));
    assert.ok(allConnectorIds.has(spotify.connector_id), "schema fan-out includes spotify streams");
    assert.ok(allConnectorIds.has(github.connector_id), "schema fan-out includes github streams");
    const spotifyRow = allRows.find((r) => r.source?.connection_id === spotifyConnId);
    const githubRow = allRows.find((r) => r.source?.connection_id === githubConnId);
    assert.ok(spotifyRow?.name, "spotify connection has a stream to query");
    assert.ok(githubRow?.name, "github connection has a stream to query");

    // Step 3: query_records scoped to spotify's connection_id routes to that child.
    const spotifyQuery = await postMcpJson(rsUrl, accessToken, {
      id: 3,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { connection_id: spotifyConnId, limit: 1, stream: spotifyRow.name },
        name: "query_records",
      },
    });
    assert.equal(spotifyQuery.status, 200);
    assert.equal(resultOf(spotifyQuery).isError, undefined, "spotify-scoped query_records must not be an error");

    // Step 4: query_records scoped to github's connection_id routes to that child.
    const githubQuery = await postMcpJson(rsUrl, accessToken, {
      id: 4,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { connection_id: githubConnId, limit: 1, stream: githubRow.name },
        name: "query_records",
      },
    });
    assert.equal(githubQuery.status, 200);
    assert.equal(resultOf(githubQuery).isError, undefined, "github-scoped query_records must not be an error");

    // Step 5: unknown connection_id must return a structured MCP error
    // (isError: true), not a server crash — proves the PackageRsClient
    // not_found error path is wired through the full live stack.
    const unknownQuery = await postMcpJson(rsUrl, accessToken, {
      id: 5,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { connection_id: "cin_does_not_exist", limit: 1, stream: spotifyRow.name },
        name: "query_records",
      },
    });
    assert.equal(unknownQuery.status, 200, "unknown connection_id returns HTTP 200 (MCP error envelope)");
    assert.equal(resultOf(unknownQuery).isError, true, "unknown connection_id returns isError: true");
  } finally {
    await closeServer(server);
  }
});

for (const scenario of [
  { name: "all damaged", damaged: 2, revoked: 0, usable: 0, status: 403 },
  { name: "damaged and usable", damaged: 1, revoked: 0, usable: 1, status: 200 },
  { name: "all revoked", damaged: 0, revoked: 2, usable: 0, status: 401 },
  { name: "revoked and damaged", damaged: 1, revoked: 1, usable: 0, status: 403 },
] as const) {
  test(`hosted package classifies live damage without disclosure: ${scenario.name}`, async () => {
    const server = await startOpenTestServer();
    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;
    try {
      const spotify = await registerAuthorizedSpotify(asUrl);
      const github = await registerAuthorizedGithub(asUrl);
      const client = await registerAuthCodeClient(asUrl);
      const { packageId, accessToken } = await completeMultiSourcePackageFlow({
        asUrl, client, connectorIds: [spotify.connector_id, github.connector_id],
      });
      const original = await getGrantPackageAccess(packageId);
      assert.ok(original);
      const members = original.members as Array<{ grant_id: string; token: string }>;
      assert.equal(members.length, 2);
      const field = "synthetic_damage_field";
      const value = "synthetic_damage_value";
      // Use only grants created by this in-memory fixture. A closed-grant
      // validation error is distinct from a supported legacy-shape refusal.
      for (const member of members.slice(0, scenario.damaged)) {
        const row = getDb().prepare("SELECT grant_json FROM grants WHERE grant_id = ?")
          .get(member.grant_id) as { grant_json: string };
        const grant = JSON.parse(row.grant_json) as Record<string, unknown>;
        getDb().prepare("UPDATE grants SET grant_digest = NULL, grant_json = ? WHERE grant_id = ?")
          .run(JSON.stringify({ ...grant, [field]: value }), member.grant_id);
      }
      for (const member of members.slice(scenario.damaged, scenario.damaged + scenario.revoked)) {
        await revokeGrant(member.grant_id);
      }
      const access = await getGrantPackageAccess(packageId);
      assert.ok(access);
      assert.equal(access.damaged_live_member_count, scenario.damaged);
      assert.equal((access.members as unknown[]).length, scenario.usable);
      const response = await postMcpJson(rsUrl, accessToken, {
        id: 1, jsonrpc: "2.0", method: "tools/call", params: { arguments: {}, name: "schema" },
      });
      assert.equal(response.status, scenario.status);
      const output = JSON.stringify(response.body);
      for (const secret of [field, value, accessToken, ...members.map((member) => member.token)]) {
        assert.ok(!output.includes(secret), "hosted response must not disclose stored fields, values or tokens");
      }
      if (scenario.status === 403) {
        assert.equal(errorOf(response).code, "grant_invalid");
        assert.equal(errorOf(response).message, "Grant is malformed or no longer valid");
        assert.equal(response.resp.headers.get("www-authenticate"), null);
      } else if (scenario.status === 401) {
        assert.equal(errorOf(response).code, "authentication_error");
        assert.match(response.resp.headers.get("www-authenticate") ?? "", /invalid_token/);
      } else {
        assert.equal(schemaPackageMetadata(structuredContentData(resultOf(response)))?.member_count, 1);
      }
    } finally {
      await closeServer(server);
    }
  });
}
