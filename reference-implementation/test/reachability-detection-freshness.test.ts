// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTestingGozar, type TestingEffect } from "@tnunamak/gozar/testing";
import { projectDraft, projectInventory } from "../server/reachability/projection.ts";
import { ReachabilityService } from "../server/reachability/service.ts";
import { FixtureSecretBackend } from "./fixtures/reachability/secret-backend.ts";
import { untrustedStatePathReason } from "./helpers/trusted-state-path.ts";

const EFFECT_FIXTURES = "../../scripts/reachability/effect-fixtures.ts";
const untrusted = untrustedStatePathReason(tmpdir());
test("polls stay cold or stale; actionable reads refresh once and concurrent reads share detection", {
  skip: untrusted ?? false,
}, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const home = await mkdtemp(join(tmpdir(), "reachability-detection-"));
  const { createEffectFixtures } = await import(EFFECT_FIXTURES) as {
    createEffectFixtures(): { effects: TestingEffect[]; close(): Promise<void> };
  };
  const fixtures = createEffectFixtures();
  const identity = { bootId: "fixture-boot", instanceId: "fixture-instance" };
  const harness = await createTestingGozar({ effects: fixtures.effects, detectionTtlMs: 1000, identity, secretBackend: new FixtureSecretBackend() });
  t.after(async () => { await harness.close(); await fixtures.close(); await rm(home, { recursive: true }); });
  const service = new ReachabilityService(harness.gozar, {
    identity, hostCapabilities: {}, prepare: async () => {}, acknowledgeDisconnect: async () => {},
    query: { home, owner: "fixture-owner", schemaVersion: 1, target: "127.0.0.1:19876", requirements: {
      reach: "internet", transport: "https", address: "any", payloadAccess: "allow-provider", setup: "allow", protocols: [],
    } },
  });
  const probes = () => harness.events.length;
  const cold = projectInventory(await service.inventory());
  assert.ok(cold.providers.every(p => p.detection?.checkedAt === null && !p.detection.fresh));
  await service.inventory();
  assert.equal(probes(), 0);
  const fresh = projectInventory(await service.inventory(true));
  const firstProbes = probes();
  assert.ok(firstProbes > 0);
  assert.ok(fresh.providers.every(p => p.detection?.checkedAt && p.detection.fresh));
  await service.inventory();
  assert.equal(probes(), firstProbes);
  t.mock.timers.tick(1100);
  const stale = projectInventory(await service.inventory());
  assert.ok(stale.providers.every(p => p.detection?.checkedAt && !p.detection.fresh));
  assert.equal(probes(), firstProbes);
  await Promise.all([service.inventory(true), service.inventory(true)]);
  assert.equal(probes() - firstProbes, firstProbes, "two concurrent refresh reads run one set of provider probes");
  const provider = fresh.providers.find(p => p.providerId === "tailscale-funnel")!;
  assert.ok(provider.configuration.known !== false);
  const draft = await service.begin(provider.providerId, provider.configuration.revision);
  assert.ok(projectDraft(draft).detection?.checkedAt);
  const beforePolls = probes();
  await service.reload(provider.providerId, draft.draftId);
  await service.reload(provider.providerId, draft.draftId);
  assert.equal(probes(), beforePolls, "draft polls do not probe");
  const refreshed = await service.reload(provider.providerId, draft.draftId, true);
  assert.equal(refreshed.detection?.fresh, true);
  assert.ok(probes() > beforePolls);
});

test("the catalog response carries each way fact exactly as the library declares it", {
  skip: untrusted ?? false,
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "reachability-way-facts-"));
  const { createEffectFixtures } = await import(EFFECT_FIXTURES) as {
    createEffectFixtures(): { effects: TestingEffect[]; close(): Promise<void> };
  };
  const fixtures = createEffectFixtures();
  const identity = { bootId: "fixture-boot", instanceId: "fixture-instance" };
  const harness = await createTestingGozar({ effects: fixtures.effects, identity, secretBackend: new FixtureSecretBackend() });
  t.after(async () => { await harness.close(); await fixtures.close(); await rm(home, { recursive: true }); });
  const service = new ReachabilityService(harness.gozar, {
    identity, hostCapabilities: {}, prepare: async () => {}, acknowledgeDisconnect: async () => {},
    query: { home, owner: "fixture-owner", schemaVersion: 1, target: "127.0.0.1:19876", requirements: {
      reach: "internet", transport: "https", address: "any", payloadAccess: "allow-provider", setup: "allow", protocols: [],
    } },
  });
  const list = await service.inventory();
  // The catalog route sends this projection as JSON.
  const sent = JSON.parse(JSON.stringify(projectInventory(list))) as ReturnType<typeof projectInventory>;
  assert.ok(list.providers.length > 0);
  for (const [index, provider] of list.providers.entries()) {
    for (const key of ["addressStability", "displayName", "needsAccount"] as const) {
      assert.ok(provider[key], `${provider.providerId} declares ${key}`);
      assert.deepEqual(sent.providers[index]![key], provider[key], `${provider.providerId} ${key}`);
    }
  }
});

test("the inventory projection preserves declared way facts and omits absent facts", () => {
  const fields = {
    displayName: { known: true, value: "Public address" },
    addressStability: { known: true, value: "stable" },
    needsAccount: { known: true, value: true },
    portInAddress: { known: false, reason: "decided-at-start" },
    portNote: "Made-up note the way wrote about its port.",
    accountFree: { known: true, value: false },
    offered: { known: true, value: false, reason: "Library availability words." },
    person: {
      title: { known: true, value: "Library title" },
      line: { known: true, value: "Library line" },
      sentenceName: { known: true, value: "Library name" },
      reader: { known: false, reason: "not-declared" },
    },
  } as const;
  const unobserved = { known: false, reason: "not-observed" } as const;
  const available = { state: "available", reason: "ready" } as const;
  const provider = {
    label: "Public address",
    reach: "internet",
    transport: "https",
    availability: { session: available, attached: available, durable: available },
    configuration: { revision: "revision-1", scopeId: "scope-1", actions: [], inputRequirements: [], credentials: {}, values: {} },
    copy: { human: { name: unobserved, address: unobserved, summary: unobserved, setup: unobserved } },
    idleTimeoutMs: unobserved,
    facts: [],
    prerequisites: [],
  } satisfies Omit<Parameters<typeof projectInventory>[0]["providers"][number], "providerId" | keyof typeof fields>;
  const catalog = {
    schemaVersion: 1,
    catalogRevision: "catalog-1",
    observedAt: "2026-12-08T00:00:00.000Z",
    providers: [{ ...provider, providerId: "declared", ...fields }, { ...provider, providerId: "absent" }],
  };
  const project = (providers: typeof catalog.providers) =>
    projectInventory({ ...catalog, providers } as unknown as Parameters<typeof projectInventory>[0]);
  const [declared] = project(catalog.providers.slice(0, 1)).providers;
  for (const [key, value] of Object.entries(fields)) {
    assert.deepEqual(Reflect.get(declared!, key), value, key);
  }
  const [absent] = project(catalog.providers.slice(1)).providers;
  for (const key of Object.keys(fields)) {
    assert.equal(Object.hasOwn(absent!, key), false, key);
  }
});

test("the inventory projection sends each way's words for a person and each step's, field by field", () => {
  const unobserved = { known: false, reason: "not-observed" } as const;
  const available = { state: "available", reason: "ready" } as const;
  const person = {
    title: { known: true, value: "Example way" },
    line: { known: true, value: "Free. Needs an example account." },
    sentenceName: { known: false, reason: "not-declared" },
    reader: { known: true, value: "The example service" },
  } as const;
  const stepWords = { title: "Paste your example token", obtainHelp: "Copy it from the example dashboard.", fieldLabel: "Your example token" };
  const input = {
    id: "token", actionId: "auth", kind: "text", label: "Library label", help: "Library help", required: true, secret: true,
    obtainUrl: "https://dashboard.example.test/token", validation: "syntax-only", person: stepWords,
  };
  const action = {
    id: "auth", kind: "provide-secret", label: "Library action label", digest: "digest-1", inputId: "token", required: true,
    obtainUrl: "https://dashboard.example.test/token",
    disclosure: { revision: "disc-1", text: "Library text", links: [] },
    person: { ...stepWords, fieldLabel: null },
  };
  const provider = {
    providerId: "declared",
    label: "Label",
    reach: "internet",
    transport: "https",
    availability: { session: available, attached: available, durable: available },
    configuration: { revision: "revision-1", scopeId: "scope-1", actions: [action], inputRequirements: [input], credentials: {}, values: {} },
    copy: { human: { name: unobserved, address: unobserved, summary: unobserved, setup: unobserved } },
    idleTimeoutMs: unobserved,
    facts: [],
    prerequisites: [],
    person,
    offered: { known: true, value: true },
  };
  const absent = { ...provider, providerId: "absent", person: undefined, offered: undefined, configuration: { ...provider.configuration, actions: [{ ...action, person: undefined }], inputRequirements: [{ ...input, person: undefined }] } };
  const [sent, none] = projectInventory({
    schemaVersion: 1, catalogRevision: "catalog-1", observedAt: "2026-12-08T00:00:00.000Z",
    providers: [provider, absent] as unknown as Parameters<typeof projectInventory>[0]["providers"],
  }).providers;
  assert.deepEqual(sent!.person, person);
  assert.deepEqual(sent!.offered, { known: true, value: true });
  assert.deepEqual(sent!.configuration.known && sent!.configuration.actions[0]!.person, { ...stepWords, fieldLabel: null });
  assert.deepEqual(sent!.configuration.known && sent!.configuration.inputRequirements[0]!.person, stepWords);
  // A library that sends no words sends none on: the page must not be handed a guess.
  assert.equal(Object.hasOwn(none!, "person"), false);
  assert.equal(Object.hasOwn(none!, "offered"), false);
  assert.equal(none!.configuration.known && Object.hasOwn(none!.configuration.actions[0]!, "person"), false);
  assert.equal(none!.configuration.known && Object.hasOwn(none!.configuration.inputRequirements[0]!, "person"), false);
});
