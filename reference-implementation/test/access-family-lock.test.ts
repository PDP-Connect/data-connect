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
import { AsyncLocalStorage } from "node:async_hooks";
import test, { mock } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Client, type PoolClient } from "pg";

import {
  __setAfterRefreshSuccessorForTest,
  endAppAccess,
  exchangeOAuthAuthorizationCode,
  exchangeOAuthRefreshToken,
  issueOAuthAuthorizationCodeForDeviceCode,
  revokeGrant,
  revokeGrantPackage,
} from "../server/auth.ts";
import { closePostgresStorage, getPostgresPool, postgresQuery } from "../server/postgres-storage.ts";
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

async function backendPid(client: Pick<PoolClient, "query">): Promise<number> {
  const { rows: [row] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  assert.ok(row && Number.isInteger(row.pid) && row.pid > 0);
  return row.pid;
}

/** Observe the connection checked out for the removal itself, not a separate pool.query session. */
function startRemovalWithBackend(start: () => Promise<unknown>) {
  const pool = getPostgresPool();
  const connect = pool.connect.bind(pool) as typeof pool.connect;
  type ConnectCallback = Parameters<typeof pool.connect>[0];
  const inRemoval = new AsyncLocalStorage<boolean>();
  let reportPid: (pid: number) => void = () => undefined;
  const capturedPid = new Promise<number>((resolve) => { reportPid = resolve; });

  function trackedConnect(): Promise<PoolClient>;
  function trackedConnect(callback: ConnectCallback): void;
  function trackedConnect(callback?: ConnectCallback): Promise<PoolClient> | void {
    // pool.query uses callback checkouts (including the removal's initial reads); the transaction uses a promise.
    if (callback) return connect(callback);
    if (!inRemoval.getStore()) return connect();
    return connect().then(async (client) => {
      try {
        reportPid(await backendPid(client));
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      }
    });
  }
  const observer = mock.method(pool, "connect", trackedConnect);
  const removing = inRemoval.run(true, start);
  const pid = Promise.race([
    capturedPid,
    removing.then(() => assert.fail("the removal completed without checking out its transaction backend")),
  ]);
  return { removing, pid, restore: () => observer.mock.restore() };
}

async function waitForWaitingLockTypes(pid: number, message: string): Promise<string[]> {
  const until = Date.now() + 10_000;
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: Poll for observable lock state, not a timed ordering assumption.
    const waiting = await postgresQuery<{ locktype: string }>(
      "SELECT locktype FROM pg_locks WHERE NOT granted AND pid = $1 ORDER BY locktype",
      [pid]
    );
    if (waiting.rows.length) return waiting.rows.map((row) => row.locktype);
    assert.ok(Date.now() < until, message);
    await setTimeout(10);
  }
}

async function waitUntilBlockedOnAdvisoryLock(pid: number): Promise<void> {
  assert.deepEqual(
    await waitForWaitingLockTypes(pid, "the removal never blocked behind the paused rotation"),
    ["advisory"],
    "the removal must wait for the family lock and no other lock of its own"
  );
}

/** An unrelated writer and concurrent index build in this test's disposable database. */
async function startUnrelatedVirtualXidWaiter(pgUrl: string) {
  await postgresQuery("CREATE TABLE access_family_lock_noise (value int)");
  // Independent clients keep the removal and its observer from contending for pool slots with the fixture.
  const writer = new Client({ connectionString: pgUrl });
  const indexer = new Client({ connectionString: pgUrl });
  let indexing: Promise<unknown> | undefined;
  const close = async () => {
    // Closing both sessions releases the writer and abandons any index work regardless of where setup failed.
    await Promise.allSettled([writer.end(), indexer.end()]);
    await indexing?.catch(() => undefined);
  };
  try {
    await writer.connect();
    await indexer.connect();
    const writerPid = await backendPid(writer);
    const pid = await backendPid(indexer);
    await writer.query("BEGIN");
    // Concurrent indexing's table lock is compatible with this, but its pre-build writer drain waits on the writer's virtual transaction.
    await writer.query("LOCK TABLE access_family_lock_noise IN ROW EXCLUSIVE MODE");
    indexing = indexer.query("CREATE INDEX CONCURRENTLY access_family_lock_noise_idx ON access_family_lock_noise (value)");
    void indexing.catch(() => undefined);
    assert.deepEqual(
      await waitForWaitingLockTypes(pid, "the unrelated indexer never waited for its fixture writer"),
      ["virtualxid"]
    );
    const blockers = await postgresQuery<{ held_by_writer: boolean }>(
      "SELECT $2::integer = ANY(pg_blocking_pids($1)) AS held_by_writer",
      [pid, writerPid]
    );
    assert.equal(blockers.rows[0]?.held_by_writer, true);
    return { pid, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function assertLegacyObserverCountedNoise(removalPid: number, unrelatedPid: number): Promise<void> {
  assert.notEqual(removalPid, unrelatedPid);
  const legacy = await postgresQuery<{ pid: number; locktype: string }>(
    // The old filter, restricted to the fixture's two PIDs so this assertion never depends on other suites.
    "SELECT pid, locktype FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid() AND pid = ANY($1::int[]) ORDER BY locktype",
    [[removalPid, unrelatedPid]]
  );
  assert.deepEqual(legacy.rows, [
    { pid: removalPid, locktype: "advisory" },
    { pid: unrelatedPid, locktype: "virtualxid" },
  ]);
}

for (const kind of ["grant", "package"] as const) {
  for (const removal of ["endAppAccess", "cascade"] as const) {
    test(`Postgres ${kind} ${removal}: removal waits for a rotation that has published its successor, then ends it`, {
      skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
    }, async (t) => {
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
            void rotating.catch(() => undefined);
            let unrelated: Awaited<ReturnType<typeof startUnrelatedVirtualXidWaiter>> | undefined;
            let tracked: ReturnType<typeof startRemovalWithBackend> | undefined;
            let removalPid: number | undefined;
            let observedRemoval = false;
            let removalPending = false;
            try {
              await Promise.race([
                atSuccessor,
                rotating.then(() => assert.fail("the rotation completed without publishing its paused successor")),
              ]);
              __setAfterRefreshSuccessorForTest(null);
              if (kind === "package" && removal === "cascade") {
                unrelated = await startUnrelatedVirtualXidWaiter(pgUrl);
              }

              tracked = startRemovalWithBackend(() =>
                removal === "endAppAccess"
                  ? endAppAccess(scopeFor(OWNER), {
                      grantIds: kind === "grant" ? [id] : [],
                      packageIds: kind === "package" ? [id] : [],
                    })
                  : kind === "grant" ? revokeGrant(id) : revokeGrantPackage(id)
              );
              const removing = tracked.removing;
              removalPending = true;
              void removing.then(
                () => { removalPending = false; },
                () => { removalPending = false; }
              );
              removalPid = await tracked.pid;
              await waitUntilBlockedOnAdvisoryLock(removalPid);
              if (unrelated) await assertLegacyObserverCountedNoise(removalPid, unrelated.pid);
              observedRemoval = true;

              release();
              // The rotation looks at its grant once more before it answers. If the removal has ended the grant by then,
              // the answer is a refusal and nobody gets the successor. Any other failure is a fault.
              const rotated = await rotating.catch(async (error: unknown) => {
                assert.equal(kind, "grant");
                assert.equal((error as { code?: string }).code, "invalid_grant");
                const grant = await postgresQuery<{ status: string }>("SELECT status FROM grants WHERE grant_id = $1", [id]);
                assert.notEqual(grant.rows[0]?.status, "active", "a rotation was refused though its grant had not ended");
                t.diagnostic("the removal ended the grant before the rotation answered; no second rotation ran");
                return null;
              });
              // The successor is committed. Rotating it now must wait for the removal, not hold it against the removal.
              const rotatingSuccessor = rotated
                ? exchangeOAuthRefreshToken({ clientId: OAUTH_CLIENT_ID, refreshToken: rotated.refresh_token })
                : null;
              void rotatingSuccessor?.catch(() => undefined);
              await removing;
              if (rotatingSuccessor) {
                await assert.rejects(rotatingSuccessor, (error: unknown) => {
                  assert.notEqual((error as { code?: string }).code, "40P01", "a deadlock ended it");
                  return true;
                });
              }

              const column = kind === "grant" ? "grant_id" : "package_id";
              const active = await postgresQuery<{ n: number }>(
                `SELECT count(*)::int AS n FROM oauth_refresh_tokens WHERE ${column} = $1 AND status = 'active'`,
                [id]
              );
              assert.equal(active.rows[0]?.n, 0, "the successor the rotation published is ended too");
            } finally {
              // A failed observation cannot leave the fixture's rotation or removal waiting during database teardown.
              if (!observedRemoval && removalPending && removalPid !== undefined) {
                await postgresQuery("SELECT pg_cancel_backend($1)", [removalPid]).catch(() => undefined);
              }
              release();
              tracked?.restore();
              await Promise.allSettled([rotating, tracked?.removing, unrelated?.close()]);
            }
          } finally {
            __setAfterRefreshSuccessorForTest(null);
            await closeStorage(spec);
          }
        }
      );
    });
  }
}
