// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Person B's request frees the browser surface, and that promotes person A's sync, which was waiting for it. A's
 * sync runs as A, and nothing of it runs as part of B's request: when a restart lost A's launch options, A's scope is
 * made again from the connection's owner outside the request (inside the request, that maker refuses); when A's
 * options are still in memory, A's own scope is used as it is. The release's own bookkeeping runs outside B's request
 * too: B's lease was restored after a restart, so binding its release event to its connection reads every run's claim.
 *
 * Person B's Run Now also expires the waits that have run out, and a waiter restored after a restart is bound to its
 * connection through the install-wide claim list. That read happens outside B's request.
 */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  BrowserSurfaceLeaseManager,
  DEFAULT_NEKO_PRIORITY_RANKS,
  // biome-ignore lint/correctness/noUnresolvedImports: the test runner resolves this runtime fixture import outside Biome static resolution.
} from "@opendatalabs/remote-surface/leases";
import { createTraceContext } from "../lib/spine.ts";
import { createBrowserSurfaceManager } from "../runtime/browser-surface/run-coordinator.ts";
import type { RunNowOptions } from "../runtime/run-contracts.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  personScopeForConnectionOwner,
  personScopeFromCheckedSubject,
  runAsRequest,
  systemScope,
} from "../server/person-scope.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const PERSON_A = "person_a";
const PERSON_B = "person_b";
// Connector-wide leases: each lease's connection is its connector id.
const OWNERS = new Map([
  ["managed", PERSON_A],
  ["other-managed", PERSON_B],
]);

// The controller's own resolver (runtime/controller.ts): the connection owner's scope, made without a detach of its
// own, so only the release's detach keeps it out of the request.
async function resolveRunScopeForConnectorInstance(connectorInstanceId: string) {
  const owner = OWNERS.get(connectorInstanceId);
  return owner
    ? personScopeForConnectionOwner(systemScope("start a queued sync whose launch options a restart lost"), owner)
    : null;
}

function outcome(make: () => unknown): string {
  try {
    make();
    return "made";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// The runs' persisted claims. Every run here has one, so binding an event to its connection never fails.
const CLAIMS = [
  { connector_instance_id: "managed", run_id: "run_a" },
  { connector_instance_id: "other-managed", run_id: "run_b" },
  { connector_instance_id: "other-managed", run_id: "run_c" },
];

const B_MANIFEST = {
  capabilities: { browser_surface: { profile_key: "managed-profile" } },
  connector_id: "other-managed",
  name: "Other Managed",
  streams: [],
  version: "1.0.0",
};

const LEASE_B_HOLDS_SURFACE = {
  connector_id: "other-managed",
  expires_at: "2026-05-12T12:40:02.000Z",
  fencing_token: 7,
  lease_id: "lease_b",
  leased_at: "2026-05-12T12:00:01.000Z",
  priority_class: "interactive",
  profile_key: "managed-profile",
  requested_at: "2026-05-12T12:00:00.000Z",
  run_id: "run_b",
  status: "leased",
  surface_id: "neko-static",
} as const;

function setup(
  t: TestContext,
  pendingBrowserSurfaceLaunches: Map<string, RunNowOptions>,
  waiterRequestedAt = "2026-05-12T12:10:02.000Z"
) {
  closeDb();
  initDb(makeTemporaryDbPath("pdpp-promotion-detach-"));
  t.after(() => closeDb());

  const leaseManager = new BrowserSurfaceLeaseManager({
    config: {
      defaultPriorityClass: "background",
      idleTtlMs: 600_000,
      leaseWaitTimeoutMs: 60_000,
      managedConnectors: new Set(["managed", "other-managed"]),
      priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
      staticCdpHttpUrl: "http://127.0.0.1:9222",
      staticProfileKey: "managed-profile",
      staticStreamBaseUrl: "http://127.0.0.1:8080",
      surfaceCap: 1,
      surfaceMode: "static",
    },
    initialLeases: [
      LEASE_B_HOLDS_SURFACE,
      {
        connector_id: "managed",
        expires_at: "2026-05-12T12:40:02.000Z",
        fencing_token: 0,
        lease_id: "lease_a",
        priority_class: "interactive",
        profile_key: "managed-profile",
        requested_at: waiterRequestedAt,
        run_id: "run_a",
        status: "waiting_for_browser_surface",
        wait_reason: "capacity_full",
      },
    ],
    initialSurfaces: [
      {
        active_lease_id: "lease_b",
        backend: "neko",
        cdp_url: "http://127.0.0.1:9222",
        connector_id: "other-managed",
        created_at: "2026-05-12T11:00:00.000Z",
        health: "ready",
        last_used_at: "2026-05-12T12:00:01.000Z",
        profile_key: "managed-profile",
        stream_base_url: "http://127.0.0.1:8080",
        surface_id: "neko-static",
      },
    ],
    makeSurfaceId: () => "neko-static",
    nextFencingToken: () => 8,
    now: () => new Date("2026-05-12T12:10:03.000Z"),
  });

  const started: { inRequest: string; personId: string; runId: string | undefined }[] = [];
  const warnings: string[] = [];
  // Where each install-wide claim read ran: "made" outside any request, the maker's refusal inside one.
  const claimReads: string[] = [];
  const manager = createBrowserSurfaceManager({
    activeRunInteractions: new Map(),
    browserSurfaceAllocator: null,
    browserSurfaceLeaseManager: leaseManager,
    browserSurfaceLeaseStore: null,
    browserSurfaceMidWaitPollIntervalMs: undefined,
    browserSurfaceReadinessProbe: null,
    browserSurfaceReadinessTimeoutMs: undefined,
    browserSurfaceReplacementReceiptStore: null,
    listPersistedActiveRuns: async () => {
      claimReads.push(outcome(() => personScopeForConnectionOwner(systemScope("test: probe"), PERSON_A)));
      return CLAIMS;
    },
    log: { error: (message) => warnings.push(message), warn: (message) => warnings.push(message) },
    pendingBrowserSurfaceLaunches,
    resolveRunScopeForConnectorInstance,
    // The controller starts the run here; whatever runs now runs where the promotion runs.
    scheduleRun: (_connectorId, options) => {
      started.push({
        inRequest: outcome(() => personScopeForConnectionOwner(systemScope("test: probe"), options.scope.personId)),
        personId: options.scope.personId,
        runId: options.runId,
      });
    },
    startupControllerRunReconciliation: Promise.resolve(),
  });

  // Person B's request frees the surface B's run held.
  const releaseInBsRequest = () =>
    runAsRequest(async () => {
      const leaseB = leaseManager.getLease("lease_b");
      assert.ok(leaseB, "B's lease exists");
      await manager.releaseLease(leaseB, "other-managed", "run_b", createTraceContext());
    });
  return { claimReads, leaseManager, manager, releaseInBsRequest, started, warnings };
}

test("B's request frees the surface: A's restored waiter runs as A, outside B's request", async (t) => {
  const { claimReads, leaseManager, releaseInBsRequest, started, warnings } = setup(t, new Map());

  // The guard the detach keeps clear: inside a request, A's scope cannot be made from the connection's owner.
  const refused = await runAsRequest(async () => {
    try {
      await resolveRunScopeForConnectorInstance("managed");
      return "made";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });
  assert.match(refused, /a request cannot act as a connection's owner/);

  await releaseInBsRequest();

  assert.deepEqual(warnings, [], "the promotion did not fail");
  assert.equal(leaseManager.getLease("lease_b")?.status, "released");
  assert.deepEqual(started, [{ inRequest: "made", personId: PERSON_A, runId: "run_a" }]);
  assert.ok(claimReads.length > 0, "binding B's restored release read the claim list");
  assert.deepEqual(
    claimReads.filter((read) => read !== "made"),
    [],
    "no install-wide claim read ran inside B's request"
  );
});

test("B's request frees the surface: A's waiter still in memory keeps A's own scope", async (t) => {
  const scopeA = personScopeFromCheckedSubject(PERSON_A, "owner_session");
  const { claimReads, releaseInBsRequest, started, warnings } = setup(
    t,
    new Map([["run_a", { connectorInstanceId: "managed", runId: "run_a", scope: scopeA }]])
  );

  await releaseInBsRequest();

  assert.deepEqual(warnings, [], "the promotion did not fail");
  assert.deepEqual(started, [{ inRequest: "made", personId: PERSON_A, runId: "run_a" }]);
  assert.ok(claimReads.length > 0, "binding B's restored release read the claim list");
  assert.deepEqual(
    claimReads.filter((read) => read !== "made"),
    [],
    "no install-wide claim read ran inside B's request"
  );
});

test("B's Run Now expires A's restored wait without reading every claim inside B's request", async (t) => {
  // A's wait was restored after a restart and has run out; its launch options are not in memory.
  const { claimReads, leaseManager, manager, warnings } = setup(t, new Map(), "2026-05-12T12:00:00.000Z");

  const result = await runAsRequest(() =>
    manager.acquireManagedBrowserSurfaceForRun({
      automationMetadata: { automation_mode: "manual_only", automation_summary: "", trigger_kind: "manual" },
      connectorId: "other-managed",
      connectorInstanceId: "other-managed",
      manifest: B_MANIFEST,
      options: { scope: personScopeFromCheckedSubject(PERSON_B, "owner_session") },
      runId: "run_c",
      traceContext: createTraceContext(),
    })
  );

  assert.equal(leaseManager.getLease("lease_a")?.status, "deferred", "A's run-out wait expired");
  assert.ok(claimReads.length > 0, "binding A's expired wait read the claim list");
  assert.deepEqual(
    claimReads.filter((read) => read !== "made"),
    [],
    "no install-wide claim read ran inside B's request"
  );
  assert.deepEqual(warnings, [], "the expiry did not fail");
  assert.equal(result.kind, "early_return", "B's run waits for the surface B's other run holds");
});
