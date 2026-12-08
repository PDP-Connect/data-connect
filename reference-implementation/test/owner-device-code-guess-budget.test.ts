// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The code-only budget of an owner's device approvals (a user code typed with no approval_id, which names no
// request when it is wrong) lives in the database, one window row per owner. `reserve` takes a place with one
// conditional upsert whose WHERE clause is the limit, and `refund` gives a place back within the same window.
// RFC 8628 section 5.1 asks for rate limiting of user-code entry.
//
// Risk: a budget in process memory is reset by a restart or an eviction and is per process, so there is no
// deployment-wide bound; a check followed by a write lets racing callers overspend.
// Oracle: whether each reservation is admitted, and the window row read straight from the database, on SQLite
// and on PostgreSQL. The same scenarios run on each; PostgreSQL also runs the reservations over many pool
// connections at once, as several server processes would.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  OWNER_DEVICE_CODE_GUESS_MAX,
  OWNER_DEVICE_CODE_GUESS_WINDOW_SECONDS,
  reserveOwnerDeviceCodeGuess,
} from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

interface Backend {
  /** Move the owner's window start back, as if it began `seconds` ago. */
  ageWindow: (owner: string, seconds: number) => Promise<void>;
  window: (owner: string) => Promise<{ reserved: number } | undefined>;
}

const admitted = (reservations: { admitted: boolean }[]) => reservations.filter((r) => r.admitted).length;
type Reservation = Awaited<ReturnType<typeof reserveOwnerDeviceCodeGuess>>;

async function runScenarios(backend: Backend) {
  assert.equal(OWNER_DEVICE_CODE_GUESS_MAX, 5);
  assert.equal(OWNER_DEVICE_CODE_GUESS_WINDOW_SECONDS, 600);

  // 1. Five places per owner per window; the sixth is refused and changes nothing; owners are independent.
  {
    const first = [];
    for (let i = 0; i < 6; i += 1) first.push(await reserveOwnerDeviceCodeGuess("owner-a"));
    assert.deepEqual(
      first.map((r) => r.admitted),
      [true, true, true, true, true, false]
    );
    assert.deepEqual(await backend.window("owner-a"), { reserved: 5 }, "a refused reservation takes nothing");
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-b")).admitted, true);
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-a")).admitted, false);
  }

  // 1b. A refused reservation says how long until the window ends, on the database's clock, so a page can tell
  // the owner when to try again.
  {
    for (let i = 0; i < 5; i += 1) await reserveOwnerDeviceCodeGuess("owner-t");
    await backend.ageWindow("owner-t", 100);
    const refused = (await reserveOwnerDeviceCodeGuess("owner-t")) as Reservation & { retryAfterSeconds?: number };
    assert.equal(refused.admitted, false);
    const left = OWNER_DEVICE_CODE_GUESS_WINDOW_SECONDS - 100;
    assert.ok(
      typeof refused.retryAfterSeconds === "number" && refused.retryAfterSeconds <= left && refused.retryAfterSeconds >= left - 3,
      `retryAfterSeconds ${refused.retryAfterSeconds} should be about ${left}`
    );
    const granted = (await reserveOwnerDeviceCodeGuess("owner-never")) as Reservation & { retryAfterSeconds?: number };
    assert.equal(granted.retryAfterSeconds, undefined, "an admitted reservation has no wait");
  }

  // 2. A refund gives a place back; a second refund of the same reservation gives nothing more.
  {
    const held = [];
    for (let i = 0; i < 5; i += 1) held.push(await reserveOwnerDeviceCodeGuess("owner-c"));
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-c")).admitted, false);
    await held[0]?.refund();
    await held[0]?.refund();
    assert.deepEqual(await backend.window("owner-c"), { reserved: 4 });
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-c")).admitted, true);
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-c")).admitted, false);
    // A refused reservation has nothing to give back.
    const refused = await reserveOwnerDeviceCodeGuess("owner-c");
    assert.equal(refused.admitted, false);
    await refused.refund();
    assert.deepEqual(await backend.window("owner-c"), { reserved: 5 });
  }

  // 3. The window ends by itself: the next reservation starts a new window. A refund from the old window
  // does not touch the new one.
  {
    const held = [];
    for (let i = 0; i < 5; i += 1) held.push(await reserveOwnerDeviceCodeGuess("owner-d"));
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-d")).admitted, false);
    await backend.ageWindow("owner-d", OWNER_DEVICE_CODE_GUESS_WINDOW_SECONDS - 5);
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-d")).admitted, false, "still inside the window");
    await backend.ageWindow("owner-d", 10);
    const fresh = await reserveOwnerDeviceCodeGuess("owner-d");
    assert.equal(fresh.admitted, true, "the window ended");
    assert.deepEqual(await backend.window("owner-d"), { reserved: 1 });
    // The test's clock has not moved, so the new window starts in the same second as the old one did. Shift it
    // later by hand, as real time would have, so the two windows have different starts.
    await backend.ageWindow("owner-d", -700);
    await held[0]?.refund();
    assert.deepEqual(await backend.window("owner-d"), { reserved: 1 }, "an old-window refund changes nothing");
    await backend.ageWindow("owner-d", 700);
    await fresh.refund();
    assert.deepEqual(await backend.window("owner-d"), { reserved: 0 });
  }

  // 4. Racing callers cannot overspend: twenty at once, exactly five places.
  {
    const racing = await Promise.all(Array.from({ length: 20 }, () => reserveOwnerDeviceCodeGuess("owner-e")));
    assert.equal(admitted(racing), 5);
    assert.deepEqual(await backend.window("owner-e"), { reserved: 5 });
    // And refunds racing reservations never leave more than the limit reserved.
    await Promise.all(racing.filter((r) => r.admitted).map((r) => r.refund()));
    assert.deepEqual(await backend.window("owner-e"), { reserved: 0 });
    const again = await Promise.all(Array.from({ length: 20 }, () => reserveOwnerDeviceCodeGuess("owner-e")));
    assert.equal(admitted(again), 5);
  }

  // 5. Racing callers at a window rollover: the first to arrive starts the new window, the rest count in it.
  // Neither a lost update (two racers both "start" the window at one) nor a double reset may let more than the
  // limit through.
  {
    const filled = [];
    for (let i = 0; i < 5; i += 1) filled.push(await reserveOwnerDeviceCodeGuess("owner-f"));
    await backend.ageWindow("owner-f", OWNER_DEVICE_CODE_GUESS_WINDOW_SECONDS + 5);
    const racing = await Promise.all(Array.from({ length: 20 }, () => reserveOwnerDeviceCodeGuess("owner-f")));
    assert.equal(admitted(racing), 5, "a new window admits exactly five of twenty racers");
    assert.deepEqual(await backend.window("owner-f"), { reserved: 5 });
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-f")).admitted, false);

    for (let i = 0; i < 5; i += 1) await reserveOwnerDeviceCodeGuess("owner-g");
    await backend.ageWindow("owner-g", OWNER_DEVICE_CODE_GUESS_WINDOW_SECONDS + 5);
    const pair = await Promise.all([reserveOwnerDeviceCodeGuess("owner-g"), reserveOwnerDeviceCodeGuess("owner-g")]);
    assert.deepEqual(
      pair.map((r) => r.admitted),
      [true, true],
      "both racers at the rollover are admitted"
    );
    assert.deepEqual(await backend.window("owner-g"), { reserved: 2 }, "and both are counted: no lost update");
    // The old window's places refund into nothing; the new window's two refund cleanly.
    await Promise.all(pair.map((r) => r.refund()));
    assert.deepEqual(await backend.window("owner-g"), { reserved: 0 });
  }
}

test("owner-device code-guess budget on SQLite", async () => {
  initDb(":memory:");
  try {
    await runScenarios({
      ageWindow: (owner, seconds) => {
        getDb()
          .prepare("UPDATE owner_device_code_guesses SET window_started_at = window_started_at - ? WHERE owner_subject_id = ?")
          .run(seconds, owner);
        return Promise.resolve();
      },
      window: (owner) =>
        Promise.resolve(
          getDb().prepare("SELECT reserved FROM owner_device_code_guesses WHERE owner_subject_id = ?").get(owner) as
            | { reserved: number }
            | undefined
        ),
    });
  } finally {
    closeDb();
  }
});

test("owner-device code-guess budget survives a restart on SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "owner-device-code-guess-"));
  const path = join(directory, "ref.sqlite");
  try {
    initDb(path);
    for (let i = 0; i < 5; i += 1) assert.equal((await reserveOwnerDeviceCodeGuess("owner-r")).admitted, true);
    closeDb();
    initDb(path);
    assert.equal((await reserveOwnerDeviceCodeGuess("owner-r")).admitted, false, "the window outlived the process");
  } finally {
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("owner-device code-guess budget on PostgreSQL", {
  skip: TEST_POSTGRES_URL
    ? false
    : "PDPP_TEST_POSTGRES_URL is unset; run with PDPP_TEST_PROFILE=postgres to cover the PostgreSQL backend",
}, async () => {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_owner_device_guess_${randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await runScenarios({
        ageWindow: async (owner, seconds) => {
          await postgresQuery(
            "UPDATE owner_device_code_guesses SET window_started_at = window_started_at - $1 WHERE owner_subject_id = $2",
            [seconds, owner]
          );
        },
        window: async (owner) => {
          const row = (
            await postgresQuery<{ reserved: number }>(
              "SELECT reserved FROM owner_device_code_guesses WHERE owner_subject_id = $1",
              [owner]
            )
          ).rows[0];
          return row ? { reserved: Number(row.reserved) } : undefined;
        },
      });
      // The window outlives the storage connection: after a restart, the owner is still at the limit.
      for (let i = 0; i < 5; i += 1) assert.equal((await reserveOwnerDeviceCodeGuess("owner-r")).admitted, true);
      await closePostgresStorage();
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      assert.equal((await reserveOwnerDeviceCodeGuess("owner-r")).admitted, false, "the window outlived the process");
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});
