// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Staying on, against the real relay library: its catalog, consent, managed route and a real detached
// session controller, with a synthetic provider whose effects run in this process. A restart is a
// release of one route and a boot of a fresh one on the same folders.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import type { Fact, OriginAcknowledgmentRequest, RouteSnapshot } from "@tnunamak/gozar";
import { RemoteAccessRoute } from "../server/reachability/remote-access-route.ts";
import type { StayOnStatus } from "../server/reachability/stay-on.ts";
import { FIXTURE_WAY, stayOnWorld } from "./fixtures/stay-on-world.ts";
import { closeHttpServer } from "./helpers/close-test-server.ts";
import { untrustedStatePathReason } from "./helpers/trusted-state-path.ts";

// The library refuses every state path inside the repo's test sandbox (see the helper); there these
// tests say why they cannot run. Run them directly: node --import tsx --test test/reachability-stay-on.test.ts
const untrusted = untrustedStatePathReason(tmpdir());
const realLibrary = { skip: untrusted ? `the library refuses every state path here: ${untrusted}` : false };

const OWNER = "dataconnect-owner";
const WAY = `${FIXTURE_WAY}:session`;

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "stay-on-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { home: join(root, "home"), registryDir: join(root, "registry"), stateDir: join(root, "state") };
}

async function listener(t: TestContext) {
  const server = http.createServer((_req, res) => res.end("app"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => closeHttpServer(server));
  return `127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
}

type Dirs = Awaited<ReturnType<typeof scratch>>;

/** One server process's worth of remote access, wired the way the hosts wire it. */
async function boot(
  t: TestContext,
  dirs: Dirs,
  target: string,
  options: { facts?: Fact[]; currentTarget?: () => Promise<string>; prepare?: () => Promise<void>; registryLineage?: { id: string; replaces: string[] } } = {}
) {
  let route: RemoteAccessRoute | null = null;
  const acks: OriginAcknowledgmentRequest[] = [];
  const world = await stayOnWorld({
    home: dirs.home,
    registryDir: dirs.registryDir,
    ...(options.facts ? { facts: options.facts } : {}),
    ...(options.registryLineage ? { registryLineage: options.registryLineage } : {}),
    acknowledge: async (request) => {
      acks.push(request);
      if (!route) throw new Error("not up yet");
      return route.acknowledgeOrigin(request);
    },
  });
  const port = Number(target.split(":")[1]);
  route = new RemoteAccessRoute(world.library, {
    gate: { currentTarget: options.currentTarget ?? (async () => target), prepare: options.prepare ?? (async () => undefined) },
    owner: OWNER,
    wayFile: join(dirs.stateDir, "remote-access-way.json"),
  });
  const service = route;
  t.after(async () => {
    await service.release(3000).catch(() => undefined);
    await world.dispose(port);
  });
  /** Every status the owner could have read, in order, without repeats. */
  const seen: StayOnStatus["state"][] = [];
  /** Every address other programs were given, with the time of the proof behind it. */
  const given: { origin: string; verifiedAt: string | null }[] = [];
  const watch = setInterval(() => {
    const state = service.stayOn().state;
    if (seen.at(-1) !== state) seen.push(state);
    for (const origin of service.publishedOrigins()) given.push({ origin, verifiedAt: service.snapshot()?.address?.verifiedAt ?? null });
  }, 5);
  t.after(() => clearInterval(watch));
  return { service, world, acks, seen, given };
}

/** Wait until the route's status object passes `check`. */
async function until(service: RemoteAccessRoute, check: (snapshot: RouteSnapshot) => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const snapshot = service.snapshot();
    if (snapshot && check(snapshot)) return snapshot;
    if (Date.now() > end) throw new Error(`timed out at ${JSON.stringify(snapshot)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Wait until the owner-facing status reaches `state`, instead of sampling it once. */
async function untilState(
  service: Pick<RemoteAccessRoute, "stayOn">,
  state: StayOnStatus["state"],
  ms = 20_000
): Promise<StayOnStatus> {
  const end = Date.now() + ms;
  for (;;) {
    const status = service.stayOn();
    if (status.state === state) return status;
    if (Date.now() > end) throw new Error(`timed out waiting for ${state} at ${JSON.stringify(status)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Wait until the interval sampler has itself observed `state`, so a check of
 * what it saw cannot run before its final sample. */
async function untilSeen(seen: StayOnStatus["state"][], state: StayOnStatus["state"], ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!seen.includes(state)) {
    if (Date.now() > end) throw new Error(`sampler never saw ${state}; saw ${JSON.stringify(seen)}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("waiting for a status follows the transition instead of a single sample", async () => {
  const states: StayOnStatus[] = [
    { routeId: null, state: "checking" },
    { routeId: null, state: "checking" },
    { address: "https://example.invalid", changedFrom: null, routeId: null, state: "on" },
  ];
  let reads = 0;
  const service = { stayOn: () => states[Math.min(reads++, states.length - 1)]! };
  assert.equal((await untilState(service, "on")).state, "on");
  assert.ok(reads > 1, "the wait re-read the status until it changed");

  const seen: StayOnStatus["state"][] = ["checking"];
  setTimeout(() => seen.push("on"), 20);
  await untilSeen(seen, "on");
  assert.deepEqual(seen, ["checking", "on"]);
});

/** The owner approves the step shown now. */
async function approve(service: RemoteAccessRoute) {
  const { step } = await until(service, (snapshot) => snapshot.status === "needs-you" && snapshot.step?.kind === "approve");
  return service.answer({ approve: true, generation: step!.generation, stepId: step!.id, stepRevision: step!.revision });
}

/** The owner's Turn on: choose the way, approve it, wait until the address is proven. */
async function turnOn(service: RemoteAccessRoute) {
  await service.start({ need: "internet", way: WAY });
  await approve(service);
  return until(service, (snapshot) => snapshot.status === "on");
}

test(
  "an address left on comes back after a restart, through Turning on again, with no approval asked",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const first = await boot(t, dirs, target);
    await first.service.boot();
    const on = await turnOn(first.service);
    assert.equal(first.service.stayOn().state, "on");
    await first.service.release(3000);

    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });
    let markCheckStarted!: () => void;
    const checkStarted = new Promise<void>((resolve) => {
      markCheckStarted = resolve;
    });
    const second = await boot(t, dirs, target, {
      prepare: () => {
        markCheckStarted();
        return checkGate;
      },
    });
    const booting = second.service.boot();
    try {
      assert.equal(second.service.stayOn().state, "checking", "the first read shows the address is being checked");
      await Promise.race([checkStarted, booting.then(() => assert.fail("boot finished without checking the route"))]);
      assert.equal(second.service.stayOn().state, "checking", "the owner sees that what was left on is being checked");
    } finally {
      releaseCheck();
      await booting;
    }
    await until(second.service, (snapshot) => snapshot.status === "on");
    // The library snapshot can reach "on" before the owner-facing status (and
    // the sampler recording it) catches up; wait for both transitions rather
    // than sampling either once.
    const status = await untilState(second.service, "on");
    await untilSeen(second.seen, "on");
    assert.ok(!second.seen.includes("needs-you"), "the unchanged approval is reused");
    if (status.state === "on" && status.address !== new URL(on.address!.url).origin) {
      assert.equal(status.changedFrom, new URL(on.address!.url).origin, "a changed address is never silent");
    }
    assert.ok(second.acks.every((ack) => ack.owner === OWNER && ack.target === target));
  }
);

test(
  "an address carried across a restart is proven again before any app is given it",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const first = await boot(t, dirs, target);
    await first.service.boot();
    await turnOn(first.service);
    await first.service.release(3000);

    // While the app was down the address stopped answering: the carried route must not count as on.
    const second = await boot(t, dirs, target);
    // The session's process keeps the effects of the world that started it: the relay answers 502 in both.
    first.world.relay.status = 502;
    second.world.relay.status = 502;
    const restartedAt = Date.now();
    await second.service.boot();
    const failed = await until(second.service, (snapshot) => snapshot.status === "off");
    assert.equal(second.given.length, 0, "no app is given the carried address before it passes a check");
    assert.equal(second.service.stayOn().state, "off-since", `the owner reads Off since and why: ${JSON.stringify(failed.error)}`);
    // The address answers again and the owner turns it on: the approval is reused and the proof is new.
    first.world.relay.status = null;
    second.world.relay.status = null;
    await second.service.start({ need: "internet", way: WAY });
    const on = await until(second.service, (snapshot) => snapshot.status === "on");
    assert.ok(Date.parse(on.address?.verifiedAt ?? "") >= restartedAt, "the proof behind On was made after the restart");
    assert.deepEqual(second.service.publishedOrigins(), [new URL(on.address!.url).origin]);
    assert.ok(
      second.given.every((item) => item.verifiedAt !== null && Date.parse(item.verifiedAt) >= restartedAt),
      "every address given out after the restart rests on a proof made after it"
    );
  }
);

test("Turn off on an address carried across a restart removes it, and the next start stays off", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  const first = await boot(t, dirs, target);
  await first.service.boot();
  await turnOn(first.service);
  await first.service.release(3000);

  const second = await boot(t, dirs, target);
  await second.service.boot();
  await until(second.service, (snapshot) => snapshot.status === "on");
  const off = await second.service.stop();
  assert.equal(off.intent, "off");
  assert.equal(off.exposure, "none", "the carried route is removed, not only forgotten");
  assert.equal(off.cleanup.state, "confirmed");
  assert.equal(second.service.stayOn().state, "off");
  assert.deepEqual(second.service.publishedOrigins(), []);
  await second.service.release(3000);

  const third = await boot(t, dirs, target);
  await third.service.boot();
  assert.equal(third.service.stayOn().state, "off");
  assert.equal(third.service.snapshot()?.intent, "off");
  assert.equal(third.service.mayCarryOutsideRequests(), false);
});

test("left on, but the owner's password is gone after a restart: it is removed without being started again", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  const first = await boot(t, dirs, target);
  await first.service.boot();
  await turnOn(first.service);
  await first.service.release(3000);

  const refused = async () => {
    throw Object.assign(new Error("no password"), { code: "owner_password_required" });
  };
  const second = await boot(t, dirs, target, { prepare: refused });
  await second.service.boot();
  const off = second.service.snapshot()!;
  assert.equal(off.intent, "off");
  assert.equal(off.exposure, "none", "the route left on is removed");
  assert.equal(off.cleanup.state, "confirmed");
  assert.ok(!second.seen.includes("on"), "it never came back on, not even for a moment");
  assert.deepEqual(second.given, [], "no app was given it");
  assert.equal(second.service.stayOn().state, "off");
});

test("an address the owner turned off stays off after a restart", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  const first = await boot(t, dirs, target);
  await first.service.boot();
  await turnOn(first.service);
  await first.service.stop();
  await first.service.release(3000);

  const second = await boot(t, dirs, target);
  await second.service.boot();
  assert.equal(second.service.stayOn().state, "off");
  assert.deepEqual(second.service.publishedOrigins(), []);
  assert.equal(second.service.mayCarryOutsideRequests(), false, "a confirmed stop leaves nothing that answers");
});

test("when the library cannot bring it back, the status says Off since and why", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  const first = await boot(t, dirs, target);
  await first.service.boot();
  await turnOn(first.service);
  await first.service.release(3000);

  // The app's own listener moved to a port where nothing listens: the library refuses to publish.
  const second = await boot(t, dirs, target, { currentTarget: async () => "127.0.0.1:1" });
  await second.service.boot();
  const snapshot = await until(second.service, (current) => current.status === "off" || current.status === "needs-you");
  const status = second.service.stayOn();
  assert.equal(status.state, "off-since", JSON.stringify(snapshot));
  if (status.state === "off-since") assert.equal(status.cause, "invalid_input");
  assert.deepEqual(second.service.publishedOrigins(), []);
});

test("a changed approval is asked once after a restart, and the status says why", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(t);
  // Two releases of DataConnect keep the same registry lineage, so the later one may remove what the earlier left.
  const lineage = { id: "stay-on-fixture-lineage", replaces: [] };
  const first = await boot(t, dirs, target, { registryLineage: lineage });
  await first.service.boot();
  await turnOn(first.service);
  await first.service.release(3000);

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
  // DataConnect is updated and restarts on the same computer boot, and the update changed what the way states.
  // The update ships other provider files (a new registry folder) under the same lineage.
  const second = await boot(t, { ...dirs, registryDir: `${dirs.registryDir}-changed` }, target, { facts: changed, registryLineage: lineage });
  await second.service.boot();
  await until(second.service, (snapshot) => snapshot.status === "needs-you");
  assert.deepEqual(second.service.stayOn(), { reason: "approval-changed", routeId: null, state: "needs-you" });
  assert.deepEqual(second.service.publishedOrigins(), []);
  // The owner looks at the new review and approves it: the same route continues.
  await approve(second.service);
  await until(second.service, (snapshot) => snapshot.status === "on");
  assert.equal(second.service.stayOn().state, "on");
});

test(
  "an address whose transport is up but answers 502 is not on: the check goes through the address",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const world = await boot(t, dirs, target);
    await world.service.boot();
    const on = await turnOn(world.service);
    const origin = new URL(on.address!.url).origin;
    world.world.relay.status = 502;
    await until(world.service, (snapshot) => snapshot.status !== "on");
    assert.ok(world.world.transportUp(origin), "the provider's connection is still up");
    assert.notEqual(world.service.stayOn().state, "on");
    assert.deepEqual(world.service.publishedOrigins(), [], "an address that fails its check is given to no app");
    assert.equal(world.service.mayCarryOutsideRequests(), true, "a failed check is not proof that nothing answers");
    world.world.relay.status = null;
    await until(world.service, (snapshot) => snapshot.status === "on");
    assert.equal(world.service.stayOn().state, "on");
  }
);

test(
  "the acknowledgment admits only this install's own route, only while it is turned on",
  realLibrary,
  async (t) => {
    const dirs = await scratch(t);
    const target = await listener(t);
    const world = await boot(t, dirs, target);
    await world.service.boot();
    await turnOn(world.service);
    const ack = world.acks.at(-1)!;
    assert.ok(ack, "the managed route asked for an acknowledgment");
    assert.equal((await world.service.acknowledgeOrigin(ack)).acknowledged, true);
    assert.equal(world.service.approvesChallengeAuthority(new URL(ack.origin).host), true);
    await assert.rejects(world.service.acknowledgeOrigin({ ...ack, owner: "someone-else" }), /origin_acknowledgment_scope_mismatch/u);
    await assert.rejects(world.service.acknowledgeOrigin({ ...ack, operationId: "another-run" }), /origin_acknowledgment_scope_mismatch/u);
    assert.equal(world.service.approvesChallengeAuthority("other.invalid"), false);
    await world.service.stop();
    await assert.rejects(world.service.acknowledgeOrigin(ack), /origin_acknowledgment_scope_mismatch/u, "turned off: refused");
    assert.equal(world.service.approvesChallengeAuthority(new URL(ack.origin).host), false);
  }
);

test(
  "through the page's /state: the status object and the one stay-on status Home, Settings and Connect read",
  realLibrary,
  async (t) => {
    const { mountOwnerReachability } = await import("../server/routes/owner-reachability.ts");
    const dirs = await scratch(t);
    const target = await listener(t);
    const world = await boot(t, dirs, target);
    await world.service.boot();
    const on = await turnOn(world.service);
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const app = { get: (path: string, ...args: unknown[]) => handlers.set(path, args.at(-1) as never), post() {} };
    const allow = () => undefined;
    mountOwnerReachability(app as never, {
      service: world.service,
      requireToken: allow,
      requireOwner: allow,
      requireAdmin: allow,
      requireAdminBearer: allow,
    });
    const read = async () => {
      let body: { data: { route: RouteSnapshot; stayOn: StayOnStatus } } | undefined;
      const res = { setHeader() {}, status: () => res, json: (value: never) => void (body = value) };
      await handlers.get("/v1/owner/reachability/state")!({ params: {}, query: {} }, res);
      return body!.data;
    };
    const page = await read();
    assert.equal(page.route.status, "on");
    assert.deepEqual(page.stayOn, { address: new URL(on.address!.url).origin, changedFrom: null, routeId: null, state: "on" });
    await world.service.stop();
    const off = await read();
    assert.equal(off.route.intent, "off");
    assert.equal(off.route.exposure, "none");
    assert.deepEqual(off.stayOn, { routeId: null, state: "off" });
  }
);
