// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { onAt } from "../../settings/remote-access-snapshots.fixture.ts";

const origin = { value: "http://127.0.0.1:7664" };
let route: ReturnType<typeof onAt> | null = null;
let minted = 0;
let lastEnrollment: { local_binding_name: string };
const enrolled: { connector_id: string; connector_instance_id: string; local_binding_name: string; source_instance_id: string }[] = [];
const stub = (path: string, exports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { exports });
stub("../../lib/dashboard-access.ts", { requireDashboardAccess: async () => {} });
stub("../../lib/load-local-collector-support.ts", { loadLocalCollectorTemplates: async () => [{}] });
stub("../../lib/local-collector-support.ts", { resolveLocalCollectorEnrollmentKey: () => "practice" });
stub("../../lib/owner-token.ts", { getReferencePublicOrigin: async () => origin.value });
stub("../../lib/ref-client.ts", {
  createDeviceEnrollmentCode: async (input: typeof lastEnrollment) => { lastEnrollment = input; minted++; return { enrollment_code: "practice-code", expires_at: "2026-12-29T22:15:00Z" }; },
  listConnectorSummaries: () => ({ data: [] }),
  listDeviceExporterSourceInstances: () => ({ data: enrolled }),
});
stub("../../settings/reachability-forward.ts", { forwardReachability: async () => ({ result: { ok: true, data: { route, stayOn: null } } }) });

test("setup never issues a loopback command as an address for another computer", async () => {
  const saved = process.env.PDPP_MANAGED_DESKTOP_HOST;
  delete process.env.PDPP_MANAGED_DESKTOP_HOST;
  const { createProgramCommandAction, readProgramProgressAction } = await import("./program-actions.ts");
  try {
    assert.deepEqual(await createProgramCommandAction("practice"), { kind: "local-only" });
    assert.equal(minted, 0);
    const local = await createProgramCommandAction("practice", true);
    assert.equal(local.kind, "waiting");
    assert.ok(local.kind === "waiting" && local.reach === "this-computer" && local.command.includes(origin.value));
    assert.ok(local.displayCommand.includes("--code ••••••"));
    assert.ok(!local.displayCommand.includes("practice-code"));
    assert.equal(local.expiresInMinutes, 15);
    assert.equal(local.expiresAt, "2026-12-29T22:15:00Z");
    assert.equal(minted, 1);
    assert.deepEqual(lastEnrollment, {
      connector_id: "practice",
      expires_in_seconds: 900,
      local_binding_name: local.bindingName,
    });

    const firstBinding = lastEnrollment.local_binding_name;
    assert.match(firstBinding, /^practice-source-[a-f0-9]{16}$/);
    assert.ok(local.command.includes(`--profile ${firstBinding}`));
    process.env.PDPP_MANAGED_DESKTOP_HOST = "1";
    route = onAt("https://data.example.test", { validUntil: new Date(Date.now() + 30_000).toISOString() });
    const remote = await createProgramCommandAction("practice");
    assert.ok(remote.kind === "waiting" && remote.reach === "public" && remote.command.includes("https://data.example.test"));
    assert.notEqual(lastEnrollment.local_binding_name, firstBinding);
    enrolled.push({ connector_id: "practice", connector_instance_id: "first", local_binding_name: firstBinding, source_instance_id: "first-device" });
    assert.deepEqual(await readProgramProgressAction("practice", remote.bindingName), { kind: "not-enrolled" });
    enrolled.push({ connector_id: "practice", connector_instance_id: "second", local_binding_name: remote.bindingName, source_instance_id: "second-device" });
    const progress = await readProgramProgressAction("practice", remote.bindingName);
    assert.ok(progress.kind === "checked-in" && progress.command.includes("second-device"));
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
