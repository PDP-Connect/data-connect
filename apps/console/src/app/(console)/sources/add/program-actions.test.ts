// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { onAt } from "../../settings/remote-access-snapshots.fixture.ts";

const origin = { value: "http://127.0.0.1:7664" };
let route: ReturnType<typeof onAt> | null = null;
let minted = 0;
let lastEnrollment: unknown;
const stub = (path: string, exports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { exports });
stub("../../lib/dashboard-access.ts", { requireDashboardAccess: async () => {} });
stub("../../lib/load-local-collector-support.ts", { loadLocalCollectorTemplates: async () => [{}] });
stub("../../lib/local-collector-support.ts", { resolveLocalCollectorEnrollmentKey: () => "practice" });
stub("../../lib/owner-token.ts", { getReferencePublicOrigin: async () => origin.value });
stub("../../lib/ref-client.ts", {
  createDeviceEnrollmentCode: async (input: unknown) => { lastEnrollment = input; minted++; return { enrollment_code: "practice-code" }; },
  listConnectorSummaries() {},
  listDeviceExporterSourceInstances() {},
});
stub("../../settings/reachability-forward.ts", { forwardReachability: async () => ({ result: { ok: true, data: { route, stayOn: null } } }) });

test("setup never issues a loopback command as an address for another computer", async () => {
  const saved = process.env.PDPP_MANAGED_DESKTOP_HOST;
  delete process.env.PDPP_MANAGED_DESKTOP_HOST;
  const { createProgramCommandAction } = await import("./program-actions.ts");
  try {
    assert.deepEqual(await createProgramCommandAction("practice"), { kind: "local-only" });
    assert.equal(minted, 0);
    const local = await createProgramCommandAction("practice", true);
    assert.equal(local.kind, "waiting");
    assert.ok(local.kind === "waiting" && local.reach === "this-computer" && local.command.includes(origin.value));
    assert.ok(local.displayCommand.includes("--code ••••••"));
    assert.ok(!local.displayCommand.includes("practice-code"));
    assert.equal(local.expiresInMinutes, 15);
    assert.equal(minted, 1);
    assert.deepEqual(lastEnrollment, {
      connector_id: "practice",
      display_name: "This computer",
      expires_in_seconds: 900,
      local_binding_name: "this-computer",
    });

    process.env.PDPP_MANAGED_DESKTOP_HOST = "1";
    route = onAt("https://data.example.test", { validUntil: new Date(Date.now() + 30_000).toISOString() });
    const remote = await createProgramCommandAction("practice");
    assert.ok(remote.kind === "waiting" && remote.reach === "public" && remote.command.includes("https://data.example.test"));
    route = onAt("https://data.example.test", { validUntil: new Date(Date.now() - 30_000).toISOString() });
    assert.deepEqual(await createProgramCommandAction("practice"), { kind: "local-only" });
    assert.equal(minted, 2);

    origin.value = "http://192.168.8.9:7664";
    const network = await createProgramCommandAction("practice");
    assert.ok(network.kind === "waiting" && network.reach === "private-network" && network.command.includes(origin.value));
  } finally {
    if (saved === undefined) delete process.env.PDPP_MANAGED_DESKTOP_HOST;
    else process.env.PDPP_MANAGED_DESKTOP_HOST = saved;
  }
});
