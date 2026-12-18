// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The one remote access route of an install, over a stand-in for the relay library whose status each test
// sets: the gates in front of it, what a restart brings back, which addresses other programs are given, and
// the one stay-on status every page reads.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import type { RouteSnapshot } from "@tnunamak/gozar";
import { ReachabilityError } from "../server/reachability/approvals.ts";
import type { HostSettings } from "../server/reachability/host-settings.ts";
import { RemoteAccessRoute, type RouteGate } from "../server/reachability/remote-access-route.ts";
import { stayOnStatus } from "../server/reachability/stay-on.ts";
import { mountOwnerReachability } from "../server/routes/owner-reachability.ts";
import { onAt, scriptedRouteLibrary, snapshotOf, wayOf } from "./helpers/scripted-route-library.ts";

const WAY = "fixture-way:session";

function wayFile(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "remote-access-route-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return join(root, "reachability", "remote-access-way.json");
}

function routeOver(t: TestContext, script: Parameters<typeof scriptedRouteLibrary>[0] = {}, gate: Partial<RouteGate> = {}) {
  const scripted = scriptedRouteLibrary(script);
  const file = wayFile(t);
  const options = {
    gate: { currentTarget: async () => "127.0.0.1:8765", prepare: async () => undefined, ...gate },
    owner: "fixture-owner",
    wayFile: file,
  };
  return { ...scripted, file, options, route: new RemoteAccessRoute(scripted.library, options) };
}

const refused = () => {
  throw new ReachabilityError("owner_password_required");
};

test("a gate that refuses starts nothing, and an answer passes the gates again", async (t) => {
  const world = routeOver(t, {}, { prepare: async () => refused() });
  await world.route.boot();
  await assert.rejects(world.route.start({ need: "internet", way: WAY }), { code: "owner_password_required" });
  assert.equal(world.calls.filter(([name]) => name === "start").length, 0);
  assert.equal(existsSync(world.file), false, "a refused start saves no choice");

  let open = true;
  const gated = routeOver(t, {}, { prepare: async () => (open ? undefined : refused()) });
  await gated.route.boot();
  await gated.route.start({ need: "internet", way: WAY });
  open = false;
  await assert.rejects(gated.route.answer({ approve: true, generation: 1, stepId: "s", stepRevision: "r" }), { code: "owner_password_required" });
  assert.deepEqual(gated.last()!.answers, []);
});

test("Turn on asks the library for the chosen way, with sign-in required, on the listener's port", async (t) => {
  const world = routeOver(t);
  await world.route.boot();
  await assert.rejects(world.route.start({ need: "the-moon", way: WAY }), { code: "invalid_input" });
  await assert.rejects(world.route.start({ need: "internet", way: "" }), { code: "invalid_input" });
  await world.route.start({ need: "internet", way: WAY });
  assert.deepEqual(world.last()!.request, {
    app: "dataconnect",
    appName: "DataConnect",
    needs: { reach: "internet" },
    owner: "fixture-owner",
    port: 8765,
    protection: "sign-in-required",
    way: WAY,
  });
  // The same way again is the same route; another way turns the first off before it starts.
  await world.route.start({ need: "internet", way: WAY });
  assert.equal(world.routes.length, 1);
  await world.route.start({ need: "lan", way: "other:session" });
  assert.equal(world.routes.length, 2);
  assert.equal(world.routes[0]!.stopped, true);
});

test("same-way start retries a halted route after the provider recovers", async (t) => {
  const url = "https://same-way.example.test";
  let providerStatus = 200;
  const world = routeOver(t, { started: () => providerStatus === 200 ? onAt(url) : snapshotOf({
    down: { cause: "provider", retrying: false, since: null, words: "The provider returned 502." },
    exposure: "unknown", intent: "on", status: "down",
  }) });
  const choice = { way: WAY, need: "internet" };
  await world.route.boot();
  const running = await world.route.start(choice);
  assert.equal(running.address?.url, url);
  assert.deepEqual(await world.route.start(choice), running, "already on stays idempotent");
  providerStatus = 502;
  world.last()!.set({ address: null, down: { cause: "provider", retrying: true, since: null, words: "Trying again." }, status: "down" });
  assert.equal((await world.route.start(choice)).down?.retrying, true);
  assert.equal(world.routes.length, 1, "automatic retries are not interrupted");
  world.last()!.set({ down: { cause: "provider", retrying: false, since: null, words: "The provider returned 502." } });
  assert.equal(world.route.snapshot()?.down?.retrying, false);
  providerStatus = 200;
  assert.equal((await world.route.start(choice)).address?.url, url, "same-way start recovers without a separate off request");
  assert.equal(world.routes.length, 2);
  assert.equal(world.last()?.request.way, WAY);
  assert.equal(world.last()?.request.needs?.reach, "internet");
});

test("a restart brings back only what the owner left on, through the way they chose", async (t) => {
  const off = routeOver(t);
  assert.equal(off.route.stayOn().state, "off");
  await off.route.boot();
  assert.equal(off.calls.filter(([name]) => name === "start").length, 0, "nothing left on: nothing starts");

  const leftOn = routeOver(t, { settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }) });
  await leftOn.route.boot();
  await leftOn.route.start({ need: "internet", way: WAY });
  leftOn.last()!.set(onAt("https://first.example"));
  await leftOn.route.release(3000);
  const again = new RemoteAccessRoute(leftOn.library, leftOn.options);
  assert.equal(again.stayOn().state, "checking", "before the library answers, the owner reads that what was left on is being checked");
  await again.boot();
  assert.equal(leftOn.last()!.request.way, WAY);
  assert.deepEqual(leftOn.last()!.request.needs, { reach: "internet" });
  assert.equal(again.stayOn().state, "returning");
  leftOn.last()!.set(onAt("https://second.example"));
  assert.deepEqual(again.stayOn(), {
    address: "https://second.example",
    changedFrom: "https://first.example",
    routeId: null,
    state: "on",
  }, "a new address is never silent: the one apps had is named beside it");
});

// Deterministic waits only: a macrotask turn drains microtask chains to their next wait, and
// the route's save chain is the event that a saved-file write has landed. Counting turns or
// spins races file-system timing on a loaded CI shard.
const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));
async function savesSettled(route: RemoteAccessRoute): Promise<void> {
  let tail: Promise<void>;
  do {
    tail = route.whenSavesSettled();
    await tail;
  } while (tail !== route.whenSavesSettled());
}
async function settle(route: RemoteAccessRoute): Promise<void> {
  await turn();
  await savesSettled(route);
  await turn();
}

// The retry releases/replaces handles on a promise chain. Let that chain reach its next wait
// (and any save it queued land) before advancing the next backoff.
async function advanceRetry(t: TestContext, milliseconds: number, route?: RemoteAccessRoute): Promise<void> {
  t.mock.timers.tick(milliseconds);
  if (route) await settle(route);
  else await turn();
}

test("a restart that finds the earlier session still letting go tries again instead of staying off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let starts = 0;
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: () =>
      ++starts === 1
        ? {
            error: { code: "route_conflict", message: "A retained session already owns this directory" } as RouteSnapshot["error"],
            intent: "on" as const,
            status: "off" as const,
          }
        : { status: "needs-you" as const },
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    assert.equal(world.route.stayOn().state, "checking", "the owner can see the pending retry");
    await advanceRetry(t, 250, world.route);
    assert.equal(world.routes.length, 2, "the conflicted start is retried once the earlier session lets go");
    assert.equal(world.last()!.request.way, WAY);
    assert.equal(world.route.snapshot()?.status, "needs-you");
    assert.equal(world.route.snapshot()?.error, null);
  } finally {
    await world.route.release(100);
  }
});

const conflictSnapshot = (): Partial<RouteSnapshot> => ({
  error: { code: "route_conflict", message: "The earlier session is still settling" } as RouteSnapshot["error"],
  exposure: "unknown", intent: "on", status: "off",
});

test("a boot handle that recovers clears the pending automatic retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: conflictSnapshot,
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    const first = world.last();
    assert.ok(first);
    first.set({ status: "needs-you", error: null });
    assert.notEqual(world.route.stayOn().state, "checking");
    await advanceRetry(t, 350, world.route);
    assert.equal(world.routes.length, 1, "resolved work creates no replacement handle");
  } finally {
    await world.route.release(100);
  }
});

test("an already settled boot does not keep automatic retry armed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    replayOnSubscribe: false,
    started: () => ({ status: "needs-you" }),
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    const current = world.last();
    assert.ok(current);
    current.set(conflictSnapshot());
    await advanceRetry(t, 350, world.route);
    assert.equal(world.routes.length, 1);
  } finally {
    await world.route.release(100);
  }
});

test("a cancelled retry does not publish a new route or restore the owner’s saved way", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let hold = false;
  let reachedRetryGate = false;
  const gate = deferred();
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: conflictSnapshot,
  }, {
    currentTarget: async () => {
      if (hold) {
        reachedRetryGate = true;
        await gate.promise;
      }
      return "127.0.0.1:8765";
    },
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    hold = true;
    await advanceRetry(t, 250, world.route);
    assert.equal(reachedRetryGate, true, "the retry was in flight at cancellation");
    const stopped = world.route.stop();
    gate.resolve();
    await stopped;
    await advanceRetry(t, 100, world.route);
    assert.equal(world.routes.length, 1, "cancelled work never opens a new handle");
    assert.equal(existsSync(world.file), false, "Turn off owns the final saved state");
    assert.equal(world.route.snapshot()?.status, "off");
  } finally {
    gate.resolve();
    await world.route.release(100);
  }
});

test("a persistent boot conflict honours the bounded retry budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: conflictSnapshot,
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    for (const backoff of [250, 500, 1_000, 2_000, 2_000, 2_000]) {
      await advanceRetry(t, backoff, world.route);
    }
    // An extra backoff would open an eighth handle if the retry budget were ignored.
    await advanceRetry(t, 2_000, world.route);
    assert.equal(world.routes.length, 7, "one startup attempt plus six retries");
    assert.ok(world.routes.slice(0, -1).every(handle => handle.released), "each replaced handle is released");
    assert.equal(world.last()?.released, false, "the current handle stays available");
    assert.ok(existsSync(world.file), "release preserves the owner's saved way");
    assert.notEqual(world.route.stayOn().state, "checking");
    assert.equal(world.route.snapshot()?.error?.code, "route_conflict");
  } finally {
    await world.route.release(100);
  }
});


/** A boot conflict under mock timers: first handle conflicted, the retry's handle needs the owner. */
async function bootConflict(t: TestContext, gate: Partial<RouteGate> = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let starts = 0;
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: () => (++starts === 1 ? conflictSnapshot() : { status: "needs-you" as const }),
  }, gate);
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  await world.route.boot();
  assert.equal(world.routes.length, 1);
  return world;
}
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("a conflict retry never leaves two live handles: superseded disposal precedes start", async (t) => {
  const world = await bootConflict(t);
  let letGo!: () => void;
  world.routes[0]!.route.release = () => new Promise((resolve) => { letGo = () => resolve(world.routes[0]!.route.snapshot()); });
  try {
    t.mock.timers.tick(250);
    await flush();
    assert.equal(world.routes.length, 1, "no new handle starts while the superseded one is still letting go");
    letGo();
    await flush();
    assert.equal(world.routes.length, 2, "the retry starts once disposal confirms");
    assert.equal(world.route.snapshot()?.status, "needs-you");
  } finally {
    await world.route.release(100);
  }
});

test("Turn off queued behind a hanging superseded release still wins within the bound", async (t) => {
  const world = await bootConflict(t);
  world.routes[0]!.route.release = () => new Promise<never>(() => {});
  try {
    t.mock.timers.tick(250);
    await flush();
    const stopping = world.route.stop();
    await flush();
    assert.equal(world.routes.length, 1, "the retry published no second handle");
    t.mock.timers.tick(1000);
    await flush();
    const off = await stopping;
    assert.equal(off.status, "off");
    assert.equal(world.routes.length, 1);
    assert.equal(existsSync(world.file), false, "Turn off forgets the saved way");
    assert.equal(world.route.snapshot()?.status, "off");
  } finally {
    await world.route.release(100);
  }
});

test("a rejected superseded disposal starts no new handle and is retried on the next attempt", async (t) => {
  const world = await bootConflict(t);
  let releases = 0;
  world.routes[0]!.route.release = async () => {
    if (++releases === 1) throw Object.assign(new Error("still settling"), { code: "cleanup_debt" });
    return world.routes[0]!.route.snapshot();
  };
  try {
    t.mock.timers.tick(250);
    await flush();
    assert.equal(releases, 1);
    assert.equal(world.routes.length, 1, "a rejected disposal starts no second handle");
    t.mock.timers.tick(500);
    await flush();
    assert.equal(releases, 2, "the next attempt retries the retained disposal");
    assert.equal(world.routes.length, 2);
    assert.equal(world.route.snapshot()?.status, "needs-you");
  } finally {
    await world.route.release(100);
  }
});

test("a refused owner action does not disarm the boot conflict retry", async (t) => {
  let refuse = false;
  const world = await bootConflict(t, { prepare: async () => (refuse ? refused() : undefined) });
  try {
    refuse = true;
    await assert.rejects(world.route.start({ need: "internet", way: WAY }), { code: "owner_password_required" });
    refuse = false;
    t.mock.timers.tick(250);
    await flush();
    assert.equal(world.routes.length, 2, "boot recovery still retries after the refused action");
    assert.equal(world.route.snapshot()?.status, "needs-you");
  } finally {
    await world.route.release(100);
  }

  // The second world enables mock timers again, so restore the real ones first.
  t.mock.timers.reset();
  const accepted = await bootConflict(t);
  try {
    await accepted.route.start({ need: "internet", way: WAY });
    assert.equal(accepted.routes.length, 2, "the accepted action opens its own handle");
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(accepted.routes.length, 2, "an accepted owner action cancels the boot retry");
  } finally {
    await accepted.route.release(100);
  }
});

test("left on, but it cannot come back through the gates: it is taken down instead", async (t) => {
  for (const [label, setup] of [
    ["no saved way", () => undefined],
    ["a gate that now refuses", (file: string) => writeFileSync(file, JSON.stringify({ address: null, need: "internet", way: WAY }))],
  ] as const) {
    const world = routeOver(t, { settle: async () => snapshotOf({ exposure: "unknown", intent: "on" }) }, { prepare: async () => refused() });
    mkdirSync(join(world.file, ".."), { recursive: true });
    setup(world.file);
    await world.route.boot();
    assert.equal(world.routes.length, 0, `${label}: nothing is started to take it down`);
    assert.deepEqual(world.calls.at(-1), ["settle", { app: "dataconnect", intent: "off", owner: "fixture-owner" }], `${label}: the library turns it off`);
    assert.equal(world.route.stayOn().state, "off", label);
    assert.equal(existsSync(world.file), false, `${label}: the choice is forgotten`);
  }
  // The same refusal from the listener check, after the gates passed once, is the same answer.
  const denied = routeOver(t, { settle: async () => snapshotOf({ exposure: "unknown", intent: "on" }) }, {
    currentTarget: async () => {
      throw new ReachabilityError("host_policy_denied");
    },
  });
  mkdirSync(join(denied.file, ".."), { recursive: true });
  writeFileSync(denied.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  await denied.route.boot();
  assert.equal(existsSync(denied.file), false, "the remote access setting turned it off: the choice is forgotten");
  assert.equal(denied.route.stayOn().state, "off");
});

/** A route left on through WAY at https://first.example, whose window to share answers as `target` says. */
function leftOnWith(t: TestContext, target: () => Promise<string>, attempts = 5) {
  const world = routeOver(t, {
    // As the library does: once the route was turned off, a later settle finds it off.
    settle: async () => world.calls.some(([name, request]) => name === "settle" && (request as { intent?: string }).intent === "off")
      ? snapshotOf()
      : snapshotOf({ exposure: "unknown", intent: "on" }),
  }, { currentTarget: target });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: "https://first.example", need: "internet", way: WAY }));
  const options = { ...world.options, targetWait: { attempts, pauseMs: 2 } };
  return { ...world, options, route: new RemoteAccessRoute(world.library, options) };
}

const notYet = () => {
  throw new ReachabilityError("host_supervisor_unavailable");
};

test("a restart waits for this computer's window to answer, then brings the route back through the saved way", async (t) => {
  let tries = 0;
  const world = leftOnWith(t, async () => (++tries < 4 ? notYet() : "127.0.0.1:8765"));
  assert.equal(world.route.stayOn().state, "checking");
  await world.route.boot();
  assert.ok(tries >= 4, "the window was asked again until it answered");
  assert.equal(world.routes.length, 1, "the route comes back once the window answers");
  assert.equal(world.last()!.request.way, WAY);
  assert.equal(existsSync(world.file), true, "the owner's way is kept");
  assert.equal(world.route.stayOn().state, "returning");
});

test("a restart whose window never answers keeps the owner's way, says since when it is off, and tries again next start", async (t) => {
  let answers = false;
  const world = leftOnWith(t, async () => (answers ? "127.0.0.1:8765" : notYet()));
  await world.route.boot();
  assert.equal(world.calls.filter(([name]) => name === "start").length, 0, "nothing starts without the window");
  assert.equal(existsSync(world.file), true, "the owner's way is never erased by a window that did not answer");
  assert.deepEqual(world.calls.at(-1), ["settle", { app: "dataconnect", intent: "off", owner: "fixture-owner" }], "nothing an earlier run left stays reachable");
  assert.equal(world.route.mayCarryOutsideRequests(), false);
  const status = world.route.stayOn();
  assert.equal(status.state, "off-since");
  assert.deepEqual({ ...status, since: undefined }, {
    cause: "host_supervisor_unavailable",
    oldAddress: "https://first.example",
    routeId: null,
    since: undefined,
    state: "off-since",
  });
  assert.ok(Number.isFinite(Date.parse((status as { since: string }).since)));

  // The next start, with the window answering, brings it back through the same way.
  answers = true;
  const again = new RemoteAccessRoute(world.library, world.options);
  await again.boot();
  assert.equal(world.routes.length, 1);
  assert.equal(world.last()!.request.way, WAY);
  assert.equal(again.stayOn().state, "returning");
});

test("Turn off while a restart waits for the window ends the wait and forgets the way", async (t) => {
  const world = leftOnWith(t, async () => notYet(), 10_000);
  const booting = world.route.boot();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const off = await world.route.stop();
  await booting;
  assert.equal(off.intent, "off");
  assert.equal(world.calls.filter(([name]) => name === "start").length, 0);
  assert.equal(existsSync(world.file), false, "the owner turned it off: the choice is forgotten");
  assert.equal(world.route.stayOn().state, "off");
});

test("shutting down while a restart waits for the window changes nothing the next start needs", async (t) => {
  const world = leftOnWith(t, async () => notYet(), 10_000);
  const booting = world.route.boot().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await world.route.release(50);
  await booting;
  assert.equal(world.calls.filter(([name]) => name === "start").length, 0, "nothing starts after shutdown");
  assert.equal(world.calls.some(([name, request]) => name === "settle" && (request as { intent?: string }).intent === "off"), false, "the route is not turned off");
  assert.equal(existsSync(world.file), true, "the owner's way is kept for the next start");
});

test("a check that cannot settle takes precedence over an earlier Off since", async (t) => {
  const world = leftOnWith(t, async () => notYet(), 1);
  await world.route.boot();
  assert.equal(world.route.stayOn().state, "off-since");
  assert.equal(world.route.exposure(), "none");

  world.library.settle = async () => { throw new ReachabilityError("cleanup_debt"); };
  await assert.rejects(world.route.boot(), { code: "cleanup_debt" });
  await assert.rejects(world.route.start({ need: "internet", way: WAY }), { code: "cleanup_debt" });
  assert.equal(world.route.exposure(), "unknown");
  assert.equal(world.route.exposureCheckPending(), false);
  assert.deepEqual(world.route.stayOn(), { routeId: null, state: "cleanup-unconfirmed" });
  assert.equal(world.routes.length, 0);
});

test("Turn off ends a repeated check's wait without starting the earlier queued Turn on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = deferred();
  let tries = 0;
  const world = leftOnWith(t, async () => {
    if (++tries === 1) {
      setImmediate(waiting.resolve);
      return notYet();
    }
    return "127.0.0.1:8765";
  }, 3);
  let settleFails = true;
  world.library.settle = async (request) => {
    if (request.intent === "off") return snapshotOf();
    if (settleFails) throw new ReachabilityError("cleanup_debt");
    return snapshotOf({ exposure: "unknown", intent: "on" });
  };
  await assert.rejects(world.route.boot(), { code: "cleanup_debt" });
  settleFails = false;
  const start = () => world.route.start({ need: "internet", way: WAY }).then(
    () => null,
    (error: unknown) => error,
  );
  const starting = start();
  await waiting.promise;
  const queued = start();
  const stopping = world.route.stop();
  t.mock.timers.tick(2);
  const [startError, queuedError, off] = await Promise.all([starting, queued, stopping]);
  assert.equal(tries, 1, "Turn off prevents another lookup when the wait wakes");
  for (const error of [startError, queuedError]) {
    assert.ok(error instanceof ReachabilityError);
    assert.equal(error.code, "busy");
  }
  assert.equal(off.intent, "off");
  assert.equal(world.routes.length, 0);
  assert.equal(existsSync(world.file), false);
  assert.equal(world.route.stayOn().state, "off");

  // Once Stop has completed, a new owner choice can still start normally.
  await world.route.start({ need: "internet", way: WAY });
  assert.equal(world.routes.length, 1);
});

test("Turn off while a restart settles what was left opens nothing and forgets the way", async (t) => {
  const settling = deferred();
  const resume = deferred();
  const world = leftOnWith(t, async () => "127.0.0.1:8765");
  const settle = world.library.settle;
  world.library.settle = async (request) => {
    if (request.intent !== "off" && !world.calls.some(([name]) => name === "settle")) {
      settling.resolve();
      await resume.promise;
    }
    return settle(request);
  };
  const booting = world.route.boot();
  await settling.promise;
  const stopping = world.route.stop();
  resume.resolve();
  const [, off] = await Promise.all([booting, stopping]);
  assert.equal(off.intent, "off");
  assert.equal(world.routes.length, 0, "the restart opened nothing after Turn off");
  assert.equal(existsSync(world.file), false, "the owner turned it off: the choice is forgotten");
  assert.equal(world.route.stayOn().state, "off");
});

test("Turn off while a restart is opening the route opens nothing and forgets the way", async (t) => {
  const opening = deferred();
  const resume = deferred();
  let tries = 0;
  const world = leftOnWith(t, async () => {
    if (++tries === 2) {
      opening.resolve();
      await resume.promise;
    }
    return "127.0.0.1:8765";
  });
  const booting = world.route.boot();
  await opening.promise;
  const stopping = world.route.stop();
  resume.resolve();
  const [, off] = await Promise.all([booting, stopping]);
  assert.equal(off.intent, "off");
  assert.equal(world.routes.length, 0, "the restart opened nothing after Turn off");
  assert.equal(existsSync(world.file), false);
  assert.equal(world.route.stayOn().state, "off");
});

test("Turn off before the first check starts opens nothing and forgets the way, and the later boot opens nothing", async (t) => {
  const world = leftOnWith(t, async () => "127.0.0.1:8765");
  // The page already says "Checking" with Turn off shown: nothing has called boot yet.
  assert.equal(world.route.stayOn().state, "checking");
  await assert.rejects(world.route.start({ need: "internet", way: WAY }), { code: "busy" }, "a Turn on before the check is still refused");
  const off = await world.route.stop();
  assert.equal(off.intent, "off", "Turn off is not refused as busy");
  assert.equal(world.routes.length, 0, "no route opened");
  assert.equal(existsSync(world.file), false, "the owner turned it off: the choice is forgotten");
  assert.equal(world.route.stayOn().state, "off");
  // The server's own boot, called after the Turn off, finds no saved way and opens nothing.
  await world.route.boot();
  assert.equal(world.routes.length, 0, "the later boot opened nothing");
  assert.equal(world.route.stayOn().state, "off");
});

test("a route that ended while what it left is unknown never says Off since", async (t) => {
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  world.last()!.set({ error: { code: "invalid_input", message: "" } as never, exposure: "unknown", intent: "on", status: "off" });
  assert.deepEqual(world.route.stayOn(), { routeId: null, state: "cleanup-unconfirmed" });
  world.last()!.set({ exposure: "none" });
  assert.equal(world.route.stayOn().state, "off-since", "once nothing may be reachable, it says since when it is off");
});

test("a shutdown after the restart wait starts no route", async (t) => {
  const opening = deferred();
  const resume = deferred();
  let tries = 0;
  const world = leftOnWith(t, async () => {
    if (++tries === 2) {
      opening.resolve();
      await resume.promise;
    }
    return "127.0.0.1:8765";
  });
  const booting = world.route.boot();
  await opening.promise;
  await world.route.release(50);
  resume.resolve();
  await booting;
  assert.equal(world.routes.length, 0);
  assert.equal(existsSync(world.file), true, "shutdown keeps the saved choice");
});

test("a read error leaves the saved choice alone and reports it as unreadable", async (t) => {
  const world = routeOver(t, { settle: async () => snapshotOf({ exposure: "unknown", intent: "on" }) });
  // A directory at the fixture path gives a read error even when the runner can read all regular files.
  mkdirSync(world.file, { recursive: true });
  const reread = new RemoteAccessRoute(world.library, world.options);
  await assert.rejects(reread.boot(), { code: "saved_choice_unreadable" });
  assert.equal(existsSync(world.file), true);
  assert.equal(world.routes.length, 0);
  assert.equal(reread.exposure(), "unknown");
});

test("other programs are given the address only while it is proven, and locality fails closed", async (t) => {
  const world = routeOver(t, { settle: async () => snapshotOf({ exposure: "unknown" }) });
  assert.equal(world.route.mayCarryOutsideRequests(), true, "before the first settle nothing counts as this computer alone");
  await world.route.boot();
  assert.equal(world.route.mayCarryOutsideRequests(), true, "the library cannot rule a route out");
  await world.route.start({ need: "internet", way: WAY });
  assert.deepEqual(world.route.publishedOrigins(), []);
  world.last()!.set(onAt("https://on.example/path"));
  assert.deepEqual(world.route.publishedOrigins(), ["https://on.example"]);
  assert.deepEqual(
    world.route.publishedOrigins(Date.now() + 3_600_001),
    [],
    "no check for longer than the last one said it would hold: the address is given to no app"
  );
  world.last()!.set({ down: { cause: "provider", retrying: true, since: new Date().toISOString(), words: "" }, status: "down" });
  assert.deepEqual(world.route.publishedOrigins(), [], "an address that failed its check is given to no app");
  assert.equal(world.route.mayCarryOutsideRequests(), true);
  await world.route.stop();
  assert.equal(world.route.mayCarryOutsideRequests(), false, "a confirmed stop leaves nothing that answers");
  assert.equal(existsSync(world.file), false);

  const quiet = routeOver(t);
  await quiet.route.boot();
  assert.equal(quiet.route.mayCarryOutsideRequests(), false);
});

test("the challenge answers only for this route's own address, only while it is on", async (t) => {
  const world = routeOver(t);
  await world.route.boot();
  const request = {
    attemptId: "a-1",
    handle: { generation: 1, id: "h", kind: "session" as const },
    home: "/h",
    operationId: "op-1",
    origin: "https://on.example",
    owner: "fixture-owner",
    providerId: "fixture-way",
    target: "127.0.0.1:8765",
  };
  await assert.rejects(world.route.acknowledgeOrigin(request), { code: "origin_acknowledgment_scope_mismatch" }, "no route: refused");
  await world.route.start({ need: "internet", way: WAY });
  world.last()!.set({ operationId: "op-1" });
  await assert.rejects(world.route.acknowledgeOrigin({ ...request, owner: "someone-else" }), { code: "origin_acknowledgment_scope_mismatch" });
  await assert.rejects(world.route.acknowledgeOrigin({ ...request, operationId: "op-2" }), { code: "origin_acknowledgment_scope_mismatch" });
  assert.equal(world.route.approvesChallengeAuthority("on.example"), false);
  await assert.rejects(world.route.acknowledgeOrigin({ ...request, target: "127.0.0.1:8766" }), { code: "origin_acknowledgment_scope_mismatch" });
  assert.deepEqual(await world.route.acknowledgeOrigin(request), {
    acknowledged: true,
    attemptId: "a-1",
    handle: { generation: 1, id: "h" },
    origin: "https://on.example",
  });
  assert.equal(world.route.approvesChallengeAuthority("on.example"), true);
  world.last()!.set(onAt(request.origin));
  await assert.rejects(world.route.acknowledgeOrigin({ ...request, origin: "https://unrelated.example.test" }), { code: "origin_acknowledgment_scope_mismatch" });
  world.last()!.set(onAt(request.origin, { operationId: null }));
  await assert.rejects(world.route.acknowledgeOrigin({ ...request, operationId: null, origin: "https://unrelated.example.test" }), { code: "origin_acknowledgment_scope_mismatch" });
  await assert.rejects(world.route.acknowledgeOrigin({ ...request, operationId: null, handle: { ...request.handle, generation: 2 } }), { code: "origin_acknowledgment_scope_mismatch" });
  assert.equal((await world.route.acknowledgeOrigin({ ...request, operationId: null })).acknowledged, true);
  await world.route.stop();
  assert.equal(world.route.approvesChallengeAuthority("on.example"), false);
});

test("the one stay-on status, from the library's status object", () => {
  const memory = { changedFrom: null, lastOn: "https://old.example", seenAt: "2026-12-09T00:00:00.000Z" };
  const cases: [string, RouteSnapshot | null, unknown][] = [
    ["nothing yet", null, { routeId: null, state: "off" }],
    ["turned off", snapshotOf(), { routeId: null, state: "off" }],
    ["stopping", snapshotOf({ intent: "on", status: "stopping" }), { routeId: null, state: "off" }],
    ["starting", snapshotOf({ intent: "on", status: "starting" }), { routeId: null, since: null, state: "returning" }],
    ["unconfirmed removal", snapshotOf({ status: "cleanup-unconfirmed" }), { routeId: null, state: "cleanup-unconfirmed" }],
    [
      // The address was on and stopped: it needs the owner before it can come back.
      "a step for an address that was on",
      snapshotOf({ intent: "on", status: "needs-you", step: { kind: "approve", reason: "first-time" } as never }),
      { reason: "setup", routeId: null, state: "needs-you" },
    ],
    [
      "an approval asked again",
      snapshotOf({ intent: "on", status: "needs-you", step: { kind: "approve", reason: "changed" } as never }),
      { reason: "approval-changed", routeId: null, state: "needs-you" },
    ],
    [
      // Home says what Settings says: Down while the library retries is Turning on again, with no Turn on again.
      "the address stopped and the library is replacing it",
      snapshotOf({ down: { cause: "provider", retrying: true, since: "2026-12-09T01:00:00.000Z", words: "" }, intent: "on", status: "down" }),
      { routeId: null, since: "2026-12-09T01:00:00.000Z", state: "returning" },
    ],
    [
      "the address stopped and the library stopped retrying",
      snapshotOf({ down: { cause: "provider", retrying: false, since: "2026-12-09T01:00:00.000Z", words: "" }, intent: "on", status: "down" }),
      { cause: "address_stopped", oldAddress: "https://old.example", routeId: null, since: "2026-12-09T01:00:00.000Z", state: "off-since" },
    ],
    [
      "a network blip the library is retrying",
      snapshotOf({ down: { cause: "network", retrying: true, since: null, words: "" }, intent: "on", status: "down" }),
      { routeId: null, since: null, state: "returning" },
    ],
    [
      "the library ended the start",
      snapshotOf({ error: { code: "invalid_input", message: "" } as never, intent: "on", status: "off" }),
      { cause: "invalid_input", oldAddress: "https://old.example", routeId: null, since: "2026-12-09T00:00:00.000Z", state: "off-since" },
    ],
  ];
  for (const [label, snapshot, expected] of cases) assert.deepEqual(stayOnStatus(snapshot, memory), expected, label);
  // A first turn-on that asks a step is the owner's own Turn on: nothing was on, so nothing "needs you" again.
  const neverOn = { ...memory, lastOn: null };
  for (const kind of ["approve", "value"] as const) {
    assert.deepEqual(
      stayOnStatus(snapshotOf({ intent: "on", status: "needs-you", step: { kind, reason: "first-time" } as never }), neverOn),
      { routeId: null, state: "off" },
      `a first turn-on's ${kind} step`
    );
  }
  assert.deepEqual(
    stayOnStatus(snapshotOf({ intent: "on", status: "needs-you", step: { kind: "approve", reason: "changed" } as never }), neverOn),
    { reason: "approval-changed", routeId: null, state: "needs-you" },
    "an approval asked again says so even before an address was seen"
  );
  // Off since is never said while what may be reachable is unknown: the address may still work.
  for (const [label, snapshot] of [
    ["stopped retrying", snapshotOf({ down: { cause: "provider", retrying: false, since: "2026-12-09T01:00:00.000Z", words: "" }, exposure: "unknown", intent: "on", status: "down" })],
    ["ended the start", snapshotOf({ error: { code: "invalid_input", message: "" } as never, exposure: "unknown", intent: "on", status: "off" })],
  ] as const) assert.deepEqual(stayOnStatus(snapshot, memory), { routeId: null, state: "cleanup-unconfirmed" }, `unknown exposure, ${label}`);
  const stale = onAt("https://on.example", {});
  assert.deepEqual(
    stayOnStatus(stale, memory, Date.parse(stale.address!.validUntil!) + 1),
    { routeId: null, since: stale.address!.validUntil, state: "returning" },
    "past the time its last check holds, with no newer check, it is not on: the library is checking again, as Settings says"
  );
});

test("the owner routes: state, ways, start, answer and stop, each answered with data or a public code", async (t) => {
  const world = routeOver(t, { ways: (reach) => (reach === "internet" ? [wayOf(WAY)] : []) });
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const app = {
    get: (path: string, ...args: unknown[]) => handlers.set(`GET ${path}`, args.at(-1) as never),
    post: (path: string, ...args: unknown[]) => handlers.set(`POST ${path}`, args.at(-1) as never),
  };
  const allow = () => undefined;
  let settings: HostSettings = {
    confinement: { known: true, value: true },
    mode: "off",
    password: { known: true, value: true },
    port: { known: true, value: null },
    revision: "r1",
    target: { known: true, value: "127.0.0.1:8765" },
  };
  const applied: unknown[] = [];
  const mount = (hostSettingsDisconnect: boolean) => mountOwnerReachability(app as never, {
    hostSettings: {
      apply: async (input) => {
        applied.push(input);
        settings = { ...settings, revision: "r2" };
        return settings;
      },
      read: async () => settings,
    },
    hostSettingsDisconnect,
    requireAdmin: allow,
    requireAdminBearer: allow,
    requireOwner: allow,
    requireToken: allow,
    service: world.route,
  });
  const call = async (key: string, body?: unknown) => {
    let status = 200;
    let sent: unknown;
    const res = { json: (value: unknown) => void (sent = value), setHeader() {}, status: (code: number) => ((status = code), res) };
    await handlers.get(key)!({ body, params: {}, query: {} }, res);
    return { body: sent as Record<string, never>, status };
  };
  mount(true);
  assert.deepEqual((await call("GET /v1/owner/reachability/state")).body, {
    data: { exposure: "unknown", exposurePending: true, passwordSet: null, route: null, stayOn: { routeId: null, state: "off" } },
  });
  await world.route.boot();
  assert.deepEqual((await call("GET /v1/owner/reachability/state")).body, {
    data: { exposure: "none", exposurePending: false, passwordSet: null, route: snapshotOf(), stayOn: { routeId: null, state: "off" } },
  });
  const ways = (await call("GET /v1/owner/reachability/ways")).body.data as unknown as { ways: { id: string; need: string }[] };
  assert.deepEqual(ways.ways.map((way) => [way.id, way.need]), [[WAY, "internet"]]);
  assert.deepEqual((await call("POST /v1/owner/reachability/start", { need: "nowhere", way: WAY })), {
    body: { error: { code: "invalid_input", message: "The reachability operation could not complete. Review its current state before retrying." } },
    status: 409,
  });
  assert.equal((await call("POST /v1/owner/reachability/start", { need: "internet", way: WAY })).status, 200);
  world.last()!.set(onAt("https://on.example"));
  const state = (await call("GET /v1/owner/reachability/state")).body.data as unknown as { stayOn: { state: string } };
  assert.equal(state.stayOn.state, "on");
  world.last()!.set({ address: null, down: { cause: "provider", retrying: false, since: null, words: "The provider returned 502." }, status: "down" });
  const failed = world.route.snapshot()!;
  const stale = await call("POST /v1/owner/reachability/start", { retryRevision: failed.revision + 1 });
  assert.equal(stale.status, 200);
  assert.equal(world.routes.length, 1);
  const retry = await call("POST /v1/owner/reachability/start", { retryRevision: failed.revision });
  assert.equal(retry.status, 200);
  assert.equal(world.routes.length, 2);
  assert.equal(world.last()?.request.way, WAY);
  assert.equal(world.last()?.request.needs?.reach, "internet");
  world.last()!.set(onAt("https://on.example"));

  // The desktop's settings restart what serves the console: the owner must say they accept it.
  const change = { expectedRevision: "r1", mode: "lan", port: 7662 };
  assert.equal((await call("POST /v1/owner/reachability/host-settings", change)).status, 409);
  assert.equal(applied.length, 0);
  assert.equal((await call("POST /v1/owner/reachability/host-settings", { ...change, acknowledgeDisconnect: true })).status, 200);
  assert.equal(applied.length, 1);
  assert.equal(world.last()!.stopped, true, "the route served the listener being replaced: it is turned off");

  // A server without that restart takes the change as asked.
  mount(false);
  assert.equal((await call("POST /v1/owner/reachability/host-settings", { ...change, expectedRevision: "r2" })).status, 200);

  assert.equal((await call("POST /v1/owner/reachability/stop")).status, 200);
  assert.equal(world.route.stayOn().state, "off");
});

test("owner actions wait for the first settle, run one at a time, and stop once the app shuts down", async (t) => {
  let finish: (snapshot: RouteSnapshot) => void = () => undefined;
  let settles = 0;
  const world = routeOver(t, {
    settle: () => (++settles === 1 ? new Promise<RouteSnapshot>((resolve) => (finish = resolve)) : Promise.resolve(snapshotOf())),
  });
  const booting = world.route.boot();
  await assert.rejects(world.route.start({ need: "internet", way: WAY }), { code: "busy" }, "a start during the first settle is refused");
  // A Turn off during the first settle waits for it, then turns the route off.
  const stopping = world.route.stop();
  assert.equal(world.route.mayCarryOutsideRequests(), true, "a settle that has not answered rules nothing out");
  finish(snapshotOf());
  await booting;
  assert.equal((await stopping).intent, "off");

  // Two Turn ons for different ways at once: the later one is the route that stays.
  const [first, second] = await Promise.all([
    world.route.start({ need: "internet", way: WAY }),
    world.route.start({ need: "lan", way: "other:session" }),
  ]);
  assert.equal(first.intent, "on");
  assert.equal(second.intent, "on");
  assert.equal(world.routes.length, 2);
  assert.equal(world.routes[0]!.stopped, true);
  assert.equal(world.last()!.request.way, "other:session");

  // Shutting down: the library's release is bounded, and nothing new starts after it.
  world.last()!.route.release = () => new Promise(() => undefined);
  const started = Date.now();
  await world.route.release(50);
  assert.ok(Date.now() - started < 5_000, "a release the library never answers ends by its deadline");
  await assert.rejects(world.route.start({ need: "internet", way: WAY }), { code: "host_runtime_unavailable" });
  await assert.rejects(world.route.answer({ approve: true, generation: 1, stepId: "s", stepRevision: "r" }), { code: "host_runtime_unavailable" });
});

test("a settle that fails rules nothing out, and the next owner action settles again first", async (t) => {
  let fail = true;
  const world = routeOver(t, {
    settle: async () => {
      if (fail) throw Object.assign(new Error("journal unreadable"), { code: "cleanup_debt" });
      return snapshotOf();
    },
  });
  await assert.rejects(world.route.boot(), { code: "cleanup_debt" });
  assert.equal(world.route.mayCarryOutsideRequests(), true, "what an earlier run left is not known");
  await assert.rejects(world.route.start({ need: "internet", way: WAY }), { code: "cleanup_debt" });
  assert.equal(world.calls.filter(([name]) => name === "start").length, 0, "nothing starts on an unknown earlier run");
  fail = false;
  await world.route.start({ need: "internet", way: WAY });
  assert.equal(world.calls.filter(([name]) => name === "settle").length, 3);
  assert.equal(world.calls.filter(([name]) => name === "start").length, 1);
});

test("Turn off works while the startup check keeps failing: it turns the route off without that check", async (t) => {
  const world = routeOver(t, {
    settle: async () => {
      throw Object.assign(new Error("journal unreadable"), { code: "cleanup_debt" });
    },
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  await assert.rejects(world.route.boot(), { code: "cleanup_debt" });
  const off = await world.route.stop();
  assert.equal(off.intent, "off");
  assert.equal(off.exposure, "none");
  assert.deepEqual(world.calls.at(-1), ["settle", { app: "dataconnect", intent: "off", owner: "fixture-owner" }]);
  assert.equal(existsSync(world.file), false);
  assert.equal(world.route.mayCarryOutsideRequests(), false, "the library confirmed the route is off");
  assert.equal(world.route.stayOn().state, "off");
});

test("/state says exposure is unknown until the first startup check succeeds", async (t) => {
  const stateOf = async (route: RemoteAccessRoute) => {
    let get: ((request: unknown, response: unknown) => Promise<unknown>) | undefined;
    const allow = () => undefined;
    mountOwnerReachability({
      get: (path: string, ...args: unknown[]) => void (path.endsWith("/state") && (get = args.at(-1) as never)),
      post: () => undefined,
    } as never, { requireAdmin: allow, requireAdminBearer: allow, requireOwner: allow, requireToken: allow, service: route });
    let sent: { data?: { exposure?: string; route?: unknown } } = {};
    const res = { json: (value: unknown) => void (sent = value as typeof sent), setHeader() {}, status: () => res };
    await get!({ body: undefined, params: {}, query: {} }, res);
    return sent.data!;
  };
  let finish: (snapshot: RouteSnapshot) => void = () => undefined;
  const pending = routeOver(t, { settle: () => new Promise<RouteSnapshot>((resolve) => (finish = resolve)) });
  assert.equal((await stateOf(pending.route)).exposure, "unknown", "before the first check");
  const booting = pending.route.boot();
  assert.equal((await stateOf(pending.route)).exposure, "unknown", "while the first check runs");
  finish(snapshotOf());
  await booting;
  assert.equal((await stateOf(pending.route)).exposure, "none", "the check found nothing reachable");

  const failed = routeOver(t, { settle: async () => Promise.reject(Object.assign(new Error("x"), { code: "cleanup_debt" })) });
  await assert.rejects(failed.route.boot());
  const state = await stateOf(failed.route);
  assert.equal(state.route, null);
  assert.equal(state.exposure, "unknown", "a failed check rules nothing out");
});

test("a boot cleanup failure stays unresolved and the next owner action settles again", async (t) => {
  const world = routeOver(t);
  let settleCalls = 0;
  const leftover = snapshotOf({ exposure: "unknown", intent: "on" });
  world.library.settle = async (request) => {
    settleCalls++;
    if (request.intent !== "off") return leftover;
    if (settleCalls === 2) throw new ReachabilityError("cleanup_debt");
    return snapshotOf();
  };
  await assert.rejects(world.route.boot(), { code: "cleanup_debt" });
  assert.equal(world.route.mayCarryOutsideRequests(), true);
  assert.equal((await world.route.start({ need: "internet", way: WAY })).status, "starting");
  assert.equal(settleCalls, 4);
  assert.equal(world.routes.length, 1);
});

test("a saved choice that cannot be read starts nothing, and is never read as some other way", async (t) => {
  const world = routeOver(t, { settle: async () => snapshotOf({ exposure: "unknown", intent: "on" }) });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, "{ not json");
  const reread = new RemoteAccessRoute(world.library, world.options);
  await reread.boot();
  assert.equal(world.routes.length, 0, "no way is guessed, and nothing starts");
  assert.equal((world.calls.at(-1)![1] as { intent?: string }).intent, "off", "the route left on is turned off");
  assert.equal(reread.stayOn().state, "off");
});

test("the address of the owner's own way answers the challenge from the moment they give it", async (t) => {
  const chosenOrigin = "https://app.owner.example";
  let proofAcknowledged = false;
  const world = routeOver(t, {
    onAnswer: async (_route, answer) => {
      if (answer.stepRevision !== "r1") throw new ReachabilityError("step_changed");
      const reply = await world.route.acknowledgeOrigin({
        attemptId: "owner-proof", handle: { generation: 2, id: "configured-route", kind: "durable" }, home: "/h",
        operationId: null, origin: chosenOrigin, owner: "fixture-owner", providerId: "own-address", target: "127.0.0.1:8765",
      });
      proofAcknowledged = reply.acknowledged && world.route.approvesChallengeAuthority("app.owner.example");
    },
  });
  await world.route.boot();
  await world.route.start({ need: "internet", way: "own-address:durable" });
  const step = { facts: [], format: "https-origin", generation: 1, id: "origin", kind: "value", reason: null, revision: "r1", words: { body: null, field: "HTTPS address", help: null, title: "Your address" } };
  world.last()!.set({ status: "needs-you", step: step as never });
  assert.equal(world.route.approvesChallengeAuthority("app.owner.example"), false);
  await assert.rejects(world.route.answer({ generation: 1, stepId: "origin", stepRevision: "old", value: "https://stale.example.test" }), { code: "step_changed" });
  assert.equal(world.route.approvesChallengeAuthority("stale.example.test"), false);
  await world.route.answer({ generation: 1, stepId: "origin", stepRevision: "r1", value: chosenOrigin });
  assert.equal(proofAcknowledged, true);
  assert.equal(world.route.approvesChallengeAuthority("app.owner.example"), true, "the library proves the owner's address through the challenge");
  world.last()!.set(onAt("https://app.owner.example"));
  assert.deepEqual(world.route.publishedOrigins(), ["https://app.owner.example"]);
  await world.route.release(0);
  // After a restart, the saved address is the owner's again before its first check.
  const again = new RemoteAccessRoute(
    scriptedRouteLibrary({ settle: async () => snapshotOf({ exposure: "unknown", intent: "on" }) }).library,
    world.options
  );
  assert.equal(again.approvesChallengeAuthority("app.owner.example"), false);
  await again.boot();
  assert.equal(again.approvesChallengeAuthority("app.owner.example"), true);
  // A typed address that is not an https origin answers nothing.
  const other = routeOver(t);
  await other.route.boot();
  await other.route.start({ need: "internet", way: "own-address:durable" });
  other.last()!.set({ status: "needs-you", step: step as never });
  await other.route.answer({ generation: 1, stepId: "origin", stepRevision: "r1", value: "http://plain.example" });
  assert.equal(other.route.approvesChallengeAuthority("plain.example"), false);
});

test("what other programs are given is an https origin only, and the ways and steps pass through unchanged", async (t) => {
  const listed = wayOf(WAY, { facts: [{ id: "cost", label: "Cost", value: "paid" }], words: { name: "Paid way", address: "You get an address that stays the same.", cost: "It costs money.", needs: "An account", readers: "The paid service can read it.", confirm: null, support: "Paid way details" } });
  const world = routeOver(t, { ways: (reach) => (reach === "internet" ? [listed] : []) });
  await world.route.boot();
  assert.deepEqual((await world.route.ways()).ways, [{ ...listed, need: "internet" }], "every fact the library lists reaches the page as it is");
  await world.route.start({ need: "internet", way: "a-way-this-app-never-heard-of:session" });
  assert.equal(world.last()!.request.way, "a-way-this-app-never-heard-of:session", "a way id is the library's, passed on untouched");
  world.last()!.set(onAt("http://plain.example"));
  assert.deepEqual(world.route.publishedOrigins(), [], "a plain-http address is never given out");
  const withLogin = new URL("https://on.example");
  withLogin.username = "u";
  withLogin.password = "x";
  world.last()!.set(onAt(withLogin.href));
  assert.deepEqual(world.route.publishedOrigins(), ["https://on.example"], "an origin carries no credentials");
  const paid = { facts: [{ affectsConsent: true, asOf: null, group: "cost", id: "cost", known: true, label: "Cost", source: "provider", value: "USD 5 a month" }], generation: 1, id: "allow", kind: "approve", reason: "first-time", revision: "r1", words: { body: null, help: null, title: "Allow" } };
  world.last()!.set({ status: "needs-you", step: paid as never });
  assert.deepEqual(world.route.snapshot()?.step?.facts, paid.facts, "a cost reaches the owner's review before they approve");
});

test("a failure the owner sees as unavailable is logged by class and code, never by its words or values", async (t) => {
  const canary = "canary-7f3a-secret-value";
  const world = routeOver(t, {
    onAnswer: () => {
      throw Object.assign(new TypeError(`could not use ${canary}`), { code: "some_internal_code" });
    },
  });
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const app = { get: () => undefined, post: (path: string, ...args: unknown[]) => handlers.set(path, args.at(-1) as never) };
  const logged: unknown[] = [];
  const allow = () => undefined;
  mountOwnerReachability(app as never, {
    logMaskedFailure: (failure) => logged.push(failure),
    requireAdmin: allow, requireAdminBearer: allow, requireOwner: allow, requireToken: allow,
    service: world.route,
  });
  let sent: unknown;
  const res = { json: (value: unknown) => void (sent = value), setHeader() {}, status: () => res };
  await handlers.get("/v1/owner/reachability/answer")!({ body: { generation: 1, secret: canary, stepId: "s", stepRevision: "r" }, params: {} }, res);
  assert.equal(JSON.stringify(sent).includes(canary), false, "the answer never echoes a value or a message");
  assert.equal((sent as { error: { code: string } }).error.code, "reachability_unavailable");
  assert.deepEqual(logged, [{ code: "some_internal_code", errorClass: "TypeError" }]);
  assert.equal(JSON.stringify(logged).includes(canary), false);

  // A library that throws something that is not an error still gets a public code.
  world.last()!.route.answer = () => Promise.reject(undefined);
  await handlers.get("/v1/owner/reachability/answer")!({ body: { approve: true, generation: 1, stepId: "s", stepRevision: "r" }, params: {} }, res);
  assert.equal((sent as { error: { code: string } }).error.code, "reachability_unavailable");
  assert.deepEqual(logged.at(-1), { code: null, errorClass: "undefined" });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("a Turn off whose stop rejects keeps the handle reachable: the next Turn off retries the same handle", async (t) => {
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const handle = world.last()!;
  const stop = handle.route.stop.bind(handle.route);
  let stops = 0;
  handle.route.stop = async () => {
    if (++stops === 1) throw new Error("the library could not stop it yet");
    return stop();
  };
  await assert.rejects(world.route.stop(), /could not stop it yet/);
  assert.equal(stops, 1);
  const off = await world.route.stop();
  assert.equal(stops, 2, "the retained handle is retried, not silently dropped");
  assert.equal(handle.stopped, true);
  assert.equal(off.intent, "off");
});

test("shutdown retries a rejected disposal and honours one absolute release deadline", async (t) => {
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const handle = world.last()!;
  const stop = handle.route.stop.bind(handle.route);
  let stops = 0;
  handle.route.stop = async () => {
    if (++stops === 1) throw new Error("the library could not stop it yet");
    return stop();
  };
  await assert.rejects(world.route.stop(), /could not stop it yet/);
  await world.route.release(1000);
  assert.equal(stops, 2, "release retries the retained disposal instead of only draining its promise");
  assert.equal(handle.stopped, true);

  const hanging = routeOver(t);
  await hanging.route.boot();
  await hanging.route.start({ need: "internet", way: WAY });
  hanging.last()!.route.release = () => new Promise<never>(() => {});
  const began = Date.now();
  await hanging.route.release(40);
  assert.ok(Date.now() - began < 400, "release returns within its deadline, not deadline plus a second bound");
});

/**
 * Wait for the saved way to be marked held, as hold()/exhaustion persist it: drive mock time
 * in bound-sized steps and wait on the route's save chain landing each step, never on a spin
 * count against file-system timing. Exhausting the mock-time budget is the failure.
 */
async function heldOnDisk(
  t: TestContext, route: RemoteAccessRoute, file: string,
): Promise<{ held?: boolean; way?: string }> {
  for (let advanced = 0; advanced <= 60_000; advanced += 250) {
    await settle(route);
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { held?: boolean; way?: string };
      if (saved.held === true) return saved;
    } catch { /* not written yet */ }
    t.mock.timers.tick(250);
  }
  throw new Error("saved way was never marked held");
}

/** After the held save has landed, hold()'s settle-off call is the next microtask step. */
async function assertSettledOff(world: { calls: [string, unknown][]; route: RemoteAccessRoute }): Promise<void> {
  await settle(world.route);
  assert.ok(
    world.calls.some(([name, request]) => name === "settle" && (request as { intent?: string }).intent === "off"),
    "hold settles intent off",
  );
}

test("starting then conflict keeps the boot retry armed, at boot and on a retry attempt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let starts = 0;
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: () => (++starts === 1 ? { status: "starting" as const } : { status: "needs-you" as const }),
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    assert.equal(world.route.snapshot()?.status, "starting");
    // The retained session reports the conflict only asynchronously, after starting.
    world.last()!.set(conflictSnapshot());
    assert.equal(world.route.stayOn().state, "checking", "the conflict retry is armed");
    t.mock.timers.tick(250);
    await flush();
    assert.equal(world.routes.length, 2, "starting then conflict is retried, not left off");
    assert.equal(world.route.snapshot()?.status, "needs-you");
  } finally {
    await world.route.release(100);
  }

  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  starts = 0;
  const retrying = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: () => (++starts === 1 ? conflictSnapshot() : starts === 2 ? { status: "starting" as const } : { status: "needs-you" as const }),
  });
  mkdirSync(join(retrying.file, ".."), { recursive: true });
  writeFileSync(retrying.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await retrying.route.boot();
    t.mock.timers.tick(250);
    await flush();
    assert.equal(retrying.routes.length, 2);
    assert.equal(retrying.route.snapshot()?.status, "starting");
    retrying.last()!.set(conflictSnapshot());
    t.mock.timers.tick(500);
    await flush();
    assert.equal(retrying.routes.length, 3, "a retry attempt that starts then conflicts is retried again");
    assert.equal(retrying.route.snapshot()?.status, "needs-you");
  } finally {
    await retrying.route.release(100);
  }
});

test("a retry that throws route_conflict after the superseded handle was disposed reschedules", async (t) => {
  const world = await bootConflict(t);
  const start = world.library.forward.start;
  let attempts = 0;
  world.library.forward.start = (request) => {
    if (++attempts === 1) throw new ReachabilityError("route_conflict");
    return start(request);
  };
  try {
    t.mock.timers.tick(250);
    await flush();
    assert.equal(world.routes[0]!.released, true, "the superseded handle was disposed");
    assert.equal(world.routes.length, 1, "the throwing attempt opened nothing");
    assert.equal(world.route.stayOn().state, "checking", "the retry is rescheduled, not dropped");
    t.mock.timers.tick(500);
    await flush();
    assert.equal(world.routes.length, 2, "the rescheduled retry opens the route");
    assert.equal(world.route.snapshot()?.status, "needs-you");
  } finally {
    await world.route.release(100);
  }
});

test("start with a pre-existing failed disposal keeps the owner's new saved way", async (t) => {
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const handle = world.last()!;
  const stop = handle.route.stop.bind(handle.route);
  handle.route.stop = async () => { throw new Error("cleanup still unconfirmed"); };
  await assert.rejects(world.route.stop(), /cleanup still unconfirmed/);
  assert.equal(existsSync(world.file), false, "Turn off forgot the old way");
  await assert.rejects(world.route.start({ need: "lan", way: "other:session" }), { code: "route_conflict" });
  assert.deepEqual(JSON.parse(readFileSync(world.file, "utf8")), { address: null, need: "lan", way: "other:session" },
    "the new choice is saved before the disposal gate, so a transient cleanup debt cannot lose it");
  handle.route.stop = stop;
  await world.route.start({ need: "lan", way: "other:session" });
  assert.equal(world.routes.length, 2, "once disposal confirms, the saved way opens");
  assert.equal(world.last()!.request.way, "other:session");
});

test("retry exhaustion persists like hold, and self-recovery clears the held state", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: conflictSnapshot,
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    for (const backoff of [250, 500, 1_000, 2_000, 2_000, 2_000]) await advanceRetry(t, backoff, world.route);
    await advanceRetry(t, 2_000, world.route);
    assert.equal(world.routes.length, 7, "one startup attempt plus six retries");
    assert.equal((await heldOnDisk(t, world.route, world.file)).way, WAY, "exhaustion keeps the way, marked held for the next start");
    await assertSettledOff(world);
    assert.notEqual(world.route.stayOn().state, "checking");
    // The conflicted handle then recovers on its own: the owner-facing state must match.
    world.last()!.set(onAt("https://recovered.example"));
    assert.equal(world.route.stayOn().state, "on", "held does not mask a recovered route");
    assert.deepEqual(world.route.publishedOrigins(), ["https://recovered.example"]);
  } finally {
    await world.route.release(100);
  }
});

test("refused or no-op owner actions leave the boot retry armed; an accepted answer disarms it", async (t) => {
  const world = await bootConflict(t);
  world.last()!.route.answer = async () => { throw new ReachabilityError("step_changed"); };
  try {
    const current = await world.route.retry(999);
    assert.equal(current.status, "off", "a stale-revision retry is a no-op");
    await assert.rejects(world.route.answer({ approve: true, generation: 1, stepId: "s", stepRevision: "r" }), { code: "step_changed" });
    t.mock.timers.tick(250);
    await flush();
    assert.equal(world.routes.length, 2, "boot recovery still retries after the no-op and the rejected answer");
    assert.equal(world.route.snapshot()?.status, "needs-you");
  } finally {
    await world.route.release(100);
  }

  t.mock.timers.reset();
  const accepted = await bootConflict(t);
  try {
    await accepted.route.answer({ approve: true, generation: 1, stepId: "s", stepRevision: "r" });
    t.mock.timers.tick(5_000);
    await flush();
    assert.equal(accepted.routes.length, 1, "an accepted answer disarms the boot retry");
  } finally {
    await accepted.route.release(100);
  }
});

test("non-conflict retry failures go through hold, including deadline expiry", async (t) => {
  let prepares = 0;
  const world = await bootConflict(t, {
    prepare: async () => { if (++prepares === 2) throw new ReachabilityError("host_supervisor_unavailable"); },
  });
  try {
    t.mock.timers.tick(250);
    await flush();
    assert.equal(world.routes.length, 1, "the transient failure opened nothing");
    assert.equal((await heldOnDisk(t, world.route, world.file)).way, WAY, "the way is kept, held for the next start");
    await assertSettledOff(world);
    assert.notEqual(world.route.stayOn().state, "checking");
    t.mock.timers.tick(5_000);
    await flush();
    assert.equal(world.routes.length, 1, "no retry remains armed after hold");
  } finally {
    await world.route.release(100);
  }

  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const gate = deferred();
  prepares = 0;
  let starts = 0;
  const deadline = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: () => (++starts === 1 ? conflictSnapshot() : { status: "needs-you" as const }),
  }, {
    prepare: async () => { if (++prepares === 2) await gate.promise; },
  });
  mkdirSync(join(deadline.file, ".."), { recursive: true });
  writeFileSync(deadline.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await deadline.route.boot();
    t.mock.timers.tick(250);
    await flush();
    t.mock.timers.tick(21_000);
    gate.resolve();
    await flush();
    assert.equal(deadline.routes.length, 1, "the deadline passed during the retry: nothing opens");
    assert.equal((await heldOnDisk(t, deadline.route, deadline.file)).way, WAY, "deadline expiry holds, like boot");
    await assertSettledOff(deadline);
  } finally {
    gate.resolve();
    await deadline.route.release(100);
  }
});

test("concurrent disposal of the same handle runs the disposal action once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const handle = world.last()!;
  const hanging = deferred();
  const secondStop = deferred();
  let stops = 0;
  handle.route.stop = async () => {
    if (++stops === 1) throw new Error("cleanup still unconfirmed");
    secondStop.resolve();
    await hanging.promise;
    return handle.route.snapshot();
  };
  await assert.rejects(world.route.stop(), /cleanup still unconfirmed/);
  const starting = world.route.start({ need: "lan", way: "other:session" }).then(() => null, (error: unknown) => error);
  // The start first saves the new way (real file work), then retries the retained disposal:
  // wait on that scripted call, not on a spin count against the save landing.
  await secondStop.promise;
  const releasing = world.route.release(5_000);
  await flush();
  assert.equal(stops, 2, "release draining beside it joins the in-flight disposal, never duplicates it");
  hanging.resolve();
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(stops, 2);
  assert.ok((await starting) instanceof ReachabilityError, "shutdown wins over the queued start");
  await releasing;
});

test("a hanging stop of an epoch-mismatched handle is bounded, so a queued Turn off still wins", async (t) => {
  const world = await bootConflict(t);
  const start = world.library.forward.start;
  const hanging = deferred();
  let stopping: Promise<RouteSnapshot> | undefined;
  const disposing = deferred();
  world.library.forward.start = (request) => {
    const handle = start(request);
    stopping = world.route.stop();
    handle.stop = async () => { disposing.resolve(); await hanging.promise; return handle.snapshot(); };
    return handle;
  };
  try {
    t.mock.timers.tick(250);
    await disposing.promise;
    t.mock.timers.tick(1_000);
    await flush();
    const off = await stopping!;
    assert.equal(off.status, "off", "Turn off runs within the disposal bound");
    assert.equal(existsSync(world.file), false, "Turn off forgets the saved way");
  } finally {
    hanging.resolve();
    await flush();
    await world.route.release(100);
  }
});

test("Turn off with no current route bounds a hanging retained disposal and still settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const handle = world.last()!;
  const hanging = deferred();
  const secondStop = deferred();
  let stops = 0;
  handle.route.stop = async () => {
    if (++stops === 1) throw new Error("cleanup still unconfirmed");
    secondStop.resolve();
    await hanging.promise;
    return handle.route.snapshot();
  };
  await assert.rejects(world.route.stop(), /cleanup still unconfirmed/);
  const stopping = world.route.stop();
  await secondStop.promise;
  t.mock.timers.tick(1_000);
  await flush();
  const off = await stopping;
  assert.equal(off.intent, "off", "Turn off settles within the bound instead of hanging on disposal");
  assert.equal(existsSync(world.file), false);
  hanging.resolve();
  await flush();
  await world.route.release(100);
});

test("shutdown waits, within its deadline, for an owner action already running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = deferred();
  let prepares = 0;
  const world = routeOver(t, {}, {
    prepare: async () => { if (++prepares === 1) await gate.promise; },
  });
  await world.route.boot();
  const starting = world.route.start({ need: "internet", way: WAY }).then(() => null, (error: unknown) => error);
  await turn();
  let released = false;
  const releasing = world.route.release(1000).then(() => { released = true; });
  await settle(world.route);
  assert.equal(released, false, "release does not return beside a running owner action");
  t.mock.timers.tick(1000);
  await releasing;
  assert.equal(released, true, "release still honours its deadline when the action hangs");
  gate.resolve();
  assert.ok((await starting) instanceof ReachabilityError, "the action opens nothing after shutdown");
  assert.equal(world.routes.length, 0);
});

test("self-recovery during superseded disposal: disposal confirming still opens the replacement", async (t) => {
  const world = await bootConflict(t);
  let letGo!: () => void;
  world.routes[0]!.route.release = () => new Promise((resolve) => { letGo = () => resolve(world.routes[0]!.route.snapshot()); });
  try {
    t.mock.timers.tick(250);
    await settle(world.route);
    assert.equal(world.routes.length, 1, "the retry is waiting on the superseded disposal");
    // The superseded handle recovers while its disposal is in flight. That must not cancel
    // the retry and then leave no route and no held state when disposal confirms.
    world.routes[0]!.set(onAt("https://recovered.example"));
    await settle(world.route);
    assert.equal(world.routes.length, 1, "no replacement starts beside the in-flight disposal");
    letGo();
    await settle(world.route);
    assert.equal(world.routes.length, 2, "disposal won explicitly: the replacement opens");
    assert.equal(world.route.snapshot()?.status, "needs-you");
    assert.notEqual(world.route.stayOn().state, "off-since");
    assert.notEqual((JSON.parse(readFileSync(world.file, "utf8")) as { held?: boolean }).held, true);
  } finally {
    await world.route.release(100);
  }
});

test("self-recovery during superseded disposal: disposal rejecting lets recovery win", async (t) => {
  const world = await bootConflict(t);
  let rejectGo!: (error: Error) => void;
  world.routes[0]!.route.release = () => new Promise((_resolve, reject) => { rejectGo = reject; });
  try {
    t.mock.timers.tick(250);
    await settle(world.route);
    world.routes[0]!.set(onAt("https://recovered.example"));
    await settle(world.route);
    rejectGo(new Error("cleanup still unconfirmed"));
    await settle(world.route);
    assert.equal(world.routes.length, 1, "recovery won explicitly: no replacement beside the live route");
    assert.equal(world.route.snapshot()?.status, "on");
    assert.equal(world.route.stayOn().state, "on");
    t.mock.timers.tick(5_000);
    await settle(world.route);
    assert.equal(world.routes.length, 1, "the boot retry stays cancelled after recovery wins");
  } finally {
    // Restore a settling release: shutdown retries the retained rejected disposal, and
    // the scripted rejection above would otherwise hang it under mock timers.
    world.routes[0]!.route.release = async () => world.routes[0]!.route.snapshot();
    await world.route.release(100);
  }
});

test("the next retry attempt gets a fresh disposal bound after an earlier bound expired", async (t) => {
  let prepares = 0;
  const world = await bootConflict(t, { prepare: async () => { prepares++; } });
  world.routes[0]!.route.release = () => new Promise<never>(() => {});
  try {
    t.mock.timers.tick(250);
    await settle(world.route);
    assert.equal(prepares, 2, "first retry attempt is waiting on the superseded disposal");
    t.mock.timers.tick(1_000); // its disposal bound expires; the attempt stays owned
    await settle(world.route);
    t.mock.timers.tick(500); // next attempt, joining the same hanging disposal
    await settle(world.route);
    assert.equal(prepares, 3, "second retry attempt started");
    t.mock.timers.tick(1_000); // its fresh bound expires only now
    await settle(world.route);
    assert.equal(prepares, 3,
      "the second attempt waited its own bound instead of failing instantly on the expired one");
    t.mock.timers.tick(1_000); // rescheduled backoff
    await settle(world.route);
    assert.equal(prepares, 4, "the following attempt is scheduled after the fresh bound");
    assert.equal(world.routes.length, 1, "no second handle ever started beside the hanging disposal");
  } finally {
    const stopping = world.route.stop();
    t.mock.timers.tick(1_000);
    await settle(world.route);
    await stopping;
    await world.route.release(100);
  }
});

test("a hanging gate prepare in a retry attempt ends at the deadline and holds, even with the deadline timer re-armed while pending", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const gate = deferred();
  let prepares = 0;
  let starts = 0;
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: () => (++starts === 1 ? conflictSnapshot() : { status: "needs-you" as const }),
  }, {
    prepare: async () => { if (++prepares === 2) await gate.promise; },
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    t.mock.timers.tick(250);
    await settle(world.route);
    assert.equal(world.route.stayOn().state, "checking", "the retry attempt is pending in prepare");
    // A starting snapshot arms the deadline timer while the attempt is pending; its firing
    // must re-arm rather than give up, and the bounded prepare must end the attempt.
    world.routes[0]!.set({ error: null, intent: "on", status: "starting" });
    t.mock.timers.tick(21_000);
    await settle(world.route);
    assert.equal(world.routes.length, 1, "nothing opens past the deadline");
    assert.notEqual(world.route.stayOn().state, "checking", "checking does not outlive the deadline");
    assert.equal((await heldOnDisk(t, world.route, world.file)).way, WAY, "deadline expiry holds the way");
  } finally {
    gate.resolve();
    await world.route.release(100);
  }
});

test("Turn off is not blocked behind a hanging gate prepare in a retry attempt", async (t) => {
  const gate = deferred();
  let prepares = 0;
  const world = await bootConflict(t, {
    prepare: async () => { if (++prepares === 2) await gate.promise; },
  });
  try {
    t.mock.timers.tick(250);
    await settle(world.route);
    let offSettled = false;
    const stopping = world.route.stop().then((snapshot) => { offSettled = true; return snapshot; });
    t.mock.timers.tick(250);
    await settle(world.route);
    assert.equal(offSettled, true, "the bounded prepare ends the attempt so Turn off runs");
    const off = await stopping;
    assert.equal(off.intent, "off");
    assert.equal(existsSync(world.file), false, "Turn off forgets the saved way");
    assert.equal(world.routes.length, 1, "the cancelled attempt opened nothing");
  } finally {
    gate.resolve();
    await world.route.release(100);
  }
});

test("a held-clear save that keeps failing is retried bounded, stays held in memory and on disk, and clears on the next recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const world = routeOver(t, {
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: conflictSnapshot,
  });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  try {
    await world.route.boot();
    for (const backoff of [250, 500, 1_000, 2_000, 2_000, 2_000]) await advanceRetry(t, backoff, world.route);
    await advanceRetry(t, 2_000, world.route);
    assert.equal((await heldOnDisk(t, world.route, world.file)).way, WAY, "exhaustion holds the way");
    const heldContents = readFileSync(world.file, "utf8");
    // Every save now fails: the way folder becomes a plain file.
    rmSync(join(world.file, ".."), { force: true, recursive: true });
    writeFileSync(join(world.file, ".."), "not a folder");
    world.last()!.set(onAt("https://recovered.example"));
    await settle(world.route);
    for (const backoff of [250, 500, 1_000]) {
      t.mock.timers.tick(backoff);
      await settle(world.route);
    }
    // Restore the folder with the held file still in it, as the failed clears left it.
    rmSync(join(world.file, ".."), { force: true });
    mkdirSync(join(world.file, ".."), { recursive: true });
    writeFileSync(world.file, heldContents);
    world.last()!.set({ error: null, intent: "on", status: "starting" });
    await settle(world.route);
    assert.equal((JSON.parse(readFileSync(world.file, "utf8")) as { held?: boolean }).held, true,
      "the failed clear left held on disk");
    assert.equal(world.route.stayOn().state, "off-since",
      "held stayed in memory too: the failure is surfaced, not a silent divergence");
    // The next recovery re-queues the clear, and now it lands.
    world.last()!.set(onAt("https://recovered.example"));
    await settle(world.route);
    assert.equal((JSON.parse(readFileSync(world.file, "utf8")) as { held?: boolean }).held, undefined,
      "the re-queued clear lands once saves work again");
    assert.equal(world.route.stayOn().state, "on");
  } finally {
    await world.route.release(100);
  }
});

test("Turn off is not blocked behind a hanging currentTarget in a retry attempt", async (t) => {
  const gate = deferred();
  let targets = 0;
  const world = await bootConflict(t, {
    // Boot asks twice (waitForTarget, then open); the retry attempt's ask is the one that hangs.
    currentTarget: async () => { if (++targets === 3) await gate.promise; return "127.0.0.1:8765"; },
  });
  try {
    t.mock.timers.tick(250);
    await settle(world.route);
    assert.equal(targets, 3, "the retry attempt is pending in currentTarget");
    let offSettled = false;
    const stopping = world.route.stop().then((snapshot) => { offSettled = true; return snapshot; });
    t.mock.timers.tick(250);
    await settle(world.route);
    assert.equal(offSettled, true, "the bounded currentTarget ends the attempt so Turn off runs");
    assert.equal((await stopping).intent, "off");
    assert.equal(existsSync(world.file), false);
    assert.equal(world.routes.length, 1, "the cancelled attempt opened nothing");
  } finally {
    gate.resolve();
    await world.route.release(100);
  }
});

test("shutdown while start or answer waits in prepare stops, forgets and answers nothing", async (t) => {
  const gate = deferred();
  let prepares = 0;
  const world = routeOver(t, {}, {
    prepare: async () => { if (++prepares === 2) await gate.promise; },
  });
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const starting = world.route.start({ need: "lan", way: "other:session" }).then(() => null, (error: unknown) => error);
  await turn();
  await world.route.release(50);
  gate.resolve();
  assert.ok((await starting) instanceof ReachabilityError, "the queued start opens nothing after shutdown");
  assert.equal(world.routes.length, 1, "no replacement opened");
  assert.equal(existsSync(world.file), true, "the saved way is kept for the next start");

  const answerGate = deferred();
  let answerPrepares = 0;
  const answering = routeOver(t, {}, {
    prepare: async () => { if (++answerPrepares === 2) await answerGate.promise; },
  });
  await answering.route.boot();
  await answering.route.start({ need: "internet", way: WAY });
  const answer = answering.route.answer({ approve: true, generation: 1, stepId: "s", stepRevision: "r" })
    .then(() => null, (error: unknown) => error);
  await turn();
  await answering.route.release(50);
  answerGate.resolve();
  assert.ok((await answer) instanceof ReachabilityError, "the queued answer does not proceed after shutdown");
  assert.deepEqual(answering.last()!.answers, [], "nothing was answered");
});

test("shutdown waits for a boot still settling, and that boot then turns nothing off", async (t) => {
  const gate = deferred();
  const world = routeOver(t, {
    settle: async () => { await gate.promise; return snapshotOf({ intent: "on", exposure: "unknown" }); },
  });
  const booting = world.route.boot();
  await turn();
  let released = false;
  const releasing = world.route.release(1_000).then(() => { released = true; });
  await turn();
  assert.equal(released, false, "release drains the in-flight boot within its deadline");
  gate.resolve();
  await releasing;
  await booting;
  assert.equal(world.routes.length, 0, "nothing starts after shutdown");
  assert.equal(world.calls.some(([name, request]) => name === "settle" && (request as { intent?: string }).intent === "off"), false,
    "the fenced boot does not settle the route off");
});

test("release is idempotent for a handle already let go", async (t) => {
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const handle = world.last()!;
  const release = handle.route.release.bind(handle.route);
  let releases = 0;
  handle.route.release = async (...args: Parameters<typeof release>) => { releases++; return release(...args); };
  const first = await world.route.release(1_000);
  const second = await world.route.release(1_000);
  assert.equal(releases, 1, "the underlying handle is released exactly once");
  assert.deepEqual(second, first, "a retried shutdown returns the same snapshot");
});

test("a save that fails before the rename leaves no pending file behind", async (t) => {
  const world = routeOver(t);
  await world.route.boot();
  // The way file is a non-empty folder, so publishing the pending file by rename fails.
  mkdirSync(world.file, { recursive: true });
  writeFileSync(join(world.file, "occupant"), "x");
  await assert.rejects(world.route.start({ need: "internet", way: WAY }));
  assert.deepEqual(readdirSync(join(world.file, "..")).filter((name) => name.endsWith(".pending")), [],
    "the failed save cleaned up its pending file");
  await world.route.release(100);
});

test("a hung save is fenced so a later removal runs past it", { timeout: 10_000 }, async (t) => {
  // Mutation: removing the saving-chain bound (plain chaining) wedges the removal behind
  // the hung write, and removing the fence lets the hung write publish after it wakes.
  const world = routeOver(t);
  await world.route.boot();
  const gate = deferred();
  const published: string[] = [];
  const internals = world.route as unknown as {
    queueSave: (chosen: { way: string; need: "internet" }) => Promise<void>;
    queueRemove: () => Promise<void>;
    writeChosen: (chosen: { way: string }, beforePublish?: () => void) => Promise<void>;
  };
  internals.writeChosen = async (chosen, beforePublish) => {
    if (chosen.way === "hung:session") await gate.promise;
    beforePublish?.();
    published.push(chosen.way);
  };
  const hung = internals.queueSave({ way: "hung:session", need: "internet" })
    .then(() => null, (error: unknown) => error);
  // Without the chain bound the removal never settles and the test timeout fails it.
  await internals.queueRemove();
  gate.resolve();
  assert.ok((await hung) instanceof ReachabilityError, "the fenced save does not publish");
  assert.deepEqual(published, [], "nothing the hung save wrote was published");
});

test("a rename stalled past the bound cannot resurrect a way removed after it", { timeout: 10_000 }, async (t) => {
  // Mutation: dropping the repair re-apply on a fenced publish leaves the hung rename's
  // file in place after it lands, so the existsSync assertion below fails.
  const world = routeOver(t);
  await world.route.boot();
  const gate = deferred();
  const entered = deferred();
  const internals = world.route as unknown as {
    queueSave: (chosen: { way: string; need: "internet" }) => Promise<void>;
    queueRemove: () => Promise<void>;
    renameFile: (from: string, to: string) => Promise<void>;
  };
  const realRename = internals.renameFile;
  let stalled = false;
  internals.renameFile = async (from, to) => {
    if (!stalled) {
      stalled = true;
      entered.resolve();
      await gate.promise;
    }
    await realRename(from, to);
  };
  const hung = internals.queueSave({ way: "hung:session", need: "internet" });
  await entered.promise;
  // The removal fences the save inside rename (beforePublish already passed) and lands.
  await internals.queueRemove();
  assert.equal(existsSync(world.file), false, "the removal landed while the rename was stalled");
  gate.resolve();
  await hung;
  await savesSettled(world.route);
  assert.equal(existsSync(world.file), false,
    "the late rename is repaired away: the file ends as the newest operation left it");
});

test("an rm stalled past the bound cannot delete a way saved after it", { timeout: 10_000 }, async (t) => {
  // Mutation: dropping the repair re-apply on a fenced publish leaves the file deleted
  // by the late rm, so the existsSync/content assertions below fail.
  const world = routeOver(t);
  await world.route.boot();
  const gate = deferred();
  const entered = deferred();
  const internals = world.route as unknown as {
    queueSave: (chosen: { way: string; need: "internet"; held?: boolean }) => Promise<void>;
    queueRemove: () => Promise<void>;
    removeFile: (path: string, options: { force: boolean }) => Promise<void>;
  };
  const realRemove = internals.removeFile;
  let stalled = false;
  internals.removeFile = async (path, options) => {
    if (!stalled) {
      stalled = true;
      entered.resolve();
      await gate.promise;
    }
    await realRemove(path, options);
  };
  const hung = internals.queueRemove();
  await entered.promise;
  // The save fences the removal inside rm and publishes the newer way.
  await internals.queueSave({ way: "newer:session", need: "internet", held: true });
  assert.equal((JSON.parse(readFileSync(world.file, "utf8")) as { way?: string }).way, "newer:session",
    "the newer save landed while the rm was stalled");
  gate.resolve();
  await hung;
  await savesSettled(world.route);
  assert.equal(existsSync(world.file), true,
    "the late rm is repaired: the newer saved way is back on disk");
  assert.deepEqual(JSON.parse(readFileSync(world.file, "utf8")),
    { way: "newer:session", need: "internet", held: true },
    "the file ends as the newest operation left it, held included");
});

test("a repair whose own publish stalls terminates with the newest saved way", { timeout: 10_000 }, async (t) => {
  // Mutation: letting the repair fence the stalled newest save (and become the newest
  // operation) makes that save's late landing queue another repair, so renames keep
  // coming and the rename count below exceeds three instead of settling.
  const world = routeOver(t);
  await world.route.boot();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gates = [deferred(), deferred(), deferred()];
  const entered = [deferred(), deferred(), deferred()];
  const internals = world.route as unknown as {
    queueSave: (chosen: { way: string; need: "internet" }) => Promise<void>;
    renameFile: (from: string, to: string) => Promise<void>;
  };
  const realRename = internals.renameFile;
  let renames = 0;
  internals.renameFile = async (from, to) => {
    const index = renames++;
    entered[index]?.resolve();
    if (gates[index]) await gates[index].promise;
    await realRename(from, to);
  };
  const older = internals.queueSave({ way: "older:session", need: "internet" });
  await entered[0]!.promise;
  const newest = internals.queueSave({ way: "newest:session", need: "internet" });
  // The newest save fences the older inside rename, then stalls in its own rename.
  t.mock.timers.tick(1_000);
  await entered[1]!.promise;
  gates[0]!.resolve();
  await older;
  // The older landing queues exactly one repair; past the chain bound it still waits
  // for the newest save instead of fencing it, so no third rename starts meanwhile.
  t.mock.timers.tick(5_000);
  await turn();
  assert.equal(renames, 2, "the repair does not fence the save it repairs");
  gates[1]!.resolve();
  await newest;
  // The repair's own publish stalls too; releasing it ends the chain for good.
  await entered[2]!.promise;
  t.mock.timers.tick(5_000);
  await turn();
  assert.equal(renames, 3, "a repair stalled past the bound queues no further repair");
  gates[2]!.resolve();
  await savesSettled(world.route);
  await turn();
  assert.equal(renames, 3, "one repair, then the chain stops however slow the renames were");
  assert.equal((JSON.parse(readFileSync(world.file, "utf8")) as { way?: string }).way, "newest:session",
    "the file ends as the newest operation left it");
});

test("Turn off resolves only once a late rename's repair has removed the file", { timeout: 10_000 }, async (t) => {
  // Mutation: returning as soon as the removal lands (not waiting for in-flight fenced
  // publishes and their repair) settles stop() before the repair-remove below starts,
  // so the not-settled assertion fails and the file can be back when stop() returns.
  const world = routeOver(t);
  await world.route.boot();
  const renameGate = deferred();
  const renameEntered = deferred();
  const repairEntered = deferred();
  const repairGate = deferred();
  const removalLanded = deferred();
  const internals = world.route as unknown as {
    queueSave: (chosen: { way: string; need: "internet" }) => Promise<void>;
    renameFile: (from: string, to: string) => Promise<void>;
    removeFile: (path: string, options: { force: boolean }) => Promise<void>;
  };
  const realRename = internals.renameFile;
  const realRemove = internals.removeFile;
  let renames = 0;
  internals.renameFile = async (from, to) => {
    if (++renames === 1) {
      renameEntered.resolve();
      await renameGate.promise;
    }
    await realRename(from, to);
  };
  let removes = 0;
  internals.removeFile = async (path, options) => {
    const index = ++removes;
    if (index === 2) {
      repairEntered.resolve();
      await repairGate.promise;
    }
    await realRemove(path, options);
    if (index === 1) removalLanded.resolve();
  };
  const hung = internals.queueSave({ way: "hung:session", need: "internet" });
  await renameEntered.promise;
  let stopped = false;
  const stopping = world.route.stop().then((snapshot) => {
    stopped = true;
    return snapshot;
  });
  // Turn off's removal fences the stalled rename and lands; the rename then lands late,
  // resurrecting the file and queueing the repair-remove, which stalls in rm.
  await removalLanded.promise;
  renameGate.resolve();
  await hung;
  await repairEntered.promise;
  await turn();
  assert.equal(stopped, false, "Turn off waits for the repair, not only for its removal");
  repairGate.resolve();
  await stopping;
  assert.equal(existsSync(world.file), false,
    "the turned-off way is already gone from disk when stop() resolves");
});

test("a gated newest save is restored by repair after its epoch is cancelled", { timeout: 10_000 }, async (t) => {
  // Mutation: re-running the newest save's beforePublish on the repair makes it throw
  // once the epoch is cancelled, the repair is swallowed, and the file stays deleted.
  const world = routeOver(t);
  await world.route.boot();
  const gate = deferred();
  const entered = deferred();
  const internals = world.route as unknown as {
    queueSave: (chosen: { way: string; need: "internet" }, beforePublish?: () => void) => Promise<void>;
    queueRemove: () => Promise<void>;
    removeFile: (path: string, options: { force: boolean }) => Promise<void>;
  };
  const realRemove = internals.removeFile;
  let stalled = false;
  internals.removeFile = async (path, options) => {
    if (!stalled) {
      stalled = true;
      entered.resolve();
      await gate.promise;
    }
    await realRemove(path, options);
  };
  const hung = internals.queueRemove();
  await entered.promise;
  let epochCancelled = false;
  await internals.queueSave({ way: "newer:session", need: "internet" }, () => {
    if (epochCancelled) throw new ReachabilityError("busy");
  });
  assert.equal(existsSync(world.file), true, "the gated save published while the rm was stalled");
  epochCancelled = true;
  gate.resolve();
  await hung;
  await savesSettled(world.route);
  assert.equal((JSON.parse(readFileSync(world.file, "utf8")) as { way?: string }).way, "newer:session",
    "the repair re-applies the already-published save without its opening gate");
});

test("Turn off settles off within the bound when its own removal never answers", { timeout: 10_000 }, async (t) => {
  // Mutation: awaiting queueRemove() without the bound leaves stop() pending for as long as
  // the disk does not answer; the gate opens only in `finally`, so the test times out.
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const gate = deferred();
  const entered = deferred();
  const internals = world.route as unknown as {
    removeFile: (path: string, options: { force: boolean }) => Promise<void>;
  };
  const realRemove = internals.removeFile;
  let stalled = false;
  internals.removeFile = async (path, options) => {
    if (!stalled) {
      stalled = true;
      entered.resolve();
      await gate.promise;
    }
    await realRemove(path, options);
  };
  try {
    const stopping = world.route.stop();
    await entered.promise;
    const off = await stopping;
    assert.equal(off.intent, "off", "Turn off settled off while its removal was still stalled");
    assert.equal(stalled && existsSync(world.file), true, "the saved way was not yet removed when Turn off returned");
  } finally {
    gate.resolve();
    await savesSettled(world.route);
  }
  assert.equal(existsSync(world.file), false, "the stalled removal lands later and the way stays forgotten");
});

test("release joins a late confirmation within a fresh bound and never releases twice", { timeout: 10_000 }, async (t) => {
  // Mutations: freshAfterExpiry=false makes the joining release return instantly
  // unconfirmed; dropping the late-confirmation recording makes the third release start
  // a second disposal of the already-released handle.
  const world = routeOver(t);
  await world.route.boot();
  await world.route.start({ need: "internet", way: WAY });
  const handle = world.last()!;
  const gate = deferred();
  let releases = 0;
  handle.route.release = async () => {
    releases++;
    await gate.promise;
    return handle.route.snapshot();
  };
  await world.route.release(50);
  assert.equal(releases, 1);
  let joinedSettled = false;
  const joined = world.route.release(2_000).then((snapshot) => {
    joinedSettled = true;
    return snapshot;
  });
  await turn();
  await turn();
  assert.equal(joinedSettled, false, "the joining release waits within its fresh deadline");
  gate.resolve();
  await joined;
  await world.route.release(1_000);
  assert.equal(releases, 1, "the underlying handle is released exactly once across retries");
});

test("Turn off during a boot whose gate never answers still finishes", { timeout: 10_000 }, async (t) => {
  // Mutations: awaiting booting unbounded in stop() wedges Turn off behind the hung
  // gate; clearing offAsked when stop() returns lets the resumed boot open the route.
  const gate = deferred();
  const world = routeOver(t,
    { settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }) },
    { prepare: async () => { await gate.promise; } });
  mkdirSync(join(world.file, ".."), { recursive: true });
  writeFileSync(world.file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  const booting = world.route.boot();
  await turn();
  // Without the booting bound stop() never settles and the test timeout fails it.
  const stopped = await world.route.stop();
  assert.equal(stopped.intent, "off");
  gate.resolve();
  await booting;
  assert.equal(world.routes.length, 0, "the fenced boot opens nothing afterwards");
  assert.equal(existsSync(world.file), false, "the saved way stays forgotten");
});
