// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A request may start a sync, but the sync outlives the request. The request itself cannot act as a connection's
 * owner; the sync it starts runs outside the request, so its background steps can.
 */

import "./helpers/use-temp-data-dir.ts";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  personScopeForConnectionOwner,
  personScopeFromCheckedSubject,
  runAsRequest,
  systemScope,
} from "../server/person-scope.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { dataDir } from "./helpers/use-temp-data-dir.ts";

const INSTALL_OWNER = "owner_local";
const GITHUB_FIXTURE_MANIFEST = JSON.parse(
  readFileSync(new URL("../fixtures/seed-manifests/github.json", import.meta.url), "utf8")
);

function outcome(make: () => unknown): string {
  try {
    make();
    return "made";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

test("a sync started while handling a request runs its background steps outside the request", async (t) => {
  closeDb();
  initDb(join(dataDir, `pdpp-run-detach-${Date.now()}.sqlite`));
  await createPeopleStore().adoptInstallOwner(INSTALL_OWNER);
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });

  const sweep = systemScope("test: act as the owner of the connection a sync runs for");
  const inBackground: string[] = [];
  const logged: string[] = [];
  const log = (message: string) => {
    logged.push(message);
  };
  const controller = createController({
    // Admission is part of starting the sync, so it runs in the request; only the run itself is handed off.
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? "cin_run_detach",
        ownerSubjectId: String(ownerSubjectId),
      }),
    logger: { error: log, warn: log },
    runConnectorImpl: () => {
      inBackground.push(outcome(() => personScopeForConnectionOwner(sweep, INSTALL_OWNER)));
      return Promise.resolve({ records_emitted: 0, status: "succeeded" });
    },
  });

  const inRequest = await runAsRequest(async () => {
    const refused = outcome(() => personScopeForConnectionOwner(sweep, INSTALL_OWNER));
    await controller.runNow("github", {
      connectorInstanceId: "cin_run_detach",
      manifest: GITHUB_FIXTURE_MANIFEST,
      ownerToken: "owner-token",
      runId: "run_detach",
      scope: personScopeFromCheckedSubject(INSTALL_OWNER, "owner_session"),
    });
    return refused;
  });
  await controller.drainActiveRuns(1000);

  assert.match(inRequest, /a request cannot act as a connection's owner/);
  assert.deepEqual(inBackground, ["made"], "the sync's run does not count as the request");
  assert.deepEqual(
    logged.filter((line) => line.includes("a request cannot act")),
    [],
    "no background step of the sync failed as the request"
  );
});
