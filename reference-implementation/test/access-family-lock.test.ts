// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A rotation publishes a successor refresh row while the owner removes the app's access. The removal's first
 * look at the refresh rows (READ COMMITTED) does not include a successor that is not yet committed, so a removal
 * that only locks the rows it saw can later hold the grant while it needs the successor, which a rotation of that
 * successor holds while it needs the grant. The removal must therefore wait for the refresh family's advisory
 * lock, which rotation holds from its first statement to commit, before it reads any refresh row. The model is
 * `docs/formal/access-lock-order/AccessFamilyLock.tla`.
 *
 * The rotation here is the real `exchangeOAuthRefreshToken`, paused by a test hook after it has inserted the
 * successor and before it commits. The removal is the real one (`endAppAccess`, `revokeGrant`,
 * `revokeGrantPackage`). Requires PDPP_TEST_POSTGRES_URL.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  __setAfterRefreshSuccessorForTest,
  endAppAccess,
  exchangeOAuthAuthorizationCode,
  exchangeOAuthRefreshToken,
  issueOAuthAuthorizationCodeForDeviceCode,
  revokeGrant,
  revokeGrantPackage,
} from "../server/auth.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  approveAndStageOAuthRequest,
  closeStorage,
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
    // pg_locks is cluster-wide; another test database may have an unrelated transaction wait.
    // biome-ignore lint/performance/noAwaitInLoops: Poll until the database shows the removal waiting.
    const waiting = await postgresQuery<{ locktype: string }>(
      `SELECT waiting.locktype
       FROM pg_locks AS waiting
       WHERE waiting.locktype = 'advisory'
         AND NOT waiting.granted
         AND waiting.pid <> pg_backend_pid()
         AND waiting.database = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND EXISTS (
           SELECT 1 FROM pg_locks AS held
           WHERE held.locktype = waiting.locktype
             AND held.database = waiting.database
             AND held.classid = waiting.classid
             AND held.objid = waiting.objid
             AND held.objsubid = waiting.objsubid
             AND held.granted
             AND held.pid <> waiting.pid
         )`
    );
    if (waiting.rows.length) {
      assert.deepEqual(
        waiting.rows.map((row) => row.locktype),
        ["advisory"],
        "the removal must wait for one advisory family lock in this test database"
      );
      return;
    }
    assert.ok(Date.now() < until, "the removal never waited for the paused rotation's advisory family lock");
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
            try {
              await waitUntilBlockedOnAdvisoryLock();
            } finally {
              release();
            }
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
