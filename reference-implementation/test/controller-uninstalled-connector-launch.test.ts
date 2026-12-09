// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * After a connector is uninstalled, a manual or scheduled run must not start
 * any copy of it. It ends with a stated reason. The controller falls back to
 * the bundled seed connector only for a manifest that matches a reference
 * fixture (`resolveDefaultConnectorPath`), so a catalog connector never reaches
 * it. These tests install through the real install service and the controller's
 * real install store, then uninstall, and watch what starts.
 */

import "./helpers/use-temp-data-dir.ts";

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import type { RuntimeRunConnectorOptions } from "../runtime/index.ts";
import { projectRunAutomationPolicy } from "../runtime/run-automation-policy.ts";
import { createRunExecutor, type RunExecutorDeps } from "../runtime/scheduler/run-executor.ts";
import type { ConnectorSchedule } from "../runtime/scheduler-domain-types.ts";
import { getRunTerminalEvent } from "../lib/spine.ts";
import { createConnectorInstallService, createConnectorInstallStore } from "../server/connector-install/index.ts";
import { closeDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { dataDir } from "./helpers/use-temp-data-dir.ts";

const OWNER_SCOPE = personScopeFromCheckedSubject("owner_local", "owner_session");

const NOT_INSTALLED = /Connector is not installed/;
const NO_RUNNABLE_IMPLEMENTATION = /No runnable connector implementation/;
const SEED_CONNECTOR = /connectors\/seed\/index\.ts$/;
const DIGEST = `sha256:${"a".repeat(64)}`;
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

/**
 * The registry keeps a connector's manifest after uninstall. These two are
 * reference fixture manifests, which the bundled seed connector serves when no
 * install is active (`resolveDefaultConnectorPath` matches version and streams).
 */
const fixtureManifest = (name: string) =>
  JSON.parse(readFileSync(new URL(`../fixtures/seed-manifests/${name}.json`, import.meta.url), "utf8"));
const GITHUB_FIXTURE_MANIFEST = fixtureManifest("github");
const REDDIT_FIXTURE_MANIFEST = fixtureManifest("reddit");

/** A connector script: on START it writes `marker`, reports DONE and exits. */
function connectorScript(marker: string): string {
  return `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (JSON.parse(line).type !== "START") return;
  writeFileSync(${JSON.stringify(marker)}, "started");
  process.stdout.write(JSON.stringify({ records_emitted: 0, status: "succeeded", type: "DONE" }) + "\\n");
  process.exit(0);
});
`;
}

async function freshDb(t: TestContext): Promise<void> {
  closeDb();
  initDb(join(dataDir, `pdpp-${Date.now()}.sqlite`));
  await createPeopleStore().adoptInstallOwner("owner_local");
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });
}

/** The install service over the controller's own store; `entrypointSource` is the installed code. */
function installService(entrypointSource: string) {
  return createConnectorInstallService({
    assertUninstallAllowed: () => Promise.resolve(),
    catalogLoader: () =>
      Promise.resolve([
        {
          bindings: { browser: "optional" },
          config_digest: `sha256:${"b".repeat(64)}`,
          connector_id: "github",
          connector_key: "github",
          digest: DIGEST,
          tier: "supported",
          version: "1.0.0",
        },
      ]),
    dataDir,
    installArtifact: (root) => {
      mkdirSync(join(root, "profile"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(MANIFEST));
      writeFileSync(join(root, "dist", "collection-profile.mjs"), entrypointSource);
      writeFileSync(join(root, "provenance.json"), "{}\n");
    },
    registerManifest: () => Promise.resolve(),
    removeActivation: () => Promise.resolve(),
    store: createConnectorInstallStore(),
  });
}

/**
 * A controller that reads the real install store, with a runtime stand-in that
 * waits at `setup` and then starts the connector through `withLaunchAuthority`.
 */
function controllerWithSetupWindow() {
  const launched: string[] = [];
  let finishSetup!: () => void;
  const setup = new Promise<void>((resolve) => {
    finishSetup = resolve;
  });
  let setupReached!: () => void;
  const reachedSetup = new Promise<void>((resolve) => {
    setupReached = resolve;
  });
  const controller = createController({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? "cin_uninstall",
        ownerSubjectId: ownerSubjectId ?? "owner_local",
      }),
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: async (launchOptions: RuntimeRunConnectorOptions) => {
      setupReached();
      await setup;
      await launchOptions.withLaunchAuthority?.(() => {
        launched.push(launchOptions.connectorPath);
      });
      return { records_emitted: 0, status: "succeeded" };
    },
  });
  return { controller, finishSetup, launched, reachedSetup };
}

function runGithub(controller: ReturnType<typeof createController>, runId: string) {
  return controller.runNow("github", {
    connectorInstanceId: "cin_uninstall",
    manifest: GITHUB_FIXTURE_MANIFEST,
    ownerToken: "owner-token",
    runId,
    scope: OWNER_SCOPE,
  });
}

test("a manual run after the connector is uninstalled starts nothing and says why", async (t) => {
  await freshDb(t);
  const service = installService("export {};\n");
  await service.install("github", DIGEST);
  const { controller, finishSetup, launched, reachedSetup } = controllerWithSetupWindow();

  await runGithub(controller, "run_while_installed");
  await reachedSetup;
  finishSetup();
  await controller.drainActiveRuns(1000);
  assert.equal(launched.length, 1, "the installed connector starts while installed");

  await service.uninstall("github");
  await assert.rejects(runGithub(controller, "run_after_uninstall"), NOT_INSTALLED);
  assert.equal(launched.length, 1, "nothing starts after uninstall");
});

test("a run admitted before the connector is uninstalled does not start after it", async (t) => {
  await freshDb(t);
  const service = installService("export {};\n");
  await service.install("github", DIGEST);
  const { controller, finishSetup, launched, reachedSetup } = controllerWithSetupWindow();

  await runGithub(controller, "run_uninstalled_before_spawn");
  await reachedSetup;
  await service.uninstall("github");
  finishSetup();
  await controller.drainActiveRuns(1000);

  assert.deepEqual(launched, [], "the uninstalled connector did not start");
  const terminal = await getRunTerminalEvent("run_uninstalled_before_spawn", personScopeFromCheckedSubject("owner_local", "owner_session"));
  assert.equal(terminal?.data?.reason, "launch_failed");
});

test("a scheduled attempt after the connector is uninstalled starts no copy of it", async (t) => {
  await freshDb(t);
  const work = mkdtempSync(join(tmpdir(), "pdpp-uninstall-schedule-"));
  t.after(() => rmSync(work, { force: true, recursive: true }));
  const installedMarker = join(work, "installed.started");
  const staleMarker = join(work, "stale.started");
  // The schedule captured this path before the uninstall; the file outlives it.
  const staleCopy = join(work, "stale-copy.mjs");
  writeFileSync(staleCopy, connectorScript(staleMarker));
  const service = installService(connectorScript(installedMarker));
  await service.install("github", DIGEST);

  const controller = createController({
    logger: { error: () => undefined, warn: () => undefined },
  });
  const history: { error?: string; status: string }[] = [];
  const deps: RunExecutorDeps = {
    admitLaunch: ({ connectorId, connectorInstanceId = connectorId, scope }) =>
      controller.admitLaunch(connectorId, { connectorInstanceId, manifest: GITHUB_FIXTURE_MANIFEST, scope }),
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? "cin_uninstall",
        ownerSubjectId: ownerSubjectId ?? "owner_local",
      }),
    getState: () => Promise.resolve(null),
    isManagedConnector: () => false,
    markNeedsHuman: () => undefined,
    maxRunWallClockMs: 0,
    onInteraction: () => Promise.resolve({ status: "cancelled" }),
    onRunComplete: () => undefined,
    persistLastRunTime: () => undefined,
    recordAndNotify: (record) => {
      history.push(record);
      return record;
    },
    referenceBaseUrl: null,
    registerRunCancellation: null,
    resolveStaticSecretRunEnv: null,
    rsUrl: "http://localhost.invalid",
    runManagedConnectorViaController: null,
    runtime: {
      announcedBackoffClass: new Map(),
      announcedBlockedClass: new Map(),
      history: [],
      running: true,
    },
    schedulerStore: null,
    setState: () => Promise.resolve(),
  };
  const { launchRun } = createRunExecutor(deps);
  const schedule: ConnectorSchedule = {
    connectorId: "github",
    connectorInstanceId: "cin_uninstall",
    connectorPath: staleCopy,
    intervalMs: 60_000,
    manifest: MANIFEST,
    maxRetries: 0,
    ownerToken: "owner-token",
    scope: OWNER_SCOPE,
  };
  const policy = projectRunAutomationPolicy({ refreshPolicy: null, triggerKind: "scheduled" });

  const first = await launchRun(schedule, false, policy);
  assert.equal(first.status, "succeeded");
  assert.equal(existsSync(installedMarker), true, "while installed, the installed code runs");
  assert.equal(existsSync(staleMarker), false, "and not the path the schedule captured");

  await service.uninstall("github");
  const next = await launchRun(schedule, false, policy);

  assert.equal(next.status, "failed");
  assert.match(next.error ?? "", NOT_INSTALLED);
  assert.equal(existsSync(staleMarker), false, "the copy the schedule captured did not start");
});

test("a connector that was never installed and is a bundled fixture still resolves to the seed connector", async (t) => {
  await freshDb(t);
  const controller = createController({ logger: { error: () => undefined, warn: () => undefined } });

  const admission = await controller.admitLaunch("reddit", {
    connectorInstanceId: "cin_reddit_seed",
    manifest: REDDIT_FIXTURE_MANIFEST,
    scope: OWNER_SCOPE,
  });

  assert.match(admission.connectorPath, SEED_CONNECTOR);
});

test("a never-installed manifest that only resembles a bundled fixture is refused", async (t) => {
  await freshDb(t);
  const controller = createController({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? "cin_reddit_lookalike",
        ownerSubjectId: ownerSubjectId ?? "owner_local",
      }),
    logger: { error: () => undefined, warn: () => undefined },
  });
  // Same id, version and stream names as the Reddit fixture; the stream schemas differ.
  const lookalike = {
    ...REDDIT_FIXTURE_MANIFEST,
    streams: REDDIT_FIXTURE_MANIFEST.streams.map((stream: Record<string, unknown>) => ({
      ...stream,
      schema: { properties: { other: { type: "string" } }, type: "object" },
    })),
  };

  await assert.rejects(
    controller.admitLaunch("reddit", {
      connectorInstanceId: "cin_reddit_lookalike",
      manifest: lookalike,
      scope: OWNER_SCOPE,
    }),
    NO_RUNNABLE_IMPLEMENTATION
  );
  await assert.rejects(
    controller.runNow("reddit", {
      connectorInstanceId: "cin_reddit_lookalike",
      manifest: lookalike,
      ownerToken: "owner-token",
      runId: "run_reddit_lookalike",
      scope: OWNER_SCOPE,
    }),
    NO_RUNNABLE_IMPLEMENTATION
  );
});
