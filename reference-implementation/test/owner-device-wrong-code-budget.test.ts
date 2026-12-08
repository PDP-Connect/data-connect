// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The wrong-code budget of an owner-device request lives on the request's own row and is changed by one
// conditional update: it counts only while the row is pending, unexpired and under the limit, and the fifth
// wrong code moves the row to 'expired' in the same statement. Approval is a conditional update on 'pending',
// so exactly one of "approve" and "the fifth wrong code" wins. RFC 8628 section 5.1 asks for this limit.
//
// Risk: a count kept outside the request (process memory) could be reset or evicted while the request is still
// pending, and a read followed by a write could let a right code and the fifth wrong code both succeed.
// Oracle: the row (status, wrong_attempts, token_id) and the tokens table, read straight from the database,
// on SQLite and on PostgreSQL. Run scenarios: the same list on each backend.
//
// Scheduling: PostgreSQL holds the approval transaction open with the approval fault hook (the row is locked
// FOR UPDATE) and fires the fifth wrong code at it, so the order is controlled, not hoped for. SQLite runs the
// write inside one synchronous transaction in this process, so there the two orders are run one after the other.

import { scopeFor } from "./helpers/scope-for.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import {
  approveOwnerDeviceAuthorization,
  denyOwnerDeviceAuthorization,
  initiateOwnerDeviceAuthorization,
  OWNER_DEVICE_MAX_WRONG_CODES,
  recordOwnerDeviceWrongCode,
  seedPreRegisteredClients,
} from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CLIENT_ID = "owner_device_wrong_code_client";
const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

interface Started {
  approvalId: string;
  deviceCode: string;
  userCode: string;
}
interface RowState {
  status: string;
  token_id: string | null;
  wrong_attempts: number;
}

interface Backend {
  name: string;
  expireByClock: (deviceCode: string) => Promise<void>;
  ownerTokens: () => Promise<number>;
  row: (deviceCode: string) => Promise<RowState>;
  /** Hold an approval of `userCode` open mid-transaction, if the backend can; null when it cannot. */
  pausedApproval: ((userCode: string) => Promise<{ finish: () => Promise<unknown>; reachedLock: Promise<void> }>) | null;
}

async function startRequest(backend: Backend): Promise<Started> {
  const started = await initiateOwnerDeviceAuthorization(CLIENT_ID, { expiresIn: 300, interval: 1 });
  const deviceCode = String(started.device_code);
  const found = await backend.row(deviceCode);
  assert.equal(found.status, "pending");
  return {
    approvalId: await approvalIdOf(backend, deviceCode),
    deviceCode,
    userCode: String(started.user_code),
  };
}

async function approvalIdOf(backend: Backend, deviceCode: string): Promise<string> {
  if (backend.name === "sqlite") {
    return (getDb().prepare("SELECT approval_id FROM owner_device_auth WHERE device_code = ?").get(deviceCode) as {
      approval_id: string;
    }).approval_id;
  }
  return (
    await postgresQuery<{ approval_id: string }>("SELECT approval_id FROM owner_device_auth WHERE device_code = $1", [
      deviceCode,
    ])
  ).rows[0]?.approval_id as string;
}

async function wrongCodes(approvalId: string, times: number) {
  const results = [];
  for (let i = 0; i < times; i += 1) results.push(await recordOwnerDeviceWrongCode(approvalId));
  return results;
}

async function rejectsWithNotFound(promise: Promise<unknown>) {
  await assert.rejects(promise, (err: unknown) => err instanceof Error && "code" in err && err.code === "not_found");
}

/** Give work that is already queued a few turns to run, without one long sleep. */
async function letPendingWorkRun(turns = 10) {
  for (let turn = 0; turn < turns; turn += 1) await new Promise((resolve) => setTimeout(resolve, 10));
}

/** Poll the database's clock until it is past `targetMs`, failing after a deadline rather than waiting forever. */
async function untilDatabaseClockPast(
  client: { query: (sql: string, values: unknown[]) => Promise<{ rows: { past: boolean }[] }> },
  targetMs: number
) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { rows } = await client.query("SELECT clock_timestamp() > to_timestamp($1::double precision / 1000.0) AS past", [targetMs]);
    if (rows[0]?.past) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the database clock never passed the expiry");
}

async function runScenarios(backend: Backend) {
  assert.equal(OWNER_DEVICE_MAX_WRONG_CODES, 5);

  // 1. The fifth wrong code closes the request in the same statement; nothing counts or approves after that.
  {
    const r = await startRequest(backend);
    assert.deepEqual(await wrongCodes(r.approvalId, 4), [
      { closed: false },
      { closed: false },
      { closed: false },
      { closed: false },
    ]);
    assert.deepEqual(await backend.row(r.deviceCode), { status: "pending", token_id: null, wrong_attempts: 4 });
    assert.deepEqual(await recordOwnerDeviceWrongCode(r.approvalId), { closed: true });
    assert.deepEqual(await backend.row(r.deviceCode), { status: "expired", token_id: null, wrong_attempts: 5 });
    assert.equal(await recordOwnerDeviceWrongCode(r.approvalId), null, "a closed request is not counted again");
    assert.equal((await backend.row(r.deviceCode)).wrong_attempts, 5);
    await rejectsWithNotFound(approveOwnerDeviceAuthorization(r.userCode, scopeFor("owner_local"), { approvalId: r.approvalId }));
    assert.equal(await backend.ownerTokens(), 0, "the right code approves nothing once the request is closed");
  }

  // 2. A request past its expiry is not counted (the update changes nothing) and is not approved.
  {
    const r = await startRequest(backend);
    await backend.expireByClock(r.deviceCode);
    assert.equal(await recordOwnerDeviceWrongCode(r.approvalId), null);
    assert.equal((await backend.row(r.deviceCode)).wrong_attempts, 0);
    await rejectsWithNotFound(approveOwnerDeviceAuthorization(r.userCode, scopeFor("owner_local"), { approvalId: r.approvalId }));
    assert.equal(await backend.ownerTokens(), 0);
    assert.equal((await backend.row(r.deviceCode)).status, "expired");
  }

  // 3. A request already approved or denied is not counted either.
  {
    const approved = await startRequest(backend);
    await approveOwnerDeviceAuthorization(approved.userCode, scopeFor("owner_local"), { approvalId: approved.approvalId });
    assert.equal(await recordOwnerDeviceWrongCode(approved.approvalId), null);
    assert.deepEqual(
      { attempts: (await backend.row(approved.deviceCode)).wrong_attempts, status: (await backend.row(approved.deviceCode)).status },
      { attempts: 0, status: "approved" }
    );
    const denied = await startRequest(backend);
    await denyOwnerDeviceAuthorization(denied.userCode, scopeFor("owner_local"));
    assert.equal(await recordOwnerDeviceWrongCode(denied.approvalId), null);
    assert.equal((await backend.row(denied.deviceCode)).status, "denied");
  }

  // 4. Counts are per request: another request's wrong codes do not close this one.
  {
    const a = await startRequest(backend);
    const b = await startRequest(backend);
    await wrongCodes(a.approvalId, 5);
    assert.equal((await backend.row(a.deviceCode)).status, "expired");
    assert.deepEqual(await backend.row(b.deviceCode), { status: "pending", token_id: null, wrong_attempts: 0 });
  }

  // 5. Right code first, then the fifth wrong code: the approval stands and the late wrong code changes nothing.
  {
    const r = await startRequest(backend);
    await wrongCodes(r.approvalId, 4);
    await approveOwnerDeviceAuthorization(r.userCode, scopeFor("owner_local"), { approvalId: r.approvalId });
    assert.equal(await recordOwnerDeviceWrongCode(r.approvalId), null);
    const after = await backend.row(r.deviceCode);
    assert.equal(after.status, "approved");
    assert.ok(after.token_id);
    assert.equal(after.wrong_attempts, 4);
  }

  // 6. Fifth wrong code first, then the right code: the request is closed and nothing is approved.
  {
    const tokensBefore = await backend.ownerTokens();
    const r = await startRequest(backend);
    await wrongCodes(r.approvalId, 4);
    assert.deepEqual(await recordOwnerDeviceWrongCode(r.approvalId), { closed: true });
    await rejectsWithNotFound(approveOwnerDeviceAuthorization(r.userCode, scopeFor("owner_local"), { approvalId: r.approvalId }));
    assert.deepEqual(await backend.row(r.deviceCode), { status: "expired", token_id: null, wrong_attempts: 5 });
    assert.equal(await backend.ownerTokens(), tokensBefore);
  }

  // 7. Both at once, started together in each order: exactly one wins, and the row says which.
  for (const approveFirst of [true, false]) {
    const tokensBefore = await backend.ownerTokens();
    const r = await startRequest(backend);
    await wrongCodes(r.approvalId, 4);
    const approve = () =>
      approveOwnerDeviceAuthorization(r.userCode, scopeFor("owner_local"), { approvalId: r.approvalId }).then(
        () => "approved" as const,
        () => "refused" as const
      );
    const fifth = () => recordOwnerDeviceWrongCode(r.approvalId);
    const [a, w] = approveFirst
      ? await Promise.all([approve(), fifth()])
      : await Promise.all([fifth().then((x) => x), approve()]).then(([x, y]) => [y, x] as const);
    const row = await backend.row(r.deviceCode);
    if (a === "approved") {
      assert.equal(w, null, "the late wrong code changed nothing");
      assert.equal(row.status, "approved");
      assert.equal(await backend.ownerTokens(), tokensBefore + 1);
    } else {
      assert.deepEqual(w, { closed: true });
      assert.equal(row.status, "expired");
      assert.equal(await backend.ownerTokens(), tokensBefore);
    }
  }

  // 8. Controlled scheduling: the approval is held open mid-transaction with the row locked, and the fifth
  // wrong code is fired at it. It must wait for the approval, then change nothing; the approval wins.
  if (backend.pausedApproval) {
    const r = await startRequest(backend);
    await wrongCodes(r.approvalId, 4);
    const held = await backend.pausedApproval(r.userCode);
    let settled = false;
    const fifth = recordOwnerDeviceWrongCode(r.approvalId).then((x) => {
      settled = true;
      return x;
    });
    await letPendingWorkRun();
    assert.equal(settled, false, "the fifth wrong code waits for the approval that holds the row");
    await held.finish();
    assert.equal(await fifth, null);
    const row = await backend.row(r.deviceCode);
    assert.equal(row.status, "approved");
    assert.equal(row.wrong_attempts, 4);
  }
}

test("owner-device wrong-code budget on SQLite", async () => {
  initDb(":memory:");
  try {
    await seedPreRegisteredClients([
      { client_id: CLIENT_ID, metadata: { client_name: "Wrong Code Client", token_endpoint_auth_method: "none" } },
    ]);
    await runScenarios({
      expireByClock: (deviceCode) => {
        getDb()
          .prepare("UPDATE owner_device_auth SET expires_at = ? WHERE device_code = ?")
          .run(new Date(Date.now() - 1000).toISOString(), deviceCode);
        return Promise.resolve();
      },
      name: "sqlite",
      ownerTokens: () =>
        Promise.resolve(
          (getDb().prepare("SELECT COUNT(*) AS n FROM tokens WHERE client_id = ? AND token_kind = 'owner'").get(CLIENT_ID) as {
            n: number;
          }).n
        ),
      pausedApproval: null,
      row: (deviceCode) =>
        Promise.resolve(
          getDb()
            .prepare("SELECT status, token_id, wrong_attempts FROM owner_device_auth WHERE device_code = ?")
            .get(deviceCode) as RowState
        ),
    });
  } finally {
    closeDb();
  }
});

test("owner-device wrong_attempts is added to an existing SQLite database with zero for old rows", async () => {
  const directory = mkdtempSync(join(tmpdir(), "owner-device-wrong-attempts-"));
  const path = join(directory, "ref.sqlite");
  try {
    initDb(path);
    await seedPreRegisteredClients([
      { client_id: CLIENT_ID, metadata: { client_name: "Wrong Code Client", token_endpoint_auth_method: "none" } },
    ]);
    const started = await initiateOwnerDeviceAuthorization(CLIENT_ID, { expiresIn: 300, interval: 1 });
    getDb().exec("ALTER TABLE owner_device_auth DROP COLUMN wrong_attempts");
    closeDb();
    initDb(path);
    const row = getDb()
      .prepare("SELECT status, wrong_attempts FROM owner_device_auth WHERE device_code = ?")
      .get(String(started.device_code)) as { status: string; wrong_attempts: number };
    assert.deepEqual(row, { status: "pending", wrong_attempts: 0 });
  } finally {
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("owner-device wrong-code budget on PostgreSQL", {
  skip: TEST_POSTGRES_URL
    ? false
    : "PDPP_TEST_POSTGRES_URL is unset; run with PDPP_TEST_PROFILE=postgres to cover the PostgreSQL backend",
}, async () => {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_owner_device_wrong_${randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await seedPreRegisteredClients([
        { client_id: CLIENT_ID, metadata: { client_name: "Wrong Code Client", token_endpoint_auth_method: "none" } },
      ]);
      const pgBackend: Backend = {
        expireByClock: async (deviceCode) => {
          await postgresQuery("UPDATE owner_device_auth SET expires_at = $1 WHERE device_code = $2", [
            new Date(Date.now() - 1000).toISOString(),
            deviceCode,
          ]);
        },
        name: "postgres",
        ownerTokens: async () =>
          Number(
            (
              await postgresQuery<{ n: string }>(
                "SELECT COUNT(*)::text AS n FROM tokens WHERE client_id = $1 AND token_kind = 'owner'",
                [CLIENT_ID]
              )
            ).rows[0]?.n
          ),
        pausedApproval: async (userCode) => {
          let reachedLock: () => void = () => undefined;
          const reached = new Promise<void>((resolve) => {
            reachedLock = resolve;
          });
          let release: () => void = () => undefined;
          const resumed = new Promise<void>((resolve) => {
            release = resolve;
          });
          const approval = approveOwnerDeviceAuthorization(userCode, scopeFor("owner_local"), {
            faultHook: async (stage) => {
              if (stage === "before_token_insert") {
                reachedLock();
                await resumed;
              }
            },
          });
          await reached;
          return {
            finish: async () => {
              release();
              return await approval;
            },
            reachedLock: reached,
          };
        },
        row: async (deviceCode) => {
          const result = await postgresQuery<{ status: string; token_id: string | null; wrong_attempts: number }>(
            "SELECT status, token_id, wrong_attempts FROM owner_device_auth WHERE device_code = $1",
            [deviceCode]
          );
          return result.rows[0] as RowState;
        },
      };
      await runScenarios(pgBackend);
      // Expiry is judged by the server's clock, read after the row lock is taken, not by a time sampled before
      // the wait: a wrong code that waits behind a lock while the request expires counts nothing.
      {
        const r = await startRequest(pgBackend);
        let counted: Promise<unknown> = Promise.resolve("never ran");
        await withPostgresTransaction(async (client) => {
          await client.query("SELECT 1 FROM owner_device_auth WHERE device_code = $1 FOR UPDATE", [r.deviceCode]);
          const expiresAtMs = Date.now() + 700;
          await client.query("UPDATE owner_device_auth SET expires_at = $1 WHERE device_code = $2", [
            new Date(expiresAtMs).toISOString(),
            r.deviceCode,
          ]);
          counted = recordOwnerDeviceWrongCode(r.approvalId);
          // Hold the lock until the database's own clock is past the expiry, polling with a deadline.
          await untilDatabaseClockPast(client, expiresAtMs);
        });
        assert.equal(await counted, null, "the request expired while the wrong code waited, so it counted nothing");
        assert.deepEqual(await pgBackend.row(r.deviceCode), { status: "pending", token_id: null, wrong_attempts: 0 });
      }
      // One clock: the server's, which wrote expires_at. A database clock that is years away from the server's (here
      // the server's clock is set back to 2020; the database keeps real time) must not change how long a request
      // lives, for a wrong code or for an approval.
      {
        mock.timers.enable({ apis: ["Date"], now: Date.parse("2020-01-01T00:00:00Z") });
        try {
          const early = await startRequest(pgBackend);
          assert.deepEqual(await recordOwnerDeviceWrongCode(early.approvalId), { closed: false }, "counted inside its lifetime");
          mock.timers.tick(60_000);
          await approveOwnerDeviceAuthorization(early.userCode, scopeFor("owner_local"));
          assert.equal((await pgBackend.row(early.deviceCode)).status, "approved");

          const late = await startRequest(pgBackend);
          mock.timers.tick(6 * 60_000);
          assert.equal(await recordOwnerDeviceWrongCode(late.approvalId), null, "past its lifetime by the server's clock");
          await assert.rejects(
            approveOwnerDeviceAuthorization(late.userCode, scopeFor("owner_local")),
            (err: unknown) => err instanceof Error && "code" in err && err.code === "not_found"
          );
        } finally {
          mock.timers.reset();
        }
      }
      // A database from before the column existed gains it, with zero for the old rows.
      const started = await initiateOwnerDeviceAuthorization(CLIENT_ID, { expiresIn: 300, interval: 1 });
      await postgresQuery("ALTER TABLE owner_device_auth DROP COLUMN wrong_attempts");
      await closePostgresStorage();
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const row = await postgresQuery<{ status: string; wrong_attempts: number }>(
        "SELECT status, wrong_attempts FROM owner_device_auth WHERE device_code = $1",
        [String(started.device_code)]
      );
      assert.deepEqual(row.rows[0], { status: "pending", wrong_attempts: 0 });
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});
