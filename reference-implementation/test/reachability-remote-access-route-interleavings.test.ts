// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Interleaving explorer for the remote access route: the real RemoteAccessRoute over scripted
// library handles whose stop/release settle only when the schedule says so, under mock timers.
// A fixed seed enumerates bounded-depth orderings of library events, cleanup outcomes, timer
// ticks across the retry deadline, and owner actions. After each schedule the invariants in
// `checkInvariants` must hold; a failure prints the schedule's full event sequence.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import type { RouteSnapshot } from "@tnunamak/gozar";
import { RemoteAccessRoute } from "../server/reachability/remote-access-route.ts";
import { onAt, scriptedRouteLibrary, snapshotOf, type ScriptedRoute } from "./helpers/scripted-route-library.ts";

const WAY = "fixture-way:session";
const SEED = 1218;
const DEPTH = 6;
const SCHEDULES = 64;

/** Deterministic PRNG (mulberry32) so every run explores the same schedules. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// Deterministic waits only: a macrotask turn drains every microtask chain to its next wait,
// and the route's save chain is the event that a saved-file write has landed. No wait counts
// flushes or races file-system timing, so a schedule's verdict cannot depend on CI load.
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
/** Advance mock time in bound-sized steps, waiting on saves each step, until `condition` holds.
 * A condition that never holds exhausts the mock-time budget and the caller's assert fails. */
async function drive(
  t: TestContext, route: RemoteAccessRoute, condition: () => boolean, maxMockMs = 120_000,
): Promise<void> {
  for (let advanced = 0; !condition() && advanced <= maxMockMs; advanced += 250) {
    t.mock.timers.tick(250);
    await settle(route);
  }
}

const conflict = (): Partial<RouteSnapshot> => ({
  error: { code: "route_conflict", message: "The earlier session is still settling" } as RouteSnapshot["error"],
  exposure: "unknown",
  intent: "on",
  status: "off",
});

type Cleanup = "ok" | "hang" | "reject-once";
type Boot = "conflict" | "starting" | "down" | "held";
const EVENTS = [
  "clear-conflict", "emit-conflict", "emit-starting", "emit-down", "emit-on",
  "tick-250", "tick-1000", "tick-past-deadline",
  "turn-off", "turn-on", "answer", "valid-answer", "save-failure", "retry-owner",
] as const;
type Event = (typeof EVENTS)[number];

test(`interleavings: ${SCHEDULES} seeded schedules of depth ${DEPTH} keep the route invariants`, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const random = rng(SEED);
  for (let schedule = 0; schedule < SCHEDULES; schedule++) {
    const boot: Boot = (["conflict", "starting", "down", "held"] as const)[Math.floor(random() * 4)]!;
    const cleanup: Cleanup = (["ok", "hang", "reject-once"] as const)[Math.floor(random() * 3)]!;
    const events: Event[] = Array.from({ length: DEPTH }, () => EVENTS[Math.floor(random() * EVENTS.length)]!);
    await runSchedule(t, schedule, boot, cleanup, events);
  }
});

async function runSchedule(
  t: TestContext, schedule: number, boot: Boot, cleanup: Cleanup, events: Event[],
): Promise<void> {
  const where = `seed=${SEED} schedule=${schedule} boot=${boot} cleanup=${cleanup} events=[${events.join(", ")}]`;
  const root = mkdtempSync(join(tmpdir(), "route-interleavings-"));
  const file = join(root, "reachability", "remote-access-way.json");
  let conflictActive = boot === "conflict";
  let starts = 0;
  const scripted = scriptedRouteLibrary({
    settle: async () => snapshotOf(boot === "held" ? { intent: "off" } : { intent: "on", exposure: "unknown" }),
    started: () => {
      starts++;
      if (conflictActive) return conflict();
      if (starts > 1) return { intent: "on" as const, status: "needs-you" as const };
      if (boot === "starting") return { intent: "on" as const, status: "starting" as const };
      if (boot === "down") return { intent: "on" as const, status: "down" as const };
      return { intent: "on" as const, status: "needs-you" as const };
    },
  });
  // Scripted disposal: stop/release hang, reject once, or succeed, per schedule; concurrency counted.
  const hangResolvers: (() => void)[] = [];
  const disposal = new Map<ScriptedRoute, { active: number; maxActive: number; attempts: number; confirmed: number }>();
  // No-start-after-Turn-off tracking, in logical (event) order, never wall time.
  let logicalClock = 0;
  let turnOffSettledAt = -1;
  let lastTurnOnCallAt = -1;
  let startAfterTurnOff = false;
  let lastOwnerEvent = "";
  const instrument = (handle: ScriptedRoute): void => {
    if (disposal.has(handle)) return;
    const record = { active: 0, attempts: 0, confirmed: 0, maxActive: 0 };
    disposal.set(handle, record);
    const wrap = (act: () => Promise<RouteSnapshot>) => async (): Promise<RouteSnapshot> => {
      record.attempts++;
      record.active++;
      record.maxActive = Math.max(record.maxActive, record.active);
      try {
        if (cleanup === "hang") await new Promise<void>((resolve) => hangResolvers.push(resolve));
        if (cleanup === "reject-once" && record.attempts === 1) throw new Error("cleanup still unconfirmed");
        const result = await act();
        record.confirmed++;
        return result;
      } finally {
        record.active--;
      }
    };
    const stop = handle.route.stop.bind(handle.route);
    const release = handle.route.release.bind(handle.route);
    handle.route.stop = wrap(stop);
    handle.route.release = wrap(() => release({ deadlineMs: 3000 }));
  };
  // Instrument every handle at start(), synchronously, before the route can dispose of it:
  // instrumenting after a flush would miss a disposal that began (or finished) meanwhile.
  const startRoute = scripted.library.forward.start.bind(scripted.library.forward);
  scripted.library.forward.start = (request) => {
    logicalClock++;
    if (turnOffSettledAt >= 0 && lastTurnOnCallAt < turnOffSettledAt) startAfterTurnOff = true;
    const handle = startRoute(request);
    const created = scripted.last();
    if (created) instrument(created);
    return handle;
  };

  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ address: null, held: boot === "held", need: "internet", way: WAY }));
  const route = new RemoteAccessRoute(scripted.library, {
    gate: { currentTarget: async () => "127.0.0.1:8765", prepare: async () => undefined },
    owner: "fixture-owner",
    wayFile: file,
  });
  const ownerActions: { name: string; settled: boolean }[] = [];
  const track = (name: string, action: Promise<unknown>): { name: string; settled: boolean } => {
    const record = { name, settled: false };
    ownerActions.push(record);
    void action.then(() => { record.settled = true; }, () => { record.settled = true; });
    return record;
  };
  const bootAt = Date.now();
  let clearedAt: number | null = null;
  let turnedOff = false;
  let ownerActed = false;
  let armed = boot !== "held";
  let armedAtClear = false;
  let handlesAtClear = 0;
  let dirtyAfterClear = false;
  try {
    await route.boot();
    await settle(route);
    for (const event of events) {
      const current = scripted.last();
      switch (event) {
        case "clear-conflict":
          conflictActive = false;
          dirtyAfterClear = false;
          if (clearedAt === null) { armedAtClear = armed; handlesAtClear = scripted.routes.length; }
          clearedAt ??= Date.now();
          if (current && (current.route.snapshot().status === "starting" || current.route.snapshot().status === "down")) {
            current.set(onAt("https://recovered.example.test"));
            armed = false;
          }
          break;
        case "emit-conflict":
          conflictActive = true;
          dirtyAfterClear = true;
          clearedAt = null;
          current?.set(conflict());
          break;
        case "emit-starting":
          dirtyAfterClear = true;
          current?.set({ error: null, intent: "on", status: "starting" });
          break;
        case "emit-down":
          dirtyAfterClear = true;
          current?.set({ error: null, intent: "on", status: "down" });
          break;
        case "emit-on":
          conflictActive = false;
          dirtyAfterClear = false;
          if (clearedAt === null) { armedAtClear = true; handlesAtClear = scripted.routes.length; }
          clearedAt ??= Date.now();
          armed = false;
          current?.set(onAt("https://recovered.example.test"));
          break;
        case "tick-250": t.mock.timers.tick(250); break;
        case "tick-1000": t.mock.timers.tick(1000); break;
        case "tick-past-deadline": t.mock.timers.tick(21_000); break;
        case "turn-off": {
          ownerActed = true;
          armed = false;
          turnedOff = true;
          lastOwnerEvent = event;
          const stopping = route.stop();
          track(event, stopping);
          void stopping.then(
            () => { turnOffSettledAt = ++logicalClock; },
            () => { turnOffSettledAt = ++logicalClock; },
          );
          break;
        }
        case "turn-on":
          ownerActed = true;
          armed = false;
          lastOwnerEvent = event;
          lastTurnOnCallAt = ++logicalClock;
          track(event, route.start({ need: "internet", way: WAY }));
          break;
        case "answer":
          ownerActed = true;
          armed = false;
          lastOwnerEvent = event;
          track(event, route.answer({ approve: true, generation: 1, stepId: "s", stepRevision: "r" }));
          break;
        case "valid-answer":
          // A well-formed https-origin answer to the step shown: accepted, disarms boot
          // recovery, and saves the supplied address through the save chain.
          ownerActed = true;
          armed = false;
          lastOwnerEvent = event;
          current?.set({
            status: "needs-you",
            step: { format: "https-origin", generation: 1, id: "s", kind: "value", revision: 1 } as unknown as RouteSnapshot["step"],
          });
          track(event, route.answer({ generation: 1, stepId: "s", stepRevision: 1, value: "https://supplied.example.test" }));
          break;
        case "save-failure": {
          // The saved-way folder briefly becomes a plain file, so the save this recovery
          // queues fails; then the folder and its prior contents are restored and the
          // recovery is reported again, so a bounded retry / next save must land.
          const folder = join(file, "..");
          const prior = existsSync(file) ? readFileSync(file, "utf8") : null;
          rmSync(folder, { force: true, recursive: true });
          writeFileSync(folder, "not a folder");
          current?.set(onAt("https://save-failure.example.test"));
          await settle(route);
          rmSync(folder, { force: true });
          mkdirSync(folder, { recursive: true });
          if (prior !== null) writeFileSync(file, prior);
          current?.set(onAt("https://recovered.example.test"));
          break;
        }
        case "retry-owner":
          lastOwnerEvent = event;
          track(event, route.retry(route.snapshot()?.revision ?? 1));
          break;
      }
      await settle(route);
      // (f) At most one live handle at any point: created and not yet disposal-confirmed.
      const live = scripted.routes.filter((handle) => (disposal.get(handle)?.confirmed ?? 0) === 0);
      assert.ok(live.length <= 1, `(f) ${live.length} live handles after ${event}: ${where}`);
    }

    // Drain: advance past every disposal bound and retry backoff, but not past a fresh deadline
    // the schedule itself did not cross, then let file saves land.
    for (const tick of [250, 500, 1000, 2000, 2000]) {
      t.mock.timers.tick(tick);
      await settle(route);
    }

    // (b) A Turn off settles within the disposal bound, even beside a hanging cleanup. Its
    // bound timer may only be armed once queued file work lands, so drive mock time while
    // waiting on the save event; a truly wedged Turn off still fails below.
    if (turnedOff) {
      const stop = ownerActions.filter((action) => action.name === "turn-off");
      await drive(t, route, () => stop.every((action) => action.settled));
      assert.ok(stop.every((action) => action.settled),
        `(b) Turn off left pending (actions=${ownerActions.map((a) => `${a.name}:${a.settled}`).join(",")} ` +
        `status=${route.snapshot()?.status} stayOn=${route.stayOn().state} handles=${scripted.routes.length}): ${where}`);
    }
    // (c) At most one disposal per handle: never two in flight, never two confirmed.
    // (A rejected disposal is retained and retried, so attempts may exceed one; a second
    // concurrent or second confirmed disposal may not.)
    for (const record of disposal.values()) {
      assert.ok(record.maxActive <= 1, `(c) concurrent disposal of one handle: ${where}`);
      assert.ok(record.confirmed <= 1, `(c) handle disposed more than once: ${where}`);
    }
    // (f) At most one live handle after the drain, (g) nothing started after a settled
    // Turn off without a later Turn on, and (h) the way file is absent after Turn off.
    const liveAfterDrain = scripted.routes.filter((handle) => (disposal.get(handle)?.confirmed ?? 0) === 0);
    assert.ok(liveAfterDrain.length <= 1, `(f) ${liveAfterDrain.length} live handles after drain: ${where}`);
    assert.equal(startAfterTurnOff, false, `(g) a handle started after Turn off settled: ${where}`);
    if (lastOwnerEvent === "turn-off") {
      assert.equal(existsSync(file), false, `(h) way file present after Turn off: ${where}`);
    }
    // (a) Conflict cleared with a retry slot to spare before the deadline, owner did not turn
    // it off or disarm recovery first: the route ends on or waiting for the owner.
    if (!turnedOff && !ownerActed && !dirtyAfterClear && armedAtClear && handlesAtClear < 7 && clearedAt !== null && clearedAt - bootAt <= 15_000 && !conflictActive) {
      const status = route.snapshot()?.status;
      assert.ok(status === "on" || status === "needs-you",
        `(a) cleared conflict did not bring the route back (status=${status}): ${where}`);
    }
    // (d) Held on disk equals held in memory once owner actions and saves have drained.
    // Driving waits on each save landing; a hold queued behind an owner action queues its
    // save only when that action settles, so drive until both are stable, then read once.
    for (let i = 0; i < 240; i++) {
      const tail = route.whenSavesSettled();
      await settle(route);
      if (ownerActions.every((action) => action.settled) && route.whenSavesSettled() === tail) break;
      t.mock.timers.tick(250);
    }
    const diskHeld = existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as { held?: boolean }).held === true
      : false;
    const stayOnState = route.stayOn().state;
    const status = route.snapshot()?.status;
    // Held in memory, derived independently of the disk: off-since/cleanup-unconfirmed that
    // the snapshot itself does not explain (an off snapshot carrying its own error, a
    // halted down, or a cleanup-unconfirmed snapshot each explain that reading without any
    // held state). Where the snapshot explains it, memory-held is unobservable here and the
    // disk-to-memory direction below is what is asserted, never a tautology.
    const snapshot = route.snapshot();
    const snapshotExplains = (snapshot?.status === "off" && snapshot.error !== null) ||
      (snapshot?.status === "down" && snapshot.down?.retrying === false) ||
      snapshot?.status === "cleanup-unconfirmed";
    const heldShown = stayOnState === "off-since" || stayOnState === "cleanup-unconfirmed";
    const memoryHeld = heldShown && !snapshotExplains ? true : heldShown ? null : false;
    if (status === "on" || status === "needs-you") {
      assert.equal(diskHeld, false, `(d) recovered route still held on disk: ${where}`);
    } else if (memoryHeld !== null) {
      assert.equal(diskHeld, memoryHeld, `(d) held on disk (${diskHeld}) != held in memory (${memoryHeld}): ${where}`);
    }
    if (diskHeld) {
      assert.ok(heldShown, `(d) held on disk but memory does not show held (stayOn=${stayOnState}): ${where}`);
    }
    // (e) No owner action promise is left pending after the drain; release is bounded too.
    const releasing = route.release(100);
    let releaseSettled = false;
    void releasing.then(() => { releaseSettled = true; }, () => { releaseSettled = true; });
    // Each phase of release arms its own bound timer (drain, disposal, saving), so a fixed
    // number of ticks cannot settle it when a save is still landing: drive mock time,
    // waiting on saves, until release itself settles.
    await drive(t, route, () => releaseSettled, 30_000);
    assert.ok(releaseSettled, `(e) release left pending: ${where}`);
    for (const resolve of hangResolvers.splice(0)) resolve();
    await drive(t, route, () => ownerActions.every((action) => action.settled), 30_000);
    await settle(route);
    assert.ok(ownerActions.every((action) => action.settled),
      `(e) owner action left pending (${ownerActions.filter((a) => !a.settled).map((a) => a.name).join(",")}): ${where}`);
  } finally {
    for (const resolve of hangResolvers.splice(0)) resolve();
    rmSync(root, { force: true, recursive: true });
  }
}

test("Turn off joins a hanging superseded release instead of stopping beside it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const root = mkdtempSync(join(tmpdir(), "route-interleavings-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "reachability", "remote-access-way.json");
  const scripted = scriptedRouteLibrary({
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: () => conflict(),
  });
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  const route = new RemoteAccessRoute(scripted.library, {
    gate: { currentTarget: async () => "127.0.0.1:8765", prepare: async () => undefined },
    owner: "fixture-owner",
    wayFile: file,
  });
  await route.boot();
  let stops = 0;
  let releases = 0;
  const handle = scripted.last()!;
  handle.route.stop = async () => { stops++; return handle.route.snapshot(); };
  handle.route.release = () => { releases++; return new Promise<never>(() => {}); };
  t.mock.timers.tick(250); // retry fires; its boundedDispose(release) hangs
  await settle(route);
  assert.equal(releases, 1);
  let off: RouteSnapshot | null = null;
  const stopping = route.stop().then((snapshot) => { off = snapshot; });
  await settle(route);
  t.mock.timers.tick(1000); // retry bound expires; Turn off joins the same attempt, bounded again
  await settle(route);
  t.mock.timers.tick(1000);
  await settle(route);
  await stopping;
  assert.equal(stops, 0, "no second disposal ran beside the hanging release");
  assert.equal(off!.intent, "off", "Turn off settled intent off within its bound");
  assert.equal(existsSync(file), false);
});

test("a restart still starting at the deadline with no conflict closes the retry window and is not held", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const root = mkdtempSync(join(tmpdir(), "route-interleavings-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "reachability", "remote-access-way.json");
  const scripted = scriptedRouteLibrary({
    settle: async () => snapshotOf({ intent: "on", exposure: "unknown" }),
    started: () => ({ intent: "on" as const, status: "starting" as const }),
  });
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ address: null, need: "internet", way: WAY }));
  const route = new RemoteAccessRoute(scripted.library, {
    gate: { currentTarget: async () => "127.0.0.1:8765", prepare: async () => undefined },
    owner: "fixture-owner",
    wayFile: file,
  });
  await route.boot();
  assert.equal(route.stayOn().state, "returning", "a restart still starting with no conflict reads as returning");
  t.mock.timers.tick(21_000);
  await settle(route);
  assert.notEqual((JSON.parse(readFileSync(file, "utf8")) as { held?: boolean }).held, true,
    "a slow start is not a conflict: the deadline does not hold the route");
  assert.equal(route.stayOn().state, "returning");
  assert.equal(route.snapshot()?.status, "starting", "the library keeps starting the route");
});

test("a held way recovered at boot is cleared on disk, not resurrected later", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "route-interleavings-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "reachability", "remote-access-way.json");
  const scripted = scriptedRouteLibrary({
    settle: async () => snapshotOf({ intent: "off" }),
    started: () => ({ intent: "on" as const, status: "needs-you" as const }),
  });
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ address: null, held: true, need: "internet", way: WAY }));
  const route = new RemoteAccessRoute(scripted.library, {
    gate: { currentTarget: async () => "127.0.0.1:8765", prepare: async () => undefined },
    owner: "fixture-owner",
    wayFile: file,
  });
  await route.boot();
  await settle(route);
  assert.equal(route.snapshot()?.status, "needs-you");
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as { held?: boolean }).held, undefined,
    "the unchanged save-skip must not leave held:true on disk after recovery");
});

test("an owner-supplied address whose save fails is not reported as kept", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "route-interleavings-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "reachability", "remote-access-way.json");
  const scripted = scriptedRouteLibrary();
  const route = new RemoteAccessRoute(scripted.library, {
    gate: { currentTarget: async () => "127.0.0.1:8765", prepare: async () => undefined },
    owner: "fixture-owner",
    wayFile: file,
  });
  await route.boot();
  await route.start({ need: "internet", way: WAY });
  scripted.last()!.set({
    status: "needs-you",
    step: {
      format: "https-origin", generation: 1, id: "s", kind: "value", revision: 1,
    } as unknown as RouteSnapshot["step"],
  });
  // Make the save fail: the way file's folder becomes a plain file.
  rmSync(join(file, ".."), { force: true, recursive: true });
  writeFileSync(join(file, ".."), "not a folder");
  await assert.rejects(
    route.answer({ generation: 1, stepId: "s", stepRevision: 1, value: "https://supplied.example.test" }),
    "the persistence failure propagates instead of claiming the address is kept",
  );
});
