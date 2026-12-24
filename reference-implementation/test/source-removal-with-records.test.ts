// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Removing a source erases records only when the owner was told there are some.
 *
 * Risk: the page said "nothing to erase", records arrived before the click, and they are gone. Or a source an older
 * version left in set-up is disconnected and its records are out of reach.
 *
 * Oracle: a real server on SQLite and on PostgreSQL, asked over HTTP as the console asks.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  databases,
  emptySource,
  errorCode,
  type Journey,
  overwriteAsOlderVersion,
  SLACK,
  withJourney,
} from "./helpers/account-journey.ts";

const ONLY_IF_EMPTY = "?only_if_empty=true";

async function bring(journey: Journey, state: "active" | "draft" | "paused" | "revoked"): Promise<void> {
  await journey.untilNoSyncRuns();
  if (state === "draft") await overwriteAsOlderVersion(journey);
  else await journey.put(state);
}

for (const [database, url, skip] of databases) {
  for (const state of ["active", "paused", "revoked", "draft"] as const) {
    test(`a ${state} source is deleted as empty only while it holds no records (${database})`, { skip }, async () => {
      await withJourney(
        SLACK,
        url,
        async (journey) => {
          await bring(journey, state);
          const refused = await journey.remove(ONLY_IF_EMPTY);
          assert.equal(refused.status, 409, JSON.stringify(refused.body));
          assert.equal(errorCode(refused), "connection_has_records");
          // The half set-up source gets its real state, so the page can offer to keep the records.
          assert.equal(await journey.status(), state === "draft" ? "active" : state);
          assert.equal(await journey.recordCount(), 1);
          await journey.assertListed("after the refusal");

          await emptySource(journey);
          const deleted = await journey.remove(ONLY_IF_EMPTY);
          assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
          assert.equal(await journey.status(), undefined);
        },
        { keep: true }
      );
    });
  }

  test(`a source with only a record the server could not accept is not deleted as empty (${database})`, { skip }, async () => {
    await withJourney(SLACK, url, async (journey) => {
      await journey.untilNoSyncRuns();
      await emptySource(journey);
      const sent = await journey.sendUnreadableRecord();
      assert.equal(sent.body.records_rejected, 1, JSON.stringify(sent.body));
      const refused = await journey.remove(ONLY_IF_EMPTY);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(errorCode(refused), "connection_has_records");
      const deleted = await journey.remove();
      assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    }, { keep: true });
  });

  test(`a source that was disconnected before it was left in set-up is disconnected, not refused (${database})`, { skip }, async () => {
    await withJourney(SLACK, url, async (journey) => {
      await bring(journey, "revoked");
      await overwriteAsOlderVersion(journey);
      const disconnected = await journey.disconnect();
      assert.equal(disconnected.status, 200, JSON.stringify(disconnected.body));
      assert.equal(disconnected.body.status, "revoked");
      assert.equal(await journey.status(), "revoked");
      assert.equal(await journey.recordCount(), 1);
    });
  });

  test(`disconnecting a source left in set-up keeps its records as disconnecting any other does (${database})`, {
    skip,
  }, async () => {
    const answers: unknown[] = [];
    for (const state of ["active", "draft"] as const) {
      await withJourney(SLACK, url, async (journey) => {
        await bring(journey, state);
        const disconnected = await journey.disconnect();
        assert.equal(disconnected.status, 200, JSON.stringify(disconnected.body));
        assert.equal(await journey.status(), "revoked");
        assert.equal(await journey.recordCount(), 1);
        await journey.assertListed("after it was disconnected");
        answers.push(await journey.reads());
      });
    }
    assert.deepEqual(answers[1], answers[0], "the owner and the approved app get the same answers");
  });
}
