// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The controller's answer to "would a manual start be admitted now?" must be the answer `runNow` gives. These tests
 * install a connector through the real install service and the controller's real install store, then change the
 * install under it and compare the batch answer with what `runNow` does: an install whose bytes no longer verify, and
 * an uninstalled connector, are refused by `runNow`, so the answer says so instead of "admitted".
 */

import "./helpers/use-temp-data-dir.ts";

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import { createConnectorInstallService, createConnectorInstallStore } from "../server/connector-install/index.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { dataDir } from "./helpers/use-temp-data-dir.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const INSTANCE_ID = "cin_admission";
const MANIFEST = {
  connector_id: "github",
  streams: [
    {
      name: "items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
  version: "1.0.0",
};
const GITHUB_FIXTURE_MANIFEST = JSON.parse(
  readFileSync(new URL("../fixtures/seed-manifests/github.json", import.meta.url), "utf8")
);

async function freshDb(t: TestContext): Promise<void> {
  closeDb();
  initDb(join(dataDir, `pdpp-admission-${Date.now()}.sqlite`));
  await createPeopleStore().adoptInstallOwner("owner_local");
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });
}

function installService(ids: readonly string[] = ["github"]) {
  return createConnectorInstallService({
    assertUninstallAllowed: () => Promise.resolve(),
    catalogLoader: () =>
      Promise.resolve(
        ids.map((id) => ({
          bindings: { browser: "optional" as const },
          config_digest: `sha256:${"b".repeat(64)}`,
          connector_id: id,
          connector_key: id,
          digest: DIGEST,
          tier: "supported" as const,
          version: "1.0.0",
        }))
      ),
    dataDir,
    installArtifact: (root, entry) => {
      mkdirSync(join(root, "profile"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify({ ...MANIFEST, connector_id: entry.connector_id }));
      writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
      writeFileSync(join(root, "provenance.json"), "{}\n");
    },
    registerManifest: () => Promise.resolve(),
    removeActivation: () => Promise.resolve(),
    store: createConnectorInstallStore(),
  });
}

function controller() {
  return createController({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? INSTANCE_ID,
        ownerSubjectId: ownerSubjectId ?? "owner_local",
      }),
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => Promise.resolve({ records_emitted: 0, status: "succeeded" }),
  });
}

const item = { connectorId: "github", connectorInstanceId: INSTANCE_ID, manifest: GITHUB_FIXTURE_MANIFEST };

async function answer(c: ReturnType<typeof controller>) {
  const answers = await c.manualStartAdmissions?.([item], scopeFor("owner_local"));
  return answers?.get(INSTANCE_ID);
}

function runGithub(c: ReturnType<typeof controller>) {
  return c.runNow("github", {
    connectorInstanceId: INSTANCE_ID,
    manifest: GITHUB_FIXTURE_MANIFEST,
    ownerToken: "owner-token",
    runId: `run_${Date.now()}`,
  });
}

test("an install whose bytes no longer verify is refused as runNow refuses it, not advertised as admitted", async (t) => {
  await freshDb(t);
  const service = installService();
  await service.install("github", DIGEST);
  const c = controller();
  assert.deepEqual(await answer(c), { admitted: true }, "an intact install is admitted");

  const active = await createConnectorInstallStore().getActive("github");
  assert.ok(active, "the install is active");
  writeFileSync(join(active.root, "dist", "collection-profile.mjs"), "export const tampered = true;\n");

  assert.deepEqual(await answer(c), { admitted: false, reason: "connector_install_invalid", until: null });
  await assert.rejects(runGithub(c), (error: unknown) => (error as { code?: string }).code === "connector_install_invalid");
});

test("an uninstalled connector is refused by the answer as runNow refuses it", async (t) => {
  await freshDb(t);
  const service = installService();
  await service.install("github", DIGEST);
  const c = controller();
  assert.deepEqual(await answer(c), { admitted: true });

  await service.uninstall("github");
  assert.deepEqual(await answer(c), { admitted: false, reason: "connector_not_installed", until: null });
  await assert.rejects(runGithub(c), /Connector is not installed/);
});

// A page of connections that holds more installs than one call verifies has no answer for the rest: `null`, never
// "admitted". The console reads `null` as unknown and offers no start for it (`manualStartWithheld`), so a source whose
// install was left unchecked cannot show a Sync now that the controller would refuse.
test("past the verification budget a connection has no answer, and the ones within it still do", async (t) => {
  await freshDb(t);
  const ids = Array.from({ length: 34 }, (_, index) => `budget${String(index).padStart(2, "0")}`);
  const service = installService(ids);
  for (const id of ids) {
    await service.install(id, DIGEST);
  }
  const c = controller();
  const items = ids.map((id) => ({ connectorId: id, connectorInstanceId: `cin_${id}`, manifest: { ...MANIFEST, connector_id: id } }));
  const answers = await c.manualStartAdmissions?.(items, scopeFor("owner_local"));
  const given = ids.map((id) => answers?.get(`cin_${id}`));
  assert.equal(given.filter((value) => value?.admitted === true).length, 32, "the first 32 installs are verified and admitted");
  assert.deepEqual(given.slice(32), [null, null], "the rest have no answer, not an admission");
});

test("a sign-in whose app details are missing keeps its press, and the press says what to enter", async (t) => {
  const missing = Object.assign(new Error("Enter the app details first."), { code: "provider_app_settings_missing" });
  const c = createController({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({ connectorId, connectorInstanceId: connectorInstanceId ?? INSTANCE_ID, ownerSubjectId: ownerSubjectId ?? "owner_local" }),
    logger: { error: () => undefined, warn: () => undefined },
    resolveStaticSecretRunEnv: () => Promise.reject(missing),
    runConnectorImpl: () => Promise.resolve({ records_emitted: 0, status: "succeeded" }),
    savedKeyStore: {
      getMetadata: () => Promise.resolve(null),
      getMetadataByInstanceIds: () => Promise.resolve(new Map([[INSTANCE_ID, { status: "active" }]])) as never,
      markRejected: () => Promise.resolve(null),
    },
  });
  await freshDb(t);
  await installService().install("github", DIGEST);
  assert.deepEqual(await answer(c), { admitted: true });
  await assert.rejects(c.runNow(item.connectorId, { connectorInstanceId: INSTANCE_ID, manifest: item.manifest, ownerToken: "owner-token" }), { code: "provider_app_settings_missing" });
});
