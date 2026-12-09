// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Staying on, against the real relay library: its catalog, consent, `forward` engine and a real
// detached session controller, with a synthetic provider whose effects run in this process.
// A restart is a shutdown of one service and a boot of a fresh one on the same folders.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import type { Fact, OriginAcknowledgmentRequest, Query } from "@tnunamak/gozar";
import { ReachabilityService, restartCandidates } from "../server/reachability/service.ts";
import type { StayOnStatus } from "../server/reachability/stay-on.ts";
import { STAY_ON_TRUST_MS, StayOn, stayIntentFile } from "../server/reachability/stay-on.ts";
import { FixtureSecretBackend } from "./fixtures/reachability/secret-backend.ts";
import { stayOnWorld } from "./fixtures/stay-on-world.ts";
import { untrustedStatePathReason } from "./helpers/trusted-state-path.ts";

// The library refuses every state path inside the repo's test sandbox (see the helper); there these
// tests say why they cannot run. Run them directly: node --import tsx --test test/reachability-stay-on.test.ts
const untrusted = untrustedStatePathReason(tmpdir());
const realLibrary = { skip: untrusted ? `the library refuses every state path here: ${untrusted}` : false };

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "stay-on-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { home: join(root, "home"), registryDir: join(root, "registry"), stateDir: join(root, "state") };
}

async function listener(t: TestContext) {
  const server = http.createServer((_req, res) => res.end("app"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  return `127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
}

/** The proof loop's wait, advanced by the test: tick() lets one check run and resolves when it is done. */
function manualPause() {
  let waiting: (() => void)[] = [];
  let arrived: (() => void) | null = null;
  const pause = (_ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      waiting.push(resolve);
      signal.addEventListener("abort", () => resolve(), { once: true });
      arrived?.();
    });
  return {
    pause,
    async tick() {
      const next = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const run = waiting;
      waiting = [];
      for (const resolve of run) {
        resolve();
      }
      await next;
    },
  };
}

type Dirs = Awaited<ReturnType<typeof scratch>>;

/** One server process's worth of staying-on, wired the way the service wires it. */
async function boot(
  t: TestContext,
  dirs: Dirs,
  target: string,
  options: { facts?: Fact[]; now?: () => number; currentTarget?: () => Promise<string> } = {}
) {
  let stayOn: StayOn | null = null;
  const acks: OriginAcknowledgmentRequest[] = [];
  const world = await stayOnWorld({
    home: dirs.home,
    registryDir: dirs.registryDir,
    ...(options.facts ? { facts: options.facts } : {}),
    acknowledge: async (request) => {
      acks.push(request);
      const reply = stayOn?.acknowledge(request);
      if (!reply) {
        throw new Error("not acknowledged");
      }
      return reply;
    },
  });
  const ticks = manualPause();
  stayOn = new StayOn({
    api: world.api,
    home: dirs.home,
    intents: stayIntentFile(dirs.stateDir),
    currentTarget: options.currentTarget ?? (async () => target),
    pause: ticks.pause,
    ...(options.now ? { now: options.now } : {}),
  });
  const port = Number(target.split(":")[1]);
  t.after(async () => {
    await stayOn?.shutdown(3000).catch(() => undefined);
    await world.dispose(port);
  });
  const query = {
    schemaVersion: 1,
    home: dirs.home,
    owner: "dataconnect-owner",
    target,
    usage: { kind: "session", lifetimeMs: 3_600_000 },
    requirements: {
      reach: "internet",
      transport: "https",
      payloadAccess: "allow-provider",
      address: "any",
      setup: "allow",
      protocols: [],
    },
  } as unknown as Query;
  const review = async () => {
    const candidate = (await world.api.catalogRoutes(query)).candidates.find((item) => item.eligible)!;
    return { candidate, query: { ...query, providerId: candidate.providerId } as Query };
  };
  return { stayOn, world, acks, ticks, review, turnOn: async () => stayOn?.turnOn(await review()) };
}

/** Every status the owner could have read, in order, without repeats. */
function statuses(stayOn: StayOn) {
  const seen: StayOnStatus["state"][] = [stayOn.status().state];
  stayOn.on(() => {
    const state = stayOn.status().state;
    if (seen.at(-1) !== state) {
      seen.push(state);
    }
  });
  return seen;
}

test(
  "an address left on comes back after a restart, through Turning on again, with no approval asked",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const first = await boot(t, dirs, target);
    const route = await first.turnOn();
    assert.equal(first.stayOn.status().state, "on");
    await first.stayOn.shutdown(3000);

    const second = await boot(t, dirs, target);
    const seen = statuses(second.stayOn);
    await second.stayOn.resume();
    const status = second.stayOn.status();
    assert.equal(status.state, "on");
    assert.deepEqual(seen, ["returning", "on"], "from the first read the owner sees Turning on again, then on");
    assert.ok(!seen.includes("needs-you"), "the unchanged approval is reused");
    if (status.state === "on" && status.address !== route.published) {
      assert.equal(status.changedFrom, URL.parse(route.published!)?.origin, "a changed address is never silent");
    }
    assert.ok(second.acks.every((ack) => ack.owner === second.stayOn.owner && ack.target === target));
  }
);

test("an address the owner turned off stays off after a restart", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  const first = await boot(t, dirs, target);
  await first.turnOn();
  await first.stayOn.turnOff();
  await first.stayOn.shutdown(3000);

  const second = await boot(t, dirs, target);
  const seen = statuses(second.stayOn);
  await second.stayOn.resume();
  assert.deepEqual(seen, ["off"]);
  assert.equal(second.stayOn.publishedOrigin(), null);
});

test("when the library cannot bring it back, the status says Off since and why", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  const first = await boot(t, dirs, target);
  await first.turnOn();
  await first.stayOn.shutdown(3000);

  // The app's own listener moved to a port where nothing listens: the library refuses to publish.
  const closed = "127.0.0.1:1";
  const second = await boot(t, dirs, target, { currentTarget: async () => closed });
  await second.stayOn.resume();
  const status = second.stayOn.status();
  assert.equal(status.state, "off-since");
  if (status.state === "off-since") {
    assert.equal(status.cause, "invalid_input");
  }
  assert.equal(second.stayOn.publishedOrigin(), null);
});

test("a changed approval is asked once after a restart, and the status says why", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  const first = await boot(t, dirs, target);
  await first.turnOn();
  await first.stayOn.shutdown(3000);

  const changed: Fact[] = [
    {
      id: "fixture-changed",
      label: "Cost details",
      value: "A cost the owner has not seen.",
      known: true,
      group: "cost",
      affectsConsent: true,
      source: "https://example.invalid/",
      asOf: "2026-12-09",
    } as unknown as Fact,
  ];
  // A new registry folder: the library's module cache keys a provider module by its path.
  const second = await boot(t, { ...dirs, registryDir: `${dirs.registryDir}-changed` }, target, { facts: changed });
  await second.stayOn.resume();
  assert.deepEqual(second.stayOn.status(), { state: "needs-you", reason: "approval-changed" });
  assert.equal(second.stayOn.publishedOrigin(), null);
  // The owner looks at the new review and approves it: the parked run continues.
  await second.turnOn();
  assert.equal(second.stayOn.status().state, "on");
});

test("no timer ends it: past one hour the address is on while its checks pass", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  let clock = Date.now();
  const world = await boot(t, dirs, target, { now: () => clock });
  await world.turnOn();
  for (let minutes = 0; minutes <= 60; minutes += 10) {
    clock += 10 * 60_000;
    await world.ticks.tick();
  }
  assert.equal(world.stayOn.status().state, "on");
  assert.match(world.stayOn.publishedOrigin(clock) ?? "", /^https:\/\//u);
});

test("the app re-proves the carried address every round, and every round passes", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  const world = await boot(t, dirs, target);
  await world.turnOn();
  // Each round is a fresh proof through the address (routeStatus), never the library's watch.
  const realStatus = world.world.api.routeStatus;
  const proofs: string[] = [];
  world.world.api.routeStatus = async (request) => {
    const route = await realStatus(request);
    if (route.verification.status === "verified") {
      proofs.push(route.verification.checkedAt ?? "");
    }
    return route;
  };
  for (let round = 0; round < 8; round++) {
    await world.ticks.tick();
    assert.equal(world.stayOn.currentRoute()?.verification.status, "verified", `round ${round + 1}`);
    assert.equal(proofs.length, round + 1, `round ${round + 1} was proved`);
  }
  assert.equal(proofs.length, 8, "8 of 8 checks verified");
  assert.equal(world.stayOn.status().state, "on");
});

test(
  "a failing check says Off since at once; a passing one keeps it on; no check for too long is not on",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    let clock = Date.now();
    const world = await boot(t, dirs, target, { now: () => clock });
    const route = await world.turnOn();
    const realStatus = world.world.api.routeStatus;
    world.world.api.routeStatus = async () => {
      throw Object.assign(new Error("gone"), { code: "provider_unavailable" });
    };
    clock += 1000;
    await world.ticks.tick();
    assert.deepEqual(world.stayOn.status(), {
      state: "off-since",
      since: new Date(clock).toISOString(),
      cause: "address_stopped",
      oldAddress: URL.parse(route.published!)?.origin,
    });
    assert.equal(world.stayOn.publishedOrigin(clock), null);
    world.world.api.routeStatus = realStatus;
    clock += 1000;
    await world.ticks.tick();
    assert.equal(world.stayOn.status().state, "on");
    clock += STAY_ON_TRUST_MS + 1;
    assert.equal(
      world.stayOn.status().state,
      "off-since",
      "the app does not say on past its last check plus the stated interval"
    );
  }
);

test(
  "the acknowledgment exception admits only the managed run's own scope, only while the choice is on",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const world = await boot(t, dirs, target);
    await world.turnOn();
    const ack = world.acks.at(-1)!;
    assert.ok(ack, "the managed run asked for an acknowledgment");
    assert.ok(world.stayOn.acknowledge(ack));
    assert.equal(
      world.stayOn.acknowledge({ ...ack, owner: "someone-else" }),
      null,
      "another owner is not this exception's"
    );
    for (const [label, request] of [
      ["another target", { ...ack, target: "127.0.0.1:9" }],
      ["another home", { ...ack, home: `${dirs.home}-other` }],
      ["another way", { ...ack, providerId: "another-way" }],
      ["another kind of route", { ...ack, handle: { ...ack.handle, kind: "attached" as const } }],
    ] as const) {
      assert.throws(() => world.stayOn.acknowledge(request), /origin_acknowledgment_scope_mismatch/u, label);
    }
    await world.stayOn.turnOff();
    assert.throws(() => world.stayOn.acknowledge(ack), /origin_acknowledgment_scope_mismatch/u, "turned off: refused");
  }
);

test(
  "an address whose transport is up but answers 502 is not on: the check goes through the address",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    let clock = Date.now();
    const world = await boot(t, dirs, target, { now: () => clock });
    const route = await world.turnOn();
    const origin = URL.parse(route.published!)!.origin;
    world.world.relay.status = 502;
    clock += 1000;
    await world.ticks.tick();
    assert.ok(world.world.transportUp(origin), "the provider's connection is still up");
    assert.deepEqual(world.stayOn.status(), {
      state: "off-since",
      since: new Date(clock).toISOString(),
      cause: "address_stopped",
      oldAddress: origin,
    });
    assert.equal(world.stayOn.publishedOrigin(clock), null);
  }
);

// --- Through the real service: the owner's Turn on, the page's state, a restart ----------------------

const hostCapabilities = Object.fromEntries(
  ["installer.execute", "privilege.elevate", "secrets.backend", "runtime.attached", "runtime.durable"].map((id) => [
    id,
    { known: true as const, value: id === "secrets.backend" || id === "runtime.attached" },
  ])
);

async function serviceBoot(t: TestContext, dirs: Dirs, target: string) {
  let service: ReachabilityService | null = null;
  const identity = { bootId: `boot-${Math.random()}`, instanceId: "fixture-instance" };
  const world = await stayOnWorld({
    home: dirs.home,
    registryDir: dirs.registryDir,
    embedding: { identity, secretBackend: new FixtureSecretBackend(), hostCapabilities },
    acknowledge: async (request) => {
      if (!service) {
        throw new Error("the service is not up yet");
      }
      return service.acknowledgeOrigin(request);
    },
  });
  const ticks = manualPause();
  const query = {
    schemaVersion: 1,
    home: dirs.home,
    owner: "fixture-owner",
    target,
    requirements: {
      reach: "this-device",
      transport: "any",
      payloadAccess: "allow-provider",
      address: "any",
      setup: "allow",
      protocols: [],
    },
  } as never;
  const stayOn = new StayOn({
    api: world.api,
    home: dirs.home,
    intents: stayIntentFile(dirs.stateDir),
    currentTarget: async () => target,
    pause: ticks.pause,
  });
  service = new ReachabilityService(world.api as never, {
    identity,
    hostCapabilities,
    query,
    stayOn,
    prepare: async () => undefined,
    acknowledgeDisconnect: async () => undefined,
    currentTarget: async () => target,
  });
  const port = Number(target.split(":")[1]);
  t.after(async () => {
    service?.closeObservers();
    await stayOn.shutdown(3000).catch(() => undefined);
    await world.dispose(port);
  });
  return { service, world, ticks, stayOn };
}

/** The owner's Turn on, through the service: choose the way, review it, approve it. */
async function ownerTurnsOn(service: ReachabilityService) {
  const provider = (await service.inventory()).providers.find((item) => item.reach === "internet")!;
  assert.ok(provider.configuration.known !== false);
  const draft = await service.begin(provider.providerId, (provider.configuration as { revision: string }).revision);
  const review = await service.review(draft.draftId, { kind: "session", lifetimeMs: 3_600_000 });
  const intent = service.operationIntent(review.id);
  const route = await service.apply("operation-1", review.id, {
    kind: "route",
    consentFactsDigest: review.candidate.consentFactsDigest,
    acknowledgeDisconnect: true,
  });
  return { route, intent };
}

const noJournal = {
  recordCleanupUnconfirmed: async () => undefined,
  recordRecovered: async () => undefined,
  requestStop: async () => undefined,
} as never;

test(
  "through the service: Turn on, restart, and the address comes back with the page reading Turning on again, then On",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const first = await serviceBoot(t, dirs, target);
    const { route, intent } = await ownerTurnsOn(first.service);
    assert.equal(intent.manager, "forward", "the journal marks the route as the managed run's");
    assert.deepEqual(
      restartCandidates([
        {
          kind: "start",
          stage: "settled",
          handle: route.handle,
          intent,
          operationId: "operation-1",
          stopTombstone: false,
          failureCode: null,
          route: null,
          recovery: null,
        },
      ]),
      [],
      "the restart pass never closes it"
    );
    const state = first.service.state();
    assert.equal(state.stayOn?.state, "on");
    assert.ok(
      state.routes.some((item) => item.handle.id === route.handle.id),
      "the page lists the route"
    );
    assert.deepEqual(first.service.publishedOrigins(), [URL.parse(route.published!)?.origin]);
    await first.service.shutdown(3000, noJournal);

    const second = await serviceBoot(t, dirs, target);
    // Locality, fail-closed: before the address is back, it may still answer (a crash leaves it up),
    // so nothing counts as this computer alone.
    assert.equal(second.service.state().stayOn?.exposure, "unknown");
    const seen: (string | undefined)[] = [];
    const resumed = second.service.resumeStayingOn();
    seen.push(second.service.state().stayOn?.state);
    await resumed;
    seen.push(second.service.state().stayOn?.state);
    assert.deepEqual(seen, ["returning", "on"]);
    assert.equal(second.service.state().stayOn?.exposure, "published");
    assert.equal(second.service.publishedOrigins().length, 1);
  }
);

test(
  "through the service: the owner's Turn off forgets the choice and the next boot stays off",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const first = await serviceBoot(t, dirs, target);
    const { route } = await ownerTurnsOn(first.service);
    const closed = await first.service.stop(route.handle.id, route.handle.generation, true);
    assert.equal(closed.cleanup.state, "confirmed");
    assert.equal(first.service.state().stayOn?.state, "off");
    assert.equal(first.service.state().stayOn?.exposure, "none", "only a confirmed close is none");
    assert.deepEqual(first.service.publishedOrigins(), []);
    await first.service.shutdown(3000, noJournal);
    const second = await serviceBoot(t, dirs, target);
    await second.service.resumeStayingOn();
    assert.equal(second.service.state().stayOn?.state, "off");
  }
);

test(
  "through the service: another owner's acknowledgment goes to the host's own rule, never to the exception",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const world = await serviceBoot(t, dirs, target);
    await ownerTurnsOn(world.service);
    const request = {
      home: dirs.home,
      owner: "fixture-owner",
      providerId: "x",
      handle: { kind: "session" as const, id: "h", generation: 1 },
      operationId: "not-applying",
      target,
      origin: "https://other.invalid",
      attemptId: "a",
    };
    await assert.rejects(world.service.acknowledgeOrigin(request), /origin_acknowledgment_scope_mismatch/u);
    assert.equal(world.service.approvesChallengeAuthority("other.invalid"), false);
  }
);

test(
  "through the page's /state: a failing check reads Off since at once, and a passing one reads On again",
  realLibrary,
  async (t) => {
    // Home, Settings and Connect all read this one answer (apps/console stay-on-status.ts turns it
    // into words; its tests start from this exact shape).
    const { mountOwnerReachability } = await import("../server/routes/owner-reachability.ts");
    type Context = Parameters<typeof mountOwnerReachability>[1];
    const dirs = await scratch(t);
    const target = await listener(t);
    const world = await serviceBoot(t, dirs, target);
    const { route } = await ownerTurnsOn(world.service);
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const app = { get: (path: string, ...args: unknown[]) => handlers.set(path, args.at(-1) as never), post() {} };
    const allow = () => undefined;
    mountOwnerReachability(app as never, {
      operations: { scan: async () => ({ records: [], unreadable: 0 }), read: async () => null } as unknown as Context["operations"],
      service: world.service,
      setups: { list: async () => [] } as unknown as Context["setups"],
      requireToken: allow,
      requireOwner: allow,
      requireAdmin: allow,
      requireAdminBearer: allow,
      usage: () => ({ kind: "session", lifetimeMs: 3_600_000 }),
    });
    const read = async () => {
      let body: { data: { stayOn: StayOnStatus & { routeId: string | null; exposure: string } } } | undefined;
      const res = { setHeader() {}, status: () => res, json: (value: never) => void (body = value) };
      await handlers.get("/v1/owner/reachability/state")!({ params: {}, query: {} }, res);
      return body!.data.stayOn;
    };
    assert.deepEqual(await read(), {
      state: "on",
      address: route.published,
      changedFrom: null,
      routeId: route.handle.id,
      exposure: "published",
    });
    // A check that fails through the library (the same path as a 502; see the test above for the
    // 502 itself), then passes again.
    const realStatus = world.world.api.routeStatus;
    world.world.api.routeStatus = async () => {
      throw Object.assign(new Error("gone"), { code: "provider_unavailable" });
    };
    const failedAt = Date.now();
    await world.ticks.tick();
    const off = await read();
    assert.equal(off.state, "off-since");
    assert.equal((off as { cause: string }).cause, "address_stopped");
    assert.ok(Date.parse((off as { since: string }).since) >= failedAt);
    assert.equal(off.routeId, route.handle.id);
    assert.notEqual((off as { exposure?: string }).exposure, "none", "a failed check is not proof that nothing answers");
    assert.equal((off as { oldAddress: string | null }).oldAddress, URL.parse(route.published!)?.origin, "the page names the address that stopped");
    world.world.api.routeStatus = realStatus;
    await world.ticks.tick();
    assert.equal((await read()).state, "on");
  }
);
