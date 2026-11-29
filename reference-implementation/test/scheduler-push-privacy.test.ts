// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { SchedulerOptions } from "../runtime/scheduler.ts";

let options: SchedulerOptions;
const runtime = await import("../runtime/scheduler.ts");
mock.module("../runtime/scheduler.ts", { namedExports: { ...runtime, createScheduler: (value: SchedulerOptions) => {
  options = value;
  return { start() {}, stop() {} };
} } });
const control = await import("../server/ref-control.ts");
mock.module("../server/ref-control.ts", { namedExports: { ...control, getConnectorSummaryForRoute: async () => ({
  display_name: "Payroll staging", connector_display_name: "Example service", connection_id: "connection", rendered_verdict: {},
}) } });
const push = await import("../server/web-push-notifications.ts");
const payloads: { title: string; body: string }[] = [];
mock.module("../server/web-push-notifications.ts", { namedExports: { ...push,
  fanoutEscalationWebPush: async (args: Parameters<typeof push.buildEscalationPushPayload>[0]) => { payloads.push(push.buildEscalationPushPayload(args)); },
  fanoutPendingInteractionWebPush: async (args: Parameters<typeof push.buildPendingInteractionPushPayload>[0]) => { payloads.push(push.buildPendingInteractionPushPayload(args)); },
} });
const auth = await import("../server/auth.ts");
mock.module("../server/auth.ts", { namedExports: { ...auth, getConnectorManifest: async () => ({ display_name: "Example service" }) } });
const { createReferenceSchedulerManager } = await import("../server/scheduler-manager-factory.ts");

test("both scheduler push paths keep owner-entered labels off the lock screen", async () => {
  const manager = createReferenceSchedulerManager({
    controller: { issueRuntimeOwnerToken: async () => "token" }, runtimeContext: {}, connectorPathResolver: () => "/fixture", getManifestRefreshPolicy: () => ({ mode: "background" }), logger: { info() {}, warn() {}, error() {}, debug() {} },
    schedulerStore: { listSchedules: async () => [{ enabled: true, connector_id: "example", connector_instance_id: "connection", interval_seconds: 60 }] },
    webPushConfig: { enabled: false }, webPushSubscriptionStore: {},
    createConnectorInstanceStore: () => ({}), createConnectorInstanceCredentialStore: () => ({}),
  } as unknown as Parameters<typeof createReferenceSchedulerManager>[0]);
  try {
    await manager.start();
    await options.onInteraction!({ run_id: "run", connector_id: "example", connector_display_name: "Example service", request_id: "request" });
    await options.onHumanRequiredStateEscalation!({ connectorId: "example", connectorInstanceId: "connection", reason: "blocked" });
    assert.equal(payloads.length, 2);
    for (const payload of payloads) {
      assert.doesNotMatch(`${payload.title} ${payload.body}`, /Payroll staging/);
      assert.match(payload.title, /Example service/);
    }
  } finally { manager.stop(); }
});

test("server bootstrap's inline scheduler does not substitute private summary labels", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../server/index.ts", import.meta.url), "utf8");
  const scheduler = source.slice(source.indexOf("function createReferenceSchedulerManager("));
  assert.doesNotMatch(scheduler, /formatConnectionDisplayName\(summary\.display_name/);
  assert.doesNotMatch(scheduler, /formatConnectionDisplayName\(source\?\.display_name/);
});
