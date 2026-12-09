// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A run says whose it is. The controller's own owner stands in only while the install has one person;
 * with several people a run that names no one would start, and send its alerts, as the install owner.
 * Every caller in the server names the person already, so this is the fail-closed edge for a new one.
 */

import "./helpers/use-temp-data-dir.ts";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { dataDir } from "./helpers/use-temp-data-dir.ts";

const INSTALL_OWNER = "owner_local";
const GITHUB_FIXTURE_MANIFEST = JSON.parse(
  readFileSync(new URL("../fixtures/seed-manifests/github.json", import.meta.url), "utf8")
);

async function freshInstall(t: TestContext): Promise<void> {
  closeDb();
  initDb(join(dataDir, `pdpp-run-owner-${Date.now()}.sqlite`));
  await createPeopleStore().adoptInstallOwner(INSTALL_OWNER);
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });
}

function controllerThatRecordsWhoseRunItIs() {
  const startedFor: string[] = [];
  const controller = createController({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) => {
      startedFor.push(String(ownerSubjectId));
      return Promise.resolve({ connectorId, connectorInstanceId: connectorInstanceId ?? "cin_run_owner", ownerSubjectId: String(ownerSubjectId) });
    },
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => Promise.resolve({ records_emitted: 0, status: "succeeded" }),
  });
  return { controller, startedFor };
}

const run = (controller: ReturnType<typeof createController>, runId: string, ownerSubjectId?: string) =>
  controller.runNow("github", {
    connectorInstanceId: "cin_run_owner",
    manifest: GITHUB_FIXTURE_MANIFEST,
    ...(ownerSubjectId === undefined ? {} : { ownerSubjectId }),
    ownerToken: "owner-token",
    runId,
  });

test("on a one-person install a run that names no one is the install owner's", async (t) => {
  await freshInstall(t);
  const { controller, startedFor } = controllerThatRecordsWhoseRunItIs();
  await run(controller, "run_one_person");
  await controller.drainActiveRuns(1000);
  assert.deepEqual(startedFor, [INSTALL_OWNER]);
});

test("with several people a run must say whose it is, and a run that does keeps going to that person", async (t) => {
  await freshInstall(t);
  await createPeopleStore().createPerson({ isAdmin: false, name: "Bea", signInName: "bea", subjectId: "person_bea", verifier: null });
  const { controller, startedFor } = controllerThatRecordsWhoseRunItIs();

  await assert.rejects(run(controller, "run_names_no_one"), /must say whose it is/);
  assert.deepEqual(startedFor, [], "a run that names no one is not admitted for anyone");

  await run(controller, "run_for_bea", "person_bea");
  await controller.drainActiveRuns(1000);
  assert.deepEqual(startedFor, ["person_bea"], "the control run is admitted for the person it names");
});
