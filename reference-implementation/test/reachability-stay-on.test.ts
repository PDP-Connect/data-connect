// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Staying on, against the real relay library: its catalog, consent, managed route and a real detached
// session controller, with a synthetic provider whose effects run in this process. A restart is a
// release of one route and a boot of a fresh one on the same folders.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import type { Fact, OriginAcknowledgmentRequest, RouteSnapshot } from "@tnunamak/gozar";
import { RemoteAccessRoute } from "../server/reachability/remote-access-route.ts";
import type { StayOnStatus } from "../server/reachability/stay-on.ts";
import { waitForFixtureSnapshot } from "./helpers/wait-for-fixture-snapshot.ts";
import { FIXTURE_WAY, stayOnWorld } from "./fixtures/stay-on-world.ts";
import { closeHttpServer } from "./helpers/close-test-server.ts";
import { folderInUse } from "./helpers/folder-in-use.ts";
import { killChildAt } from "./helpers/crash-harness.ts";
import { untrustedStatePathReason } from "./helpers/trusted-state-path.ts";

// The library refuses every state path inside the repo's test sandbox (see the helper); there these
// tests say why they cannot run. Run them directly: node --import tsx --test test/reachability-stay-on.test.ts
const untrusted = untrustedStatePathReason(tmpdir());
// An outer watchdog catches broken fixtures; assertions advance only on snapshots.
const realLibrary = { skip: untrusted ? `the library refuses every state path here: ${untrusted}` : false, timeout: 90_000 };

const OWNER = "dataconnect-owner";
const WAY = `${FIXTURE_WAY}:session`;

async function scratch(t: TestContext) {
  const { closeFirst, root } = folderInUse(t, "stay-on-");
  return { closeFirst, home: join(root, "home"), registryDir: join(root, "registry"), stateDir: join(root, "state") };
}

async function listener(dirs: Dirs, port = 0) {
  const server = http.createServer((_req, res) => res.end("app"));
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  dirs.closeFirst(() => closeHttpServer(server));
  return `127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
}

type Dirs = Awaited<ReturnType<typeof scratch>>;

/** One server process's worth of remote access, wired the way the hosts wire it. */
async function boot(
  t: TestContext,
  dirs: Dirs,
  target: string,
  options: { facts?: Fact[]; currentTarget?: () => Promise<string>; prepare?: () => Promise<void>; registryLineage?: { id: string; replaces: string[] }; refuseFirst?: boolean; transportIn?: "controller" } = {}
) {
  let route: RemoteAccessRoute | null = null;
  const acks: OriginAcknowledgmentRequest[] = [];
  const world = await stayOnWorld({
    home: dirs.home,
    registryDir: dirs.registryDir,
    ...(options.facts ? { facts: options.facts } : {}),
    ...(options.registryLineage ? { registryLineage: options.registryLineage } : {}),
    ...(options.transportIn ? { transportIn: options.transportIn } : {}),
    acknowledge: async (request) => {
      acks.push(request);
      if (options.refuseFirst && acks.length === 1) throw new Error("the first check after the restart fails");
      if (!route) throw new Error("not up yet");
      return route.acknowledgeOrigin(request);
    },
  });
  const port = Number(target.split(":")[1]);
  const listeners = new Set<() => void>();
  let unsubscribe: (() => void) | undefined;
  const library = {
    ...world.library,
    // `forward` is callable and carries `start`/`plan`/`settle`; keep it callable while wrapping `start`.
    forward: Object.assign(
      (request: Parameters<typeof world.library.forward>[0]) => world.library.forward(request),
      world.library.forward,
      {
        start: (input: Parameters<typeof world.library.forward.start>[0]) => {
          const managed = world.library.forward.start(input);
          unsubscribe?.();
          unsubscribe = managed.on("snapshot", () => {
            for (const notify of listeners) notify();
          });
          return managed;
        },
      }
    ),
  };
  route = new RemoteAccessRoute(library, {
    gate: { currentTarget: options.currentTarget ?? (async () => target), prepare: options.prepare ?? (async () => undefined) },
    owner: OWNER,
    returnPause: { firstMs: 5, mostMs: 20 },
    wayFile: join(dirs.stateDir, "remote-access-way.json"),
  });
  const service = route;
  snapshotWaits.set(service, {
    signal: t.signal,
    subscribe: (notify) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
  });
  // The route and its library write in these folders until they are released and disposed.
  dirs.closeFirst(async () => {
    try {
      await service.release(3000).catch(() => undefined);
      await world.dispose(port);
    } finally {
      unsubscribe?.();
    }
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
  dirs.closeFirst(async () => clearInterval(watch));
  return { service, world, acks, seen, given };
}

const snapshotWaits = new WeakMap<RemoteAccessRoute, { signal: AbortSignal; subscribe: (notify: () => void) => () => void }>();

/** Wait for the managed route to emit a matching status, or for the test to be cancelled. */
function until(service: RemoteAccessRoute, check: (snapshot: RouteSnapshot) => boolean) {
  const wait = snapshotWaits.get(service);
  assert.ok(wait, "the route fixture has no snapshot stream");
  return waitForFixtureSnapshot(() => service.snapshot(), wait.subscribe, check, wait.signal);
}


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
    const target = await listener(dirs);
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
    const status = second.service.stayOn();
    assert.equal(status.state, "on");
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
    const target = await listener(dirs);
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
    // The library looks again for a while and keeps the older check's result; after that the address is down.
    await until(second.service, (snapshot) => snapshot.status === "down");
    assert.equal(second.given.length, 0, "no app is given the carried address before it passes a check");
    assert.ok(!second.seen.includes("on"), "the owner never reads On for it");
    assert.equal(second.service.stayOn().state, "returning", "the owner reads Turning on again");
    // The address answers again: it comes back by itself, with the approval it had and a new proof.
    first.world.relay.status = null;
    second.world.relay.status = null;
    const on = await until(second.service, (snapshot) => snapshot.status === "on");
    assert.ok(Date.parse(on.address?.verifiedAt ?? "") >= restartedAt, "the proof behind On was made after the restart");
    assert.deepEqual(second.service.publishedOrigins(), [new URL(on.address!.url).origin]);
    assert.ok(
      second.given.every((item) => item.verifiedAt !== null && Date.parse(item.verifiedAt) >= restartedAt),
      "every address given out after the restart rests on a proof made after it"
    );
  }
);

/** The tunnel processes running for this install: the library starts one detached controller per open route. */
async function tunnelProcesses(home: string): Promise<number[]> {
  const running: number[] = [];
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/u.test(pid)) continue;
    const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (command.includes("--controller\0") && command.includes(`\0${home}/`)) running.push(Number(pid));
  }
  return running;
}

const processExit = async (pid: number, signal: AbortSignal) => {
  while (await readFile(`/proc/${pid}/cmdline`, "utf8").then((text) => text !== "", () => false)) {
    signal.throwIfAborted();
    // Exception: the process is not this test's child, so its exit can only be polled.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// Every other restart here releases the route first. A crash or a force quit does not: the tunnel process is
// detached and can outlive the app, or die with it, and nothing was saved on the way out.
for (const { at, name, refuseFirst, tunnel } of [
  { at: "on", name: "its tunnel still running", tunnel: "survives" },
  { at: "on", name: "its tunnel killed too", tunnel: "dies" },
  { at: "opening", name: "its tunnel still opening", tunnel: "survives" },
  { at: "opening", name: "its tunnel still opening and the first check after it failing", refuseFirst: true, tunnel: "survives" },
] as { at: "on" | "opening"; name: string; refuseFirst?: boolean; tunnel: "survives" | "dies" }[]) {
  test(
    `killed with remote access on, ${name}: the next start brings it back with one tunnel`,
    { ...realLibrary, skip: realLibrary.skip || (process.platform === "linux" ? false : "finds the tunnel processes through /proc") },
    async (t) => {
      const dirs = await scratch(t);
      const portFile = join(dirs.stateDir, "..", "port");
      await killChildAt(join(import.meta.dirname, "fixtures/stay-on-killed-child.ts"), at, {
        args: [dirs.home, dirs.registryDir, join(dirs.stateDir, "remote-access-way.json"), OWNER, portFile],
      });
      const [left, ...others] = await tunnelProcesses(dirs.home);
      assert.ok(left !== undefined && others.length === 0, "the killed app left its one tunnel process behind");
      if (tunnel === "dies") {
        process.kill(left, "SIGKILL");
        await processExit(left, t.signal);
      }

      // The app's window comes back on the port it had: the desktop keeps that port on disk.
      const target = await listener(dirs, Number(await readFile(portFile, "utf8")));
      const next = await boot(t, dirs, target, { refuseFirst: refuseFirst === true, transportIn: "controller" });
      await next.service.boot();
      await until(next.service, (snapshot) => snapshot.status === "on");
      assert.equal(next.service.stayOn().state, "on");
      assert.ok(!next.seen.includes("needs-you"), "the owner is asked nothing");
      assert.ok(!next.seen.includes("off-since"), "one failed check is not the end: nobody has to press Turn on again");
      assert.equal((await tunnelProcesses(dirs.home)).length, 1, "one tunnel, not the old one beside a new one");

      // The stuck state could not be turned off either.
      assert.equal((await next.service.stop()).exposure, "none");
      // The library answers first and ends its process just after, so the exit is waited for, not read at once.
      for (const pid of await tunnelProcesses(dirs.home)) await processExit(pid, t.signal);
    }
  );
}

test("Turn off on an address carried across a restart removes it, and the next start stays off", realLibrary, async (t) => {
  const dirs = await scratch(t);
  const target = await listener(dirs);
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
  const target = await listener(dirs);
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
  const target = await listener(dirs);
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
  const target = await listener(dirs);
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
  const target = await listener(dirs);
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
    const target = await listener(dirs);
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
    const target = await listener(dirs);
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
    const target = await listener(dirs);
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
