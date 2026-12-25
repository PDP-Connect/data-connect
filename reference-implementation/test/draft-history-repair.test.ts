// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A server that starts with sources an older version left in set-up gives them their history back.
 *
 * Risk: the records stay out of reach and the console offers to erase them. Or the repair goes too far: it starts
 * syncing with a sign-in that never worked, or switches on a source the owner had paused or disconnected.
 *
 * Oracle: a real server on SQLite and on PostgreSQL. The older version's write is made with the statement it used;
 * the repair is the function the server start calls, and one case starts the server again over the same file.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { systemScope } from "../server/person-scope.ts";
import {
  createRequestConnectorInstanceCredentialStore,
  createRequestConnectorInstanceStore,
} from "../server/request-store-factories.ts";
import { promoteStaticSecretDraftBinding } from "../server/routes/ref-static-secret-draft-connection.ts";
import { repairDraftsWithHistory } from "../server/stores/draft-history-repair.ts";
import {
  databases,
  type Journey,
  overwriteAsOlderVersion,
  READABLE,
  SLACK,
  withJourney,
} from "./helpers/account-journey.ts";

const repair = () =>
  repairDraftsWithHistory(systemScope("test: restore sources left in set-up with history"), {
    promoteBinding: (binding, now) =>
      promoteStaticSecretDraftBinding(
        binding as unknown as Parameters<typeof promoteStaticSecretDraftBinding>[0],
        now
      ) as unknown as Record<string, unknown>,
  });

const credentialStatus = async (journey: Journey) =>
  (await createRequestConnectorInstanceCredentialStore().getMetadata(journey.connectionId))?.status;

for (const [database, url, skip] of databases) {
  test(`a source whose sign-in worked is active again, and a second pass changes nothing (${database})`, { skip }, async () => {
    await withJourney(SLACK, url, async (journey) => {
      assert.equal(await journey.sync(), "run.completed");
      await overwriteAsOlderVersion(journey);
      assert.notDeepEqual(await journey.reads(), READABLE, "the fault: the records are out of reach");

      assert.deepEqual(await repair(), { examined: 1, failed: 0, repaired: 1 });
      assert.equal(await journey.status(), "active");
      assert.equal(await credentialStatus(journey), "active");
      assert.deepEqual(await journey.reads(), READABLE);
      await journey.assertListed("after the repair");

      const store = createRequestConnectorInstanceStore();
      const repaired = await store.get(journey.connectionId);
      assert.deepEqual(await repair(), { examined: 0, failed: 0, repaired: 0 });
      assert.deepEqual(await store.get(journey.connectionId), repaired);
    });
  });

  test(`a sign-in that never worked is not used: the source waits for a new one with its records (${database})`, {
    skip,
  }, async () => {
    await withJourney(SLACK, url, async (journey) => {
      assert.equal(await journey.sync(), "run.completed");
      await overwriteAsOlderVersion(journey);
      const entered = await journey.signIn("unclear-sign-in");
      assert.ok(entered.status < 300, JSON.stringify(entered.body));
      await journey.untilNoSyncRuns();
      assert.equal(await credentialStatus(journey), "active", "nothing has marked it as refused");

      assert.equal((await repair()).repaired, 1);
      assert.equal(await journey.status(), "active");
      assert.equal(await credentialStatus(journey), "rejected");
      assert.deepEqual(await journey.reads(), READABLE);

      const right = await journey.signIn("second-sign-in");
      assert.ok(right.status < 300, JSON.stringify(right.body));
      assert.equal(await journey.sync(), "run.completed");
      assert.deepEqual(await journey.reads(), READABLE);
    });
  });

  for (const state of ["paused", "revoked"] as const) {
    test(`a source the owner had ${state} stays ${state} (${database})`, { skip }, async () => {
      await withJourney(SLACK, url, async (journey) => {
        assert.equal(await journey.sync(), "run.completed");
        await journey.put(state);
        const before = await journey.reads();
        await overwriteAsOlderVersion(journey);
        const entered = await journey.signIn("unclear-sign-in");
        assert.ok(entered.status < 300, JSON.stringify(entered.body));
        await journey.untilNoSyncRuns();

        assert.equal((await repair()).repaired, 1);
        assert.equal(await journey.status(), state);
        assert.equal(await credentialStatus(journey), state === "paused" ? "rejected" : "revoked");
        assert.deepEqual(await journey.reads(), before, "it answers as it did before the older version's write");
        await journey.assertListed("after the repair");
      });
    });
  }

  for (const state of ["paused", "revoked"] as const) {
    test(`a source the owner had ${state} and then signed in to again is active (${database})`, { skip }, async () => {
      await withJourney(SLACK, url, async (journey) => {
        assert.equal(await journey.sync(), "run.completed");
        await journey.put(state);
        await overwriteAsOlderVersion(journey);
        const entered = await journey.signIn("second-sign-in");
        assert.ok(entered.status < 300, JSON.stringify(entered.body));
        await journey.untilNoSyncRuns();
        await overwriteAsOlderVersion(journey);

        assert.equal((await repair()).repaired, 1);
        assert.equal(await journey.status(), "active");
        assert.equal(await credentialStatus(journey), "active", "the sign-in that works is kept");
        assert.deepEqual(await journey.reads(), READABLE);
      });
    });
  }

  test(`an old disconnect does not come back after the newer sign-in is refused (${database})`, { skip }, async () => {
    await withJourney(SLACK, url, async (journey) => {
      assert.equal(await journey.sync(), "run.completed");
      await journey.put("revoked");
      await overwriteAsOlderVersion(journey);
      const entered = await journey.signIn("second-sign-in");
      assert.ok(entered.status < 300, JSON.stringify(entered.body));
      await journey.untilNoSyncRuns();
      await createRequestConnectorInstanceCredentialStore().markRejected({
        connectorInstanceId: journey.connectionId,
        fingerprint: (await journey.storedKey())?.fingerprint ?? null,
        reason: "provider_rejected",
        rejectedAt: new Date().toISOString(),
        stateChange: { cause: "provider_rejected" },
      });
      await overwriteAsOlderVersion(journey);

      assert.equal((await repair()).repaired, 1);
      assert.equal(await journey.status(), "active");
      assert.equal(await credentialStatus(journey), "rejected", "the source asks for a new sign-in");
    });
  });

  test(`a source that never held anything stays in set-up (${database})`, { skip }, async () => {
    await withJourney(SLACK, url, async (journey) => {
      await journey.deleteSource();
      const again = await journey.addAccount();
      journey.connectionId = String(again.body.connection_id);
      const entered = await journey.signIn("unclear-sign-in");
      assert.ok(entered.status < 300, JSON.stringify(entered.body));
      await journey.untilNoSyncRuns();

      assert.deepEqual(await repair(), { examined: 1, failed: 0, repaired: 0 });
      assert.equal(await journey.status(), "draft");
    });
  });
}

test("starting the server runs the repair before a page can show the source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-draft-history-repair-"));
  const dbPath = join(dir, "pdpp.sqlite");
  try {
    let connectionId = "";
    await withJourney(
      SLACK,
      undefined,
      async (journey) => {
        assert.equal(await journey.sync(), "run.completed");
        await overwriteAsOlderVersion(journey);
        connectionId = journey.connectionId;
      },
      { dbPath, keep: true }
    );
    await withJourney(
      SLACK,
      undefined,
      async (journey) => {
        assert.equal(journey.connectionId, connectionId);
        assert.equal(await journey.status(), "active");
        await journey.assertListed("after the start");
      },
      { dbPath, resume: connectionId }
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
