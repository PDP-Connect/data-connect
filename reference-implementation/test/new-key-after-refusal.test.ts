// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A key the provider refused can be replaced, whichever way the sync that found out was started.
 *
 * Risk: the refusal is not marked on the saved key. A different key is then turned away, because the server protects a
 * working key against replacement, and every later sync tries the refused key again. The opposite risk: a failure that
 * says nothing about the key, or a refusal of an earlier key, marks a key that works. Connectors that refuse without
 * the code leave no mark: after two refusals the source waits for another key, and must then take it.
 *
 * Oracle: the real server, its public routes and its own scheduler, on SQLite and on PostgreSQL. Only the connector
 * process is replaced: it ends with the error that the saved key names.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  databases,
  endsWith,
  endsWithoutApproval,
  endsWithOnRelease,
  errorCode,
  GMAIL,
  type Journey,
  STEAM,
  withJourney,
  YNAB,
} from "./helpers/account-journey.ts";

// The errors the connectors end with when the provider answers 401, as they are and with the code for a refused key.
const REFUSED = [
  [STEAM, "Steam did not accept the API key, so add a new one."],
  [YNAB, "YNAB did not accept the access token, so add a new one."],
] as const;
const refusal = (message: string) => ({ message, recovery_hint: "refresh_credentials", retryable: false });
const withCode = (message: string) => ({ code: "credential_rejected", ...refusal(message) });

const starts: readonly [string, (journey: Journey) => Promise<unknown>][] = [
  ["a sync the owner starts", (journey) => journey.sync()],
  ["a scheduled sync", (journey) => journey.scheduledSync()],
];

for (const [database, url, skip] of databases) {
  for (const [start, sync] of starts) {
    for (const [account, message] of REFUSED) {
      test(`${account.connector}: a key refused in ${start} can be replaced by a different one (${database})`, {
        skip,
      }, async () => {
        await withJourney(account, url, async (journey) => {
          await journey.store(endsWith(withCode(message)));
          await sync(journey);
          await journey.untilNoSyncRuns();
          assert.equal((await journey.storedKey())?.status, "rejected");
          assert.equal((await journey.storedKey())?.rejectionReason, message);

          const next = await journey.signIn("second-sign-in");
          assert.ok(next.status < 300, JSON.stringify(next.body));
          assert.equal(await journey.storedSecret(), "second-sign-in");
          assert.equal(await journey.sync(), "run.completed");
          assert.equal((await journey.storedKey())?.status, "active");
        });
      });
    }

    test(`a failure without the code marks nothing in ${start}, and the key stays protected (${database})`, {
      skip,
    }, async () => {
      await withJourney(STEAM, url, async (journey) => {
        const key = endsWith(refusal(REFUSED[0][1]));
        await journey.store(key);
        await sync(journey);
        await journey.untilNoSyncRuns();
        assert.equal((await journey.storedKey())?.status, "active");

        const next = await journey.signIn("second-sign-in");
        assert.equal(next.status, 409, JSON.stringify(next.body));
        assert.equal(errorCode(next), "static_secret_identity_unverified_replacement");
        assert.equal(await journey.storedSecret(), key);
      });
    });

    test(`a key saved while ${start} goes on is not marked for the key before it (${database})`, { skip }, async () => {
      await withJourney(STEAM, url, async (journey) => {
        const refused = endsWithOnRelease(withCode(REFUSED[0][1]));
        await journey.store(refused.key);
        const ended = sync(journey);
        await refused.untilASyncUsesIt();
        await journey.store("second-sign-in");
        refused.release();
        await ended;
        await journey.untilNoSyncRuns();
        assert.equal((await journey.storedKey())?.status, "active");
        assert.equal(await journey.storedSecret(), "second-sign-in");
      });
    });
  }

  for (const [account, message] of REFUSED) {
    test(`${account.connector}: a key refused without the code can be replaced after the second refusal, not after the first (${database})`, {
      skip,
    }, async () => {
      await withJourney(account, url, async (journey) => {
        const key = endsWith(refusal(message));
        await journey.store(key);
        await journey.scheduledSync();
        await journey.untilNoSyncRuns();
        assert.equal(await journey.waitsFor(), null);
        const early = await journey.signIn("second-sign-in");
        assert.equal(early.status, 409, JSON.stringify(early.body));
        assert.equal(errorCode(early), "static_secret_identity_unverified_replacement");
        assert.equal(await journey.storedSecret(), key);

        assert.equal(await journey.sync(), "run.failed");
        await journey.untilNoSyncRuns();
        assert.equal(await journey.waitsFor(), "key_refused");
        assert.equal((await journey.storedKey())?.status, "active");
        const next = await journey.signIn("second-sign-in");
        assert.ok(next.status < 300, JSON.stringify(next.body));
        assert.equal(await journey.storedSecret(), "second-sign-in");
        assert.equal(await journey.waitsFor(), null, "the new key ends the wait");
        assert.equal(await journey.sync(), "run.completed");
      });
    });
  }

  test(`a source that waits for another reason keeps its key (${database})`, { skip }, async () => {
    await withJourney(STEAM, url, async (journey) => {
      const key = endsWithoutApproval(refusal(REFUSED[0][1]));
      await journey.store(key);
      for (const nth of ["first", "second"]) {
        assert.equal(await journey.sync(), "run.failed", `the ${nth} refusal`);
        await journey.untilNoSyncRuns();
      }
      assert.equal(await journey.waitsFor(), "asked");
      const next = await journey.signIn("second-sign-in");
      assert.equal(errorCode(next), "static_secret_identity_unverified_replacement");
      assert.equal(await journey.storedSecret(), key);
    });
  });

  test(`a key for another account is turned away after two refusals (${database})`, { skip }, async () => {
    await withJourney(GMAIL, url, async (journey) => {
      const key = endsWith(refusal("Gmail did not accept the app password, so add a new one."));
      await journey.store(key);
      for (const nth of ["first", "second"]) {
        assert.equal(await journey.sync(), "run.failed", `the ${nth} refusal`);
        await journey.untilNoSyncRuns();
      }
      assert.equal(await journey.waitsFor(), "key_refused");
      const next = await journey.signIn("other-account");
      assert.equal(next.status, 409, JSON.stringify(next.body));
      assert.equal(errorCode(next), "static_secret_identity_mismatch");
      assert.equal(await journey.storedSecret(), key);
    });
  });
}
