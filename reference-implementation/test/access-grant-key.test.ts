// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A writer of a grant's refresh rows (a rotation, or the first code exchange that creates the grant's first family)
 * has published a row that is not yet committed while the owner removes the app's access. The removal's first look at
 * the refresh rows (READ COMMITTED) does not include that row, so a removal that only locks the rows it saw can later
 * hold the grant while it needs the new row, which a rotation of that row holds while it needs the grant. Every such
 * writer therefore takes the grant's (or package's) advisory key before any row lock, and the removal takes the same
 * keys first, so it waits at the start, holding nothing, until the writer commits, and then sees the new row. The
 * model is `docs/formal/access-lock-order/AccessGrantKey.tla`.
 *
 * The writers here are the real `exchangeOAuthRefreshToken` and `exchangeOAuthAuthorizationCode`, paused by test hooks
 * after the new row is inserted and before commit. The removal is the real one (`endAppAccess`, `revokeGrant`,
 * `revokeGrantPackage`). Requires PDPP_TEST_POSTGRES_URL.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import {
  __setAfterCodeExchangeFamilyForTest,
  __setAfterRefreshSuccessorForTest,
  endAppAccess,
  exchangeOAuthAuthorizationCode,
  exchangeOAuthRefreshToken,
  issueOAuthAuthorizationCodeForDeviceCode,
  issueOAuthAuthorizationCodeForPackageDeviceCode,
  stageOAuthAuthorizationCodeRequest,
  revokeGrant,
  revokeGrantPackage,
} from "../server/auth.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  approveAndStageOAuthRequest,
  closeStorage,
  createPackage,
  newPkce,
  OAUTH_CLIENT_ID,
  OAUTH_REDIRECT_URI,
  openStorage,
  seedBase,
} from "./helpers/auth-kill-fixture.ts";
import { packageWithRefreshToken } from "./helpers/auth-kill-scenarios.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const OWNER = "owner_local";

async function waitUntilBlockedOnAdvisoryLock(): Promise<void> {
  const until = Date.now() + 10_000;
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: Poll until the database shows the removal waiting.
    const waiting = await postgresQuery<{ locktype: string }>(
      "SELECT locktype FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()"
    );
    if (waiting.rows.length) {
      assert.deepEqual(
        waiting.rows.map((row) => row.locktype),
        ["advisory"],
        "the removal must wait for the grant or package key, holding no refresh row, grant or package"
      );
      return;
    }
    assert.ok(Date.now() < until, "the removal never blocked behind the paused rotation");
    await setTimeout(10);
  }
}

for (const kind of ["grant", "package"] as const) {
  for (const removal of ["endAppAccess", "cascade"] as const) {
    test(`Postgres ${kind} ${removal}: removal waits for a rotation that has published its successor, then ends it`, {
      skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
    }, async () => {
      assert.ok(POSTGRES_URL);
      await withTemporaryPostgresDatabase(
        {
          closeConnections: closePostgresStorage,
          connectionString: POSTGRES_URL,
          databaseName: `pdpp_test_family_lock_${kind}_${removal}_${process.pid}`,
        },
        async (pgUrl) => {
          const spec = { backend: "postgres" as const, pgUrl, sqlitePath: ":memory:" };
          await openStorage(spec);
          try {
            await seedBase();
            let id: string;
            let refreshToken: string;
            if (kind === "package") {
              const pkg = await packageWithRefreshToken(spec);
              id = pkg.packageId;
              refreshToken = pkg.refreshToken;
            } else {
              const approved = await approveAndStageOAuthRequest(spec);
              const delivery = await issueOAuthAuthorizationCodeForDeviceCode(approved.deviceCode, approved);
              const exchanged = await exchangeOAuthAuthorizationCode({
                clientId: OAUTH_CLIENT_ID,
                code: delivery?.code,
                codeVerifier: approved.pkce.verifier,
                redirectUri: OAUTH_REDIRECT_URI,
              });
              id = approved.grantId;
              refreshToken = exchanged.refresh_token as string;
            }

            let reached: () => void = () => undefined;
            const atSuccessor = new Promise<void>((resolve) => {
              reached = resolve;
            });
            let release: () => void = () => undefined;
            const released = new Promise<void>((resolve) => {
              release = resolve;
            });
            __setAfterRefreshSuccessorForTest(async () => {
              reached();
              await released;
            });
            const rotating = exchangeOAuthRefreshToken({ clientId: OAUTH_CLIENT_ID, refreshToken });
            rotating.catch(() => undefined);
            await atSuccessor;
            __setAfterRefreshSuccessorForTest(null);

            const removing =
              removal === "endAppAccess"
                ? endAppAccess(scopeFor(OWNER), {
                    grantIds: kind === "grant" ? [id] : [],
                    packageIds: kind === "package" ? [id] : [],
                  })
                : kind === "grant"
                  ? revokeGrant(id)
                  : revokeGrantPackage(id);
            removing.catch(() => undefined);
            await waitUntilBlockedOnAdvisoryLock();

            release();
            const rotated = await rotating;
            // The successor is committed. Rotating it now must wait for the removal, not hold it against the removal.
            const rotatingSuccessor = exchangeOAuthRefreshToken({
              clientId: OAUTH_CLIENT_ID,
              refreshToken: rotated.refresh_token,
            });
            rotatingSuccessor.catch(() => undefined);
            await removing;
            await assert.rejects(rotatingSuccessor, (error: unknown) => {
              assert.notEqual((error as { code?: string }).code, "40P01", "a deadlock ended it");
              return true;
            });

            const column = kind === "grant" ? "grant_id" : "package_id";
            const active = await postgresQuery<{ n: number }>(
              `SELECT count(*)::int AS n FROM oauth_refresh_tokens WHERE ${column} = $1 AND status = 'active'`,
              [id]
            );
            assert.equal(active.rows[0]?.n, 0, "the successor the rotation published is ended too");
          } finally {
            __setAfterRefreshSuccessorForTest(null);
            await closeStorage(spec);
          }
        }
      );
    });
  }
}

for (const kind of ["grant", "package"] as const) {
  for (const removal of ["endAppAccess", "cascade"] as const) {
    test(`Postgres ${kind} ${removal}: removal waits for a first code exchange that has inserted its family, then ends it`, {
      skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
    }, async () => {
      assert.ok(POSTGRES_URL);
      await withTemporaryPostgresDatabase(
        {
          closeConnections: closePostgresStorage,
          connectionString: POSTGRES_URL,
          databaseName: `pdpp_test_first_family_${kind}_${removal}_${process.pid}`,
        },
        async (pgUrl) => {
          const spec = { backend: "postgres" as const, pgUrl, sqlitePath: ":memory:" };
          await openStorage(spec);
          try {
            await seedBase();
            let id: string;
            let code: string | undefined;
            let verifier: string;
            if (kind === "package") {
              const created = await createPackage(spec, 3);
              const pkce = newPkce();
              const deviceCode = `dev_first_${created.packageId}`;
              await stageOAuthAuthorizationCodeRequest({
                clientId: OAUTH_CLIENT_ID,
                codeChallenge: pkce.challenge,
                codeChallengeMethod: "S256",
                deviceCode,
                redirectUri: OAUTH_REDIRECT_URI,
              });
              const delivery = await issueOAuthAuthorizationCodeForPackageDeviceCode(deviceCode, {
                packageId: created.packageId,
                token: created.packageToken,
              });
              id = created.packageId;
              code = delivery?.code as string | undefined;
              verifier = pkce.verifier;
            } else {
              const approved = await approveAndStageOAuthRequest(spec);
              const delivery = await issueOAuthAuthorizationCodeForDeviceCode(approved.deviceCode, approved);
              id = approved.grantId;
              code = delivery?.code as string | undefined;
              verifier = approved.pkce.verifier;
            }

            let reached: () => void = () => undefined;
            const atFamily = new Promise<void>((resolve) => {
              reached = resolve;
            });
            let release: () => void = () => undefined;
            const released = new Promise<void>((resolve) => {
              release = resolve;
            });
            __setAfterCodeExchangeFamilyForTest(async () => {
              reached();
              await released;
            });
            const exchanging = exchangeOAuthAuthorizationCode({
              clientId: OAUTH_CLIENT_ID,
              code,
              codeVerifier: verifier,
              redirectUri: OAUTH_REDIRECT_URI,
            });
            exchanging.catch(() => undefined);
            await atFamily;
            __setAfterCodeExchangeFamilyForTest(null);

            const removing =
              removal === "endAppAccess"
                ? endAppAccess(scopeFor(OWNER), {
                    grantIds: kind === "grant" ? [id] : [],
                    packageIds: kind === "package" ? [id] : [],
                  })
                : kind === "grant"
                  ? revokeGrant(id)
                  : revokeGrantPackage(id);
            removing.catch(() => undefined);
            await waitUntilBlockedOnAdvisoryLock();

            release();
            const exchanged = await exchanging;
            assert.equal(typeof exchanged.refresh_token, "string", "premise: the exchange made its family");
            // The family is committed. Rotating its token now must wait for the removal, not hold it against the removal.
            const rotating = exchangeOAuthRefreshToken({
              clientId: OAUTH_CLIENT_ID,
              refreshToken: exchanged.refresh_token as string,
            });
            rotating.catch(() => undefined);
            await removing;
            await assert.rejects(rotating, (error: unknown) => {
              assert.notEqual((error as { code?: string }).code, "40P01", "a deadlock ended it");
              return true;
            });

            const column = kind === "grant" ? "grant_id" : "package_id";
            const active = await postgresQuery<{ n: number }>(
              `SELECT count(*)::int AS n FROM oauth_refresh_tokens WHERE ${column} = $1 AND status = 'active'`,
              [id]
            );
            assert.equal(active.rows[0]?.n, 0, "the family the first exchange made is ended too");
          } finally {
            __setAfterCodeExchangeFamilyForTest(null);
            await closeStorage(spec);
          }
        }
      );
    });
  }
}

test("Postgres code exchange after a committed removal makes no family", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_test_first_family_after_${process.pid}`,
    },
    async (pgUrl) => {
      const spec = { backend: "postgres" as const, pgUrl, sqlitePath: ":memory:" };
      await openStorage(spec);
      try {
        await seedBase();
        const approved = await approveAndStageOAuthRequest(spec);
        const delivery = await issueOAuthAuthorizationCodeForDeviceCode(approved.deviceCode, approved);
        await revokeGrant(approved.grantId);
        await assert.rejects(
          exchangeOAuthAuthorizationCode({
            clientId: OAUTH_CLIENT_ID,
            code: delivery?.code,
            codeVerifier: approved.pkce.verifier,
            redirectUri: OAUTH_REDIRECT_URI,
          })
        );
        const rows = await postgresQuery<{ n: number }>(
          "SELECT count(*)::int AS n FROM oauth_refresh_tokens WHERE grant_id = $1",
          [approved.grantId]
        );
        assert.equal(rows.rows[0]?.n, 0, "no refresh family for a revoked grant");
      } finally {
        await closeStorage(spec);
      }
    }
  );
});
