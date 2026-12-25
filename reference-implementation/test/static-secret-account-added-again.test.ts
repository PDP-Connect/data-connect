// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Adding an account again, when its source already exists, keeps that source and its records.
 *
 * Risk: the server writes "being set up" over the existing source. Its records then cannot be read by the owner or
 * by an approved app, and the console offers to erase them.
 *
 * Oracle: the real server and its public routes, on SQLite and on PostgreSQL. Only the provider is replaced: the
 * credential check and the connector process refuse any sign-in that contains "wrong". Records are read with an owner
 * token and with an approved app's token after every step.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  APPLE_CONTACTS,
  databases,
  errorCode,
  GMAIL,
  type Journey,
  POCKET,
  READABLE,
  SLACK,
  withJourney,
} from "./helpers/account-journey.ts";

/**
 * Checks later reads against the reads now. An active source must be readable now; a paused or disconnected one
 * answers as its own rules say, and adding the account again must not take any of that away.
 */
async function sameReads(journey: Journey, state: string): Promise<(when: string) => Promise<void>> {
  const before = await journey.reads();
  if (state === "active") assert.deepEqual(before, READABLE);
  return async (when) => {
    const expected = (await journey.status()) === "active" ? READABLE : before;
    assert.deepEqual(await journey.reads(), expected, when);
    await journey.assertListed(when);
  };
}

for (const [database, url, skip] of databases) {
  for (const account of [SLACK, APPLE_CONTACTS]) {
    for (const state of ["active", "paused"] as const) {
      test(`${account.connector}, ${state}, added again: the source keeps its state, records and working sign-in (${database})`, {
        skip,
      }, async () => {
        await withJourney(account, url, async (journey) => {
          await journey.put(state);
          const before = await journey.storedSecret();
          const readsAsBefore = await sameReads(journey, state);

          const again = await journey.addAccount();
          assert.equal(again.status, 200, JSON.stringify(again.body));
          assert.equal(again.body.connection_id, journey.connectionId, "no second source");
          assert.equal(await journey.status(), state);
          await readsAsBefore("before any sign-in is entered");

          const wrong = await journey.signIn("wrong-sign-in");
          assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
          assert.equal(errorCode(wrong), "static_secret_identity_unverified_replacement");
          assert.equal(await journey.storedSecret(), before, "the working sign-in is kept");
          assert.equal(await journey.status(), state);
          await readsAsBefore("after a wrong sign-in");

          const right = await journey.signIn("first-sign-in");
          assert.equal(right.status, 200, JSON.stringify(right.body));
          assert.equal(await journey.status(), "active");
          assert.equal(await journey.sync(), "run.completed");
          await readsAsBefore("after the right sign-in");
        });
      });
    }

    test(`${account.connector}, disconnected, added again: a wrong sign-in keeps the records and a right one connects it (${database})`, {
      skip,
    }, async () => {
      await withJourney(account, url, async (journey) => {
        await journey.put("revoked");
        const readsAsBefore = await sameReads(journey, "revoked");

        const again = await journey.addAccount();
        assert.equal(again.status, 200, JSON.stringify(again.body));
        assert.equal(again.body.connection_id, journey.connectionId, "no second source");
        assert.equal(await journey.status(), "active");
        await assert.rejects(journey.storedSecret(), "the old sign-in stays unusable");
        await readsAsBefore("before any sign-in is entered");

        const wrong = await journey.signIn("wrong-sign-in");
        assert.ok(wrong.status < 300, JSON.stringify(wrong.body));
        assert.equal(await journey.sync(), "run.failed");
        assert.equal(await journey.status(), "active");
        assert.equal(await journey.signInMarkedRefused(), true, "the refused sign-in is not used again");
        await readsAsBefore("after a wrong sign-in");

        const right = await journey.signIn("second-sign-in");
        assert.ok(right.status < 300, JSON.stringify(right.body));
        assert.equal(await journey.sync(), "run.completed");
        assert.equal(await journey.status(), "active");
        await readsAsBefore("after the right sign-in");
      });
    });
  }

  // The second account is stored under the identity its provider confirmed, no longer under the one that was typed.
  for (const account of [SLACK, GMAIL]) {
    test(`${account.connector}, deleted and added again: it starts as a new account; apps need a new approval (${database})`, {
      skip,
    }, async () => {
      await withJourney(account, url, async (journey) => {
        const deleted: string[] = [];
        for (const round of ["first", "second", "third"]) {
          await journey.deleteSource();
          deleted.push(journey.connectionId);
          const appAfterDeletion = (await journey.reads()).app;
          assert.notEqual(appAfterDeletion, READABLE.app);

          const again = await journey.addAccount();
          assert.equal(again.status, 201, JSON.stringify(again.body));
          assert.equal(again.body.status, "draft");
          journey.connectionId = String(again.body.connection_id);
          assert.ok(!deleted.includes(journey.connectionId), `a new account after the ${round} deletion`);
          assert.equal((await journey.addAccount()).body.connection_id, journey.connectionId, "set up twice: one account");

          const signedIn = await journey.signIn("second-sign-in");
          assert.equal(signedIn.status, 201, JSON.stringify(signedIn.body));
          assert.equal(await journey.recordCount(), 0, "the erased record is not back");
          await journey.saveRecord();
          assert.deepEqual(await journey.reads(), { app: appAfterDeletion, owner: READABLE.owner });

          const once = await journey.addAccount();
          assert.equal(once.status, 200, JSON.stringify(once.body));
          assert.equal(once.body.connection_id, journey.connectionId, "added twice: one account");
          for (const id of deleted) {
            assert.equal(await journey.markedDeleted(id), true, `${id} stays deleted`);
          }
          await journey.approveApp();
          assert.deepEqual(await journey.reads(), READABLE, "with a new approval the app reads the new account");
        }
      });
    });
  }

  test(`a source without a named account, deleted and run again: it starts as a new source; apps need a new approval (${database})`, {
    skip,
  }, async () => {
    await withJourney(POCKET, url, async (journey) => {
      const deleted: string[] = [];
      for (const round of ["first", "second", "third"]) {
        await journey.deleteSource();
        deleted.push(journey.connectionId);
        const appAfterDeletion = (await journey.reads()).app;
        assert.notEqual(appAfterDeletion, READABLE.app);

        await journey.runConnector();
        const added = journey.connectionId;
        assert.equal(await journey.recordCount(), 0, "the erased record is not back");
        await journey.saveRecord();
        assert.deepEqual(
          await journey.reads(),
          { app: appAfterDeletion, owner: READABLE.owner },
          "the earlier approval stays with the deleted source"
        );
        assert.ok(!deleted.includes(added), `a new source after the ${round} deletion`);

        await journey.runConnector();
        assert.equal(journey.connectionId, added, "run twice: one source");
        for (const id of deleted) {
          assert.equal(await journey.markedDeleted(id), true, `${id} stays deleted`);
          const late = await journey.sendRecord(id);
          assert.ok(late.status === 404 || late.status === 409, JSON.stringify(late));
        }
        assert.equal(await journey.recordCount(), 1);
        await journey.approveApp();
        assert.deepEqual(await journey.reads(), READABLE, "an approval for the new source works");
      }
    });
  });

  test(`a source without a named account: an approval is only for the source that was reviewed (${database})`, {
    skip,
  }, async () => {
    await withJourney(POCKET, url, async (journey) => {
      const approve = await journey.reviewApp();
      const refused = async (when: string) => {
        const answer = await approve();
        assert.equal(answer.status, 403, `${when}: ${JSON.stringify(answer.body)}`);
        assert.equal(errorCode(answer), "access_denied", when);
        assert.equal(answer.body.token, undefined, when);
      };
      await journey.deleteSource();
      await refused("deleted");

      await journey.runConnector();
      await journey.saveRecord();
      await refused("deleted and run again");

      await journey.approveApp();
      assert.deepEqual(await journey.reads(), READABLE, "a request made for the new source can be approved");
    });
  });

  // This connector worked before the repair; these cases pass on both sides of it.
  for (const state of ["active", "paused"] as const) {
    test(`a connector that checks a sign-in at once, ${state}, added again: unchanged (${database})`, { skip }, async () => {
      await withJourney(GMAIL, url, async (journey) => {
        await journey.put(state);
        const before = await journey.storedSecret();
        const readsAsBefore = await sameReads(journey, state);
        const again = await journey.addAccount();
        assert.equal(again.status, 200, JSON.stringify(again.body));
        assert.equal(again.body.connection_id, journey.connectionId);

        const wrong = await journey.signIn("wrong-sign-in");
        assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
        assert.equal(await journey.storedSecret(), before);
        assert.equal(await journey.status(), state);
        await readsAsBefore("after a wrong sign-in");

        const right = await journey.signIn("second-sign-in");
        assert.equal(right.status, 200, JSON.stringify(right.body));
        assert.equal(await journey.status(), "active");
        await readsAsBefore("after the right sign-in");
      });
    });
  }

  test(`a connector that checks a sign-in at once, disconnected, added again: still refused (${database})`, { skip }, async () => {
    await withJourney(GMAIL, url, async (journey) => {
      await journey.put("revoked");
      const readsAsBefore = await sameReads(journey, "revoked");
      const again = await journey.addAccount();
      assert.equal(again.status, 409, JSON.stringify(again.body));
      assert.equal(errorCode(again), "static_secret_identity_revoked");
      assert.equal(await journey.status(), "revoked");
      await readsAsBefore("after the refusal");
    });
  });
}
