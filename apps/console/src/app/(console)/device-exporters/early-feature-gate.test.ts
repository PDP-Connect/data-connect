// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

let deviceSources: boolean | null;
const reads: string[] = [];
const effects: string[] = [];
const writes: Array<{ method?: string; path: string }> = [];
const deviceConnection = "cin_device";
const accountConnection = "cin_account";
const mixedConnector = "mixed-connector";

function mockLocal(path: string, exports: Record<string, unknown>) {
  mock.module(new URL(path, import.meta.url).href, { exports });
}

mock.module("next/cache", { exports: { revalidatePath: (path: string) => effects.push(`revalidate:${path}`) } });
mock.module("next/navigation", {
  exports: { notFound: () => { throw new Error("TEST_NOT_FOUND"); }, unstable_rethrow: () => {} },
});
const readEarlyFeatures = async () =>
  deviceSources === null ? null : { chat: false, developmentSources: false, deviceSources };
mockLocal("../lib/app-config-client.ts", { readEarlyFeatures });
mockLocal("../lib/ref-client.ts", {
  readEarlyFeatures,
  createDeviceEnrollmentCode: async () => {
    effects.push("enroll");
    return { enrollment_code: "example" };
  },
  getRunStatus: async (runId: string) => ({
    connector_instance_id: runId === "device-run" ? deviceConnection : accountConnection,
  }),
  listConnectionsByConnector: async (id: string) => {
    reads.push(`connector:${id}`);
    return id === mixedConnector ? [{ source_kind: "account" }, { source_kind: "local_device" }] : [{ source_kind: "account" }];
  },
  listConnectorSummaries: async ({ connectionRouteId }: { connectionRouteId: string }) => {
    reads.push(`connection:${connectionRouteId}`);
    return { data: [
      // Unrelated rows cannot supply the source kind for this request.
      { connection_id: "foreign", source_kind: "account" },
      { connection_id: connectionRouteId, source_kind: connectionRouteId === deviceConnection ? "local_device" : "account" },
    ] };
  },
  listDeviceExporterSourceInstances: async () => {
    effects.push("list devices");
    return { data: [] };
  },
  revokeDeviceExporter: async (id: string, onlyUnused?: boolean) => {
    effects.push(`revoke:${id}:${onlyUnused === true}`);
  },
});
mockLocal("../lib/owner-token.ts", {
  getAsInternalUrl: () => "http://reference.invalid",
  getReferencePublicOrigin: async () => "https://reference.invalid",
  getOwnerToken: async () => "isolated-test-token",
  getRsInternalUrl: () => "http://reference.invalid",
  referenceFetch: async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    writes.push({ method: init?.method, path });
    return Response.json(
      { policy_warning: null, run_id: "test-run", status: "cancel_requested" },
      { status: path.endsWith("/cancel") ? 202 : 200 }
    );
  },
  ReferenceServerUnreachableError: Error,
  withOwnerSessionCookie: async (init: RequestInit) => init,
});
mockLocal("../lib/dashboard-access.ts", { requireDashboardAccess: async () => {} });
mockLocal("../lib/verify-session.ts", { verifyDashboardSession: async () => {} });
mockLocal("../lib/rs-client.ts", { listOwnerConnectorTemplates: async () => [{}] });
mockLocal("../lib/local-collector-support.ts", { resolveLocalCollectorEnrollmentKey: () => "local-example" });
mockLocal("../settings/reachability-forward.ts", { forwardReachability: async () => ({ result: { ok: false } }) });
mockLocal("../settings/remote-access-view.ts", { provenAddress: () => null });

const unavailable = /Data sources on your own devices are not available/;
const config = { enabled: true, every: "30m" };
let deviceActions: typeof import("./actions.ts");
let scheduleActions: typeof import("../schedules/actions.ts");
let operator: typeof import("../lib/operator-runs.ts");

beforeEach(async () => {
  deviceSources = true;
  reads.length = 0;
  effects.length = 0;
  writes.length = 0;
  deviceActions ??= await import("./actions.ts");
  scheduleActions ??= await import("../schedules/actions.ts");
  operator ??= await import("../lib/operator-runs.ts");
});

function form(entries: Readonly<Record<string, string>>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.append(name, value);
  return data;
}

test("disabled or unavailable switch rejects enrollment/revocations before any device mutation", async () => {
  for (const disabled of [false, null]) {
    deviceSources = disabled;
    await assert.rejects(deviceActions.createEnrollmentCodeAction({ ok: null }, form({ connector_id: "local-example", local_binding_name: "computer" })), unavailable);
    await assert.rejects(deviceActions.revokeDeviceExporterAction(form({ device_id: "dev_1", confirm_revoke: "yes" })), unavailable);
    await assert.rejects(deviceActions.revokeUnusedDeviceExportersAction(["dev_2"]), unavailable);
    assert.equal(effects.length, 0);
  }

  deviceSources = true;
  assert.equal((await deviceActions.createEnrollmentCodeAction({ ok: null }, form({ connector_id: "local-example", local_binding_name: "computer" }))).ok, true);
  await deviceActions.revokeDeviceExporterAction(form({ device_id: "dev_1", confirm_revoke: "yes" }));
  assert.deepEqual(await deviceActions.revokeUnusedDeviceExportersAction(["dev_2", "dev_2"]), []);
  assert.deepEqual(effects.filter((effect) => !effect.startsWith("revalidate:")), ["enroll", "revoke:dev_1:false", "revoke:dev_2:true"]);
});

test("local program setup cannot mint a code or poll device progress with the switch off", async () => {
  deviceSources = false;
  const program = await import("../sources/add/program-actions.ts");
  const result = await program.createProgramCommandAction("local-example");
  assert.ok(result.kind === "failed");
  assert.match(result.message, unavailable);
  await assert.rejects(program.readProgramProgressAction("local-example", "2026-01-01"), unavailable);
  assert.equal(effects.length, 0);

  deviceSources = true;
  assert.equal((await program.createProgramCommandAction("local-example")).kind, "waiting");
  assert.deepEqual(await program.readProgramProgressAction("local-example", "2026-01-01"), { kind: "not-enrolled" });
  assert.deepEqual(effects, ["enroll", "list devices"]);
});

test("save, pause, resume, and delete all refuse a resolved device schedule without mutation", async () => {
  type ScheduleCall = (connector: string, connection?: string) => Promise<{ ok: boolean; message?: string }>;
  const operations: ScheduleCall[] = [
    (connector, connection) => scheduleActions.upsertScheduleAction(connector, { ...config, connectionId: connection }),
    scheduleActions.pauseScheduleAction,
    scheduleActions.resumeScheduleAction,
    scheduleActions.deleteScheduleAction,
  ];
  deviceSources = false;
  for (const run of operations) {
    for (const [connector, connection] of [["client-supplied-connector", deviceConnection], [mixedConnector]] as const) {
      const result = await run(connector, connection);
      assert.equal(result.ok, false);
      assert.match(result.message ?? "", unavailable);
    }
  }
  assert.equal(writes.length, 0);
  assert.equal(effects.length, 0);
  for (const run of operations) assert.equal((await run(mixedConnector, accountConnection)).ok, true);
  assert.deepEqual(writes.map((write) => write.path), [
    `/_ref/connections/${accountConnection}/schedule`,
    `/_ref/connections/${accountConnection}/schedule/pause`,
    `/_ref/connections/${accountConnection}/schedule/resume`,
    `/_ref/connections/${accountConnection}/schedule`,
  ]);

  deviceSources = true;
  writes.length = 0;
  reads.length = 0;
  for (const run of operations) assert.equal((await run("local-example", deviceConnection)).ok, true);
  assert.equal(reads.length, 0);
  assert.deepEqual(writes.map((write) => write.method), ["PUT", "POST", "POST", "DELETE"]);
});

test("run now, related run cancellation and source changes share the same server-side gate", async () => {
  deviceSources = false;
  const connectionTarget = `/_ref/connections/${deviceConnection}`;
  const runTarget = "/_ref/runs/device-run";
  const attempted = [
    [`${connectionTarget}/run`, () => operator.runConnectionNow(deviceConnection)],
    [`/_ref/connectors/${mixedConnector}/run`, () => operator.runConnectorNow(mixedConnector)],
    [`${runTarget}/cancel`, () => operator.cancelRun("device-run")],
    [`${runTarget}/interaction`, () => operator.submitRunInteraction("device-run", { interactionId: "interaction", status: "cancelled" })],
    [`${runTarget}/run-interaction-stream`, () => operator.mintRunInteractionStream("device-run", { interactionId: "interaction" })],
    [`${runTarget}/run-interaction-stream/reach-failure`, () => operator.reportRunInteractionStreamReachFailure("device-run", { httpStatus: null, interactionId: "interaction", reason: "not_available" })],
    [`${connectionTarget}/pause`, () => operator.pauseConnection(deviceConnection)],
    [`${connectionTarget}/resume`, () => operator.resumeConnection(deviceConnection)],
    [connectionTarget, () => operator.setConnectionDisplayName(deviceConnection, "Name")],
    [`${connectionTarget}/reset-state`, () => operator.resetConnectionState(deviceConnection)],
    [`${connectionTarget}/revoke`, () => operator.revokeConnection(deviceConnection)],
    [`${connectionTarget}/reactivate`, () => operator.reactivateConnection(deviceConnection)],
    [`${connectionTarget}/browser-profile/purge`, () => operator.purgeConnectionBrowserProfile(deviceConnection)],
    [connectionTarget, () => operator.deleteConnection(deviceConnection)],
    [`${connectionTarget}/coverage-horizon`, () => operator.confirmCoverageHorizon(deviceConnection, {
      basis: "provider_stated", earliest_available: null, reason: "provider_retention_policy", stream: null,
    })],
    [`${connectionTarget}/acknowledge-loss`, () => operator.acknowledgeConnectionLoss(deviceConnection, "Owner", {
      cause: "provider_deleted_upstream", scope: "total",
    })],
  ] as const;
  for (const [, call] of attempted) await assert.rejects(call, unavailable);
  assert.equal(writes.length, 0);
  assert.deepEqual(await operator.runConnectionNow(accountConnection), { policy_warning: null, run_id: "test-run", status: "cancel_requested" });
  assert.deepEqual(await operator.cancelRun("account-run"), { status: "cancel_requested" });
  assert.deepEqual(writes.map((write) => write.path), [`/_ref/connections/${accountConnection}/run`, "/_ref/runs/account-run/cancel"]);

  deviceSources = true;
  writes.length = 0;
  reads.length = 0;
  for (const [, call] of attempted) await call();
  assert.equal(reads.length, 0);
  assert.deepEqual(writes.map((write) => write.path), attempted.map(([path]) => path));
});

test("configuration proposals and confirmations refuse a device target before forwarding", async () => {
  const { proposeConnectionConfig, confirmConnectionConfigRevision } = await import("../lib/connection-config-client.ts");
  const target = {
    baseEpoch: 1,
    baseRevision: 1,
    config: {},
    connectionId: deviceConnection,
    sourceOfChange: "test",
  };
  deviceSources = false;
  await assert.rejects(proposeConnectionConfig(target), unavailable);
  await assert.rejects(confirmConnectionConfigRevision(deviceConnection, 2), unavailable);
  assert.equal(writes.length, 0);

  deviceSources = true;
  await proposeConnectionConfig(target);
  await confirmConnectionConfigRevision(deviceConnection, 2);
  assert.deepEqual(writes.map(({ method, path }) => [method, path]), [
    ["POST", `/v1/owner/connections/${deviceConnection}/config/revisions`],
    ["POST", `/v1/owner/connections/${deviceConnection}/config/revisions/2/confirm`],
  ]);
});

test("the device exporter layout keeps giving not found with the switch off", async () => {
  const { default: layout } = await import("./layout.tsx");
  deviceSources = false;
  await assert.rejects(layout({ children: "devices" }), /TEST_NOT_FOUND/);
  deviceSources = true;
  assert.equal(await layout({ children: "devices" }), "devices");
});
