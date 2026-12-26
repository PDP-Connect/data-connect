// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When a new access token ends. A token that the app cannot renew ends with the approval, and after a year at the
 * latest. A renewal lasts as long as the approval, whatever the first token's own end is.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { accessTokenIdOf } from "../lib/access-token-id.ts";
import {
  createHostedMcpGrantPackage,
  exchangeOAuthAuthorizationCode,
  introspect,
  issueOAuthAuthorizationCodeForDeviceCode,
} from "../server/auth.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import {
  approveAndStageOAuthRequest,
  approveReviewedConsent,
  closeStorage,
  OAUTH_CLIENT_ID,
  OAUTH_REDIRECT_URI,
  openStorage,
  packageCreationArguments,
  rows,
  seedBase,
  seedInstances,
  type StorageSpec,
} from "./helpers/auth-kill-fixture.ts";
import { packageWithRefreshToken } from "./helpers/auth-kill-scenarios.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const DAY_MS = 86_400_000;
const YEAR_MS = 365 * DAY_MS;

async function withStorage(backend: "postgres" | "sqlite", run: (spec: StorageSpec) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-token-end-"));
  const body = async (spec: StorageSpec) => {
    await openStorage(spec);
    try {
      await seedBase();
      await run(spec);
    } finally {
      await closeStorage(spec);
    }
  };
  try {
    if (backend === "sqlite") return await body({ backend, sqlitePath: join(dir, "auth.sqlite") });
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: POSTGRES_URL as string,
        databaseName: `pdpp_test_token_end_${process.pid}`,
      },
      (pgUrl) => body({ backend, pgUrl, sqlitePath: ":memory:" })
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

const inOneYear = (end: string | number | undefined, message: string) => {
  const at = typeof end === "number" ? end * 1000 : Date.parse(String(end));
  assert.ok(Math.abs(at - (Date.now() + YEAR_MS)) < 5 * 60_000, `${message}: ${end}`);
};

const createPackage = async (spec: StorageSpec, grantExpiresAt?: string) => {
  const ids = await seedInstances(spec, `end_${Math.random().toString(16).slice(2, 8)}`, 2);
  const created = await createHostedMcpGrantPackage({
    ...packageCreationArguments(ids),
    ...(grantExpiresAt ? { opts: { grantExpiresAt } } : {}),
  });
  return { children: created.child_grants as { token: string }[], token: created.token as string };
};

for (const backend of ["sqlite", "postgres"] as const) {
  const skip = backend === "postgres" && !POSTGRES_URL ? "no dedicated Postgres test URL" : false;

  test(`a token without renewal for an approval without an end lasts a year [${backend}]`, { skip }, () =>
    withStorage(backend, async (spec) => {
      const { token } = await approveReviewedConsent(spec);
      const info = await introspect(token);
      assert.equal(info.active, true);
      inOneYear(info.exp as number, "exp");
    }));

  test(`a package token without renewal ends with its approval, and after a year at the latest [${backend}]`, { skip }, () =>
    withStorage(backend, async (spec) => {
      const soon = new Date(Date.now() + 30 * DAY_MS).toISOString();
      const ending = await introspect((await createPackage(spec, soon)).token);
      assert.equal(ending.exp, Math.floor(Date.parse(soon) / 1000));

      const late = await createPackage(spec, new Date(Date.now() + 3 * YEAR_MS).toISOString());
      inOneYear((await introspect(late.token)).exp as number, "an approval for three years");

      const open = await createPackage(spec);
      inOneYear((await introspect(open.token)).exp as number, "an approval without an end");
      // The app never holds the token of one source; a package that renews itself must not lose a source after a year.
      const [child] = await rows<{ expires_at: string | null }>(spec, "SELECT expires_at FROM tokens WHERE token_id = ?", [
        accessTokenIdOf(open.children[0]?.token as string),
      ]);
      assert.equal(child?.expires_at, null);
    }));

  test(`a renewal lasts as long as the approval, not as long as the first token [${backend}]`, { skip }, () =>
    withStorage(backend, async (spec) => {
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
      assert.ok(Date.parse(exchanged.access_token_expires_at as string) < Date.now() + DAY_MS, "a renewable token is short");
      await packageWithRefreshToken(spec);
      const families = await rows<{ expires_at: string | null }>(spec, "SELECT expires_at FROM oauth_refresh_tokens");
      assert.equal(families.length, 2);
      assert.deepEqual(families.map((row) => row.expires_at), [null, null]);
    }));

  test(`an ended token of an open approval says that the app must ask again [${backend}]`, { skip }, () =>
    withStorage(backend, async (spec) => {
      const single = (await approveReviewedConsent(spec)).token;
      const pack = (await createPackage(spec)).token;
      const past = new Date(Date.now() - 60_000).toISOString();
      for (const token of [single, pack]) {
        await rows(spec, "UPDATE tokens SET expires_at = ? WHERE token_id = ? RETURNING token_id", [past, accessTokenIdOf(token)]);
        const info = await introspect(token);
        assert.equal(info.active, false);
        assert.equal(info.inactive_reason, "fresh_consent_required");
      }
    }));

  test(`a token from an earlier version keeps no end [${backend}]`, { skip }, () =>
    withStorage(backend, async (spec) => {
      const { token } = await approveReviewedConsent(spec);
      await rows(spec, "UPDATE tokens SET expires_at = NULL WHERE token_id = ? RETURNING token_id", [accessTokenIdOf(token)]);
      const info = await introspect(token);
      assert.equal(info.active, true);
      assert.equal(info.exp, undefined);
    }));
}
