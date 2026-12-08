// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { ReachabilityError } from "../server/reachability/approvals.ts";
import { ReachabilityService } from "../server/reachability/service.ts";
import { ABANDONED_MAX_AGE_MS, ReachabilitySetups, SETUP_RESERVATION_DEADLINE_MS } from "../server/reachability/setups.ts";
import { mountOwnerReachability } from "../server/routes/owner-reachability.ts";

type Handler = (request: unknown, response: unknown) => Promise<unknown>;

function draftFor(draftId: string) {
  return {
    baseRevision: "r0",
    draftId,
    scopeId: "scope",
    configuration: { actions: [], credentials: {}, inputRequirements: [], revision: "r0", scopeId: "scope", values: {} },
  };
}
function setupView(operationId: string, state: string, resources: unknown[] = []) {
  return {
    operationId,
    revision: 1,
    state,
    scope: { registryId: "reg", scopeId: "scope", providerId: "svc", configurationRevision: "r0", draftId: "d1" },
    evidence: { known: false, reason: "pending" },
    nextAction: null,
    resources,
  };
}

// Mounts the real routes over a fake host service and a real journal.
async function harness(dir: string, setups = new ReachabilitySetups(dir), passwordSet?: () => Promise<boolean>, setupReservationDeadlineMs?: number) {
  const routes = new Map<string, Handler>();
  const app = {
    get: (path: string, ...args: Handler[]) => routes.set(`GET ${path}`, args.at(-1) as Handler),
    post: (path: string, ...args: Handler[]) => routes.set(`POST ${path}`, args.at(-1) as Handler),
  };
  const hooks: { cancel: (operationId: string) => unknown; readError: string | null; label: (() => Promise<string>) | null } = {
    cancel: (operationId) => setupView(operationId, "cancelled"),
    readError: null,
    label: null,
  };
  const calls = { begin: 0, resume: 0, setupRuns: [] as string[], discards: 0 };
  const known = new Set<string>();
  let draftCounter = 0;
  const queue = new ReachabilityService({} as never, {} as never);
  const service = {
    withProvider: queue.withProvider.bind(queue),
    withDraft: <T>(_id: string, run: () => Promise<T>) => queue.withProvider("svc", run),
    providerLabel: async () => (hooks.label ? hooks.label() : "Tunnel service"),
    begin: async () => {
      calls.begin++;
      return draftFor(`d${++draftCounter}`);
    },
    resume: async (_provider: string, draftId: string) => {
      calls.resume++;
      if (!known.has(draftId) && draftId !== "d1") throw new ReachabilityError("draft_not_found");
      return draftFor(draftId);
    },
    runSetupOperation: async (ref: { operationId: string }) => {
      calls.setupRuns.push(ref.operationId);
      known.add(ref.operationId);
      return setupView(ref.operationId, "pending");
    },
    readSetupOperation: async (ref: { operationId: string }) => {
      if (hooks.readError) throw new ReachabilityError(hooks.readError as never);
      if (!known.has(ref.operationId)) throw new ReachabilityError("route_not_found");
      return setupView(ref.operationId, "complete");
    },
    cancelSetupOperation: async (ref: { operationId: string }) => hooks.cancel(ref.operationId),
    reload: async (_provider: string, draftId: string) => {
      if (draftId === "lost") throw new ReachabilityError("draft_not_found");
      return draftFor(draftId);
    },
    discard: async () => {
      calls.discards++;
      return { discarded: true };
    },
    commit: async () => draftFor("d1").configuration,
    state: () => ({
      evidenceSource: null,
      journalScan: "ok",
      journalUnreadable: 0,
      lifecycle: { handle: null },
      reasons: {},
      routes: [],
      starting: false,
    }),
  };
  const pass = async (_r: unknown, _s: unknown, next?: () => void) => next?.();
  mountOwnerReachability(app as never, {
    service: service as never,
    operations: { scan: async () => ({ records: [], unreadable: 0 }) } as never,
    setups,
    passwordSet,
    ...(setupReservationDeadlineMs === undefined ? {} : { setupReservationDeadlineMs }),
    requireToken: pass,
    requireOwner: pass,
    requireAdmin: pass,
    requireAdminBearer: pass,
    usage: () => {
      throw new Error("unused");
    },
  } as never);
  async function call(method: "GET" | "POST", path: string, body?: unknown, params: Record<string, string> = {}, query = {}) {
    let payload: unknown;
    let status = 200;
    const response = {
      setHeader: () => undefined,
      status(code: number) {
        status = code;
        return response;
      },
      json(value: unknown) {
        payload = value;
        return response;
      },
    };
    await routes.get(`${method} /v1/owner/reachability${path}`)!({ body, params, query }, response);
    return { status, payload: payload as { data?: any; error?: any } };
  }
  return { call, calls, hooks, known, setups, service };
}

const start = { providerId: "svc", draftId: "d1", actionId: "a", expectedConfigurationRevision: "r0", usage: "durable" };

test("a second start for the same service reuses the setup operation id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, calls } = await harness(dir);
    const first = (await call("POST", "/setups", start)).payload.data;
    const second = (await call("POST", "/setups", start)).payload.data;
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.entry.setup.operationId, first.entry.setup.operationId);
    assert.equal(calls.setupRuns.length, 1, "the setup effect runs once");
    const state = (await call("GET", "/state")).payload.data;
    assert.equal(state.services.length, 1);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a setup keeps the attempt id of the console request that created it, and a later start does not take it over", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, setups } = await harness(dir);
    const first = (await call("POST", "/setups", { ...start, attemptId: "attempt-a" })).payload.data;
    assert.equal(first.created, true);
    assert.equal(first.entry.setup.attemptId, "attempt-a");
    const second = (await call("POST", "/setups", { ...start, attemptId: "attempt-b" })).payload.data;
    assert.equal(second.created, false);
    assert.equal(second.entry.setup.attemptId, "attempt-a", "the setup stays the first attempt's");
    const state = (await call("GET", "/state")).payload.data;
    assert.equal(state.services[0].setup.attemptId, "attempt-a");
    assert.equal((await setups.list())[0]!.setup!.attemptId, "attempt-a", "it is saved with the setup");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("an attempt id that is not a short plain token is not kept", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call } = await harness(dir);
    const started = (await call("POST", "/setups", { ...start, attemptId: "has spaces and <markup>" })).payload.data;
    assert.equal(started.created, true);
    assert.equal(started.entry.setup.attemptId, undefined);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a request for an attempt that was abandoned first reserves nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, calls, setups } = await harness(dir);
    const abandoned = await call("POST", "/setups/abandon", { providerId: "svc", attemptId: "attempt-a" });
    assert.deepEqual(abandoned.payload.data, { abandoned: true, cancelled: false });
    const late = (await call("POST", "/setups", { ...start, attemptId: "attempt-a" })).payload.data;
    assert.equal(late.created, false);
    assert.equal(late.abandoned, true);
    assert.deepEqual(await setups.list(), [], "nothing was reserved");
    assert.deepEqual(calls.setupRuns, [], "no setup was run");
    // Another attempt is not affected.
    const other = (await call("POST", "/setups", { ...start, attemptId: "attempt-b" })).payload.data;
    assert.equal(other.created, true);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a request waiting on the provider lane when its attempt is abandoned reserves nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, setups, service } = await harness(dir);
    let release!: () => void;
    const held = service.withProvider("svc", () => new Promise<void>((resolve) => (release = resolve)));
    // The request queues behind the lane; the abandon records the attempt without the lane.
    const waiting = call("POST", "/setups", { ...start, attemptId: "attempt-a" });
    await call("POST", "/setups/abandon", { providerId: "svc", attemptId: "attempt-a" });
    release();
    await held;
    const late = (await waiting).payload.data;
    assert.equal(late.abandoned, true);
    assert.deepEqual(await setups.list(), []);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("abandoning an attempt cancels the setup that attempt reserved, and only that one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, setups } = await harness(dir);
    const first = (await call("POST", "/setups", { ...start, attemptId: "attempt-a" })).payload.data;
    assert.equal(first.created, true);
    // Another tab's attempt does not cancel it.
    const elsewhere = await call("POST", "/setups/abandon", { providerId: "svc", attemptId: "attempt-b" });
    assert.equal(elsewhere.payload.data.cancelled, false);
    assert.equal((await setups.list())[0]!.setup!.operationId, first.entry.setup.operationId);
    const own = await call("POST", "/setups/abandon", { providerId: "svc", attemptId: "attempt-a" });
    assert.deepEqual(own.payload.data, { abandoned: true, cancelled: true });
    assert.equal((await setups.list())[0]?.setup ?? null, null, "the cancelled setup is dropped");
  } finally {
    await rm(dir, { recursive: true });
  }
});

const reserveInput = { providerId: "svc", providerLabel: "S", draftId: "d1", usage: null, actionId: "a", expectedConfigurationRevision: "r0" };

test("an abandoned attempt is remembered across a restart, for a day", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    await new ReachabilitySetups(dir).abandonAttempt({ providerId: "svc", attemptId: "attempt-a" });
    const restarted = new ReachabilitySetups(dir);
    assert.equal((await restarted.reserveSetup({ ...reserveInput, attemptId: "attempt-a" })).abandoned, true);
    assert.equal((await restarted.reserveSetup({ ...reserveInput, attemptId: "attempt-z" })).created, true);
    // Older than a day, the id is gone and is dropped the next time the list is written.
    const now = Date.now();
    const file = join(dir, "abandoned-attempts.json");
    await writeFile(file, JSON.stringify([{ attemptId: "old", at: now - 25 * 60 * 60 * 1000 }, { attemptId: "recent", at: now - 23 * 60 * 60 * 1000 }]));
    const later = new ReachabilitySetups(dir);
    assert.equal((await later.reserveSetup({ ...reserveInput, providerId: "other", attemptId: "recent" })).abandoned, true, "within a day: still refused");
    await later.abandonAttempt({ providerId: "svc", attemptId: "next" });
    const kept = JSON.parse(await readFile(file, "utf8")) as { attemptId: string }[];
    assert.deepEqual(kept.map((item) => item.attemptId), ["recent", "next"], "past a day: dropped");
    assert.equal((await later.reserveSetup({ ...reserveInput, providerId: "other", attemptId: "old" })).created, true);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a full list of live ids refuses a new abandon and never evicts a live id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const setups = new ReachabilitySetups(dir);
    const file = join(dir, "abandoned-attempts.json");
    const now = Date.now();
    const full = JSON.stringify(Array.from({ length: 4096 }, (_, index) => ({ attemptId: `live-${index}`, at: now })));
    await writeFile(file, full);
    await assert.rejects(() => setups.abandonAttempt({ providerId: "svc", attemptId: "one-more" }), (error: { code?: string }) => error.code === "setups_abandoned_full");
    assert.equal(await readFile(file, "utf8"), full, "nothing was evicted or rewritten");
    assert.equal((await setups.reserveSetup({ ...reserveInput, attemptId: "live-0" })).abandoned, true, "the oldest live id still holds");
    await setups.abandonAttempt({ providerId: "svc", attemptId: "live-0" });
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a list of abandoned attempts that cannot be read reserves nothing, is kept as it is, and is logged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  const logged = mock.method(console, "error", () => undefined);
  try {
    const setups = new ReachabilitySetups(dir);
    const file = join(dir, "abandoned-attempts.json");
    for (const damaged of ["{not json", JSON.stringify({ not: "a list" }), JSON.stringify([{ attemptId: 5 }])]) {
      await writeFile(file, damaged);
      await assert.rejects(() => setups.reserveSetup({ ...reserveInput, attemptId: "attempt-a" }), (error: { code?: string }) => error.code === "setups_abandoned_unreadable");
      await assert.rejects(() => setups.abandonAttempt({ providerId: "svc", attemptId: "attempt-a" }), (error: { code?: string }) => error.code === "setups_abandoned_unreadable");
      assert.equal(await readFile(file, "utf8"), damaged, "the list was left as it is");
      assert.deepEqual(await setups.list(), [], "nothing was reserved");
    }
    assert.ok(logged.mock.callCount() >= 6, "each refusal is logged");
    // A request with no attempt id has nothing to look up.
    assert.equal((await setups.reserveSetup({ ...reserveInput })).created, true);
  } finally {
    logged.mock.restore();
    await rm(dir, { recursive: true });
  }
});

test("a setup request queued on the provider lane past its deadline is refused and reserves nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, calls, setups, service } = await harness(dir, undefined, undefined, 30);
    let release!: () => void;
    const held = service.withProvider("svc", () => new Promise<void>((resolve) => (release = resolve)));
    const late = await call("POST", "/setups", { ...start, attemptId: "attempt-a" });
    assert.equal(late.payload.error?.code, "operation_in_progress");
    release();
    await held;
    assert.deepEqual(await setups.list(), [], "nothing was reserved, even once the lane was free");
    assert.deepEqual(calls.setupRuns, []);
    // The lane still works, and a request that is not late reserves.
    assert.equal((await call("POST", "/setups", { ...start, attemptId: "attempt-b" })).payload.data.created, true);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a setup request that waits too long for the provider's label is refused and reserves nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, hooks, setups } = await harness(dir, undefined, undefined, 30);
    let answerLabel!: (label: string) => void;
    hooks.label = () => new Promise<string>((resolve) => (answerLabel = resolve));
    const late = await call("POST", "/setups", { ...start, attemptId: "attempt-a" });
    assert.equal(late.payload.error?.code, "operation_in_progress");
    // The label arrives after the refusal: nothing continues from it.
    answerLabel("Slow");
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await setups.list(), []);
  } finally {
    await rm(dir, { recursive: true });
  }
});

// The clock is the test's own: the deadline passes at a chosen step, not after a real wait.
function withClock(at: number) {
  const clock = { now: at };
  const restore = mock.method(Date, "now", () => clock.now);
  return { clock, restore: () => restore.mock.restore() };
}

test("a reservation that waits in the journal queue past its deadline commits nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  const { clock, restore } = withClock(1_000_000);
  try {
    const setups = new ReachabilitySetups(dir);
    const queue = setups as unknown as { enqueue: <T>(work: () => Promise<T>) => Promise<T>; load: () => Promise<unknown[]> };
    const reads = mock.method(queue, "load");
    let release!: () => void;
    const blocker = queue.enqueue(() => new Promise<void>((resolve) => (release = resolve)));
    const late = setups.reserveSetup({ ...reserveInput, attemptId: "attempt-a", notAfter: clock.now + 30 });
    const outcome = late.then(() => "reserved", (error: { code?: string }) => error.code);
    await new Promise((resolve) => setImmediate(resolve));
    clock.now += 100;
    release();
    await blocker;
    assert.equal(await outcome, "operation_in_progress");
    assert.equal(reads.mock.callCount(), 0, "a request already late when its turn comes reads nothing");
    assert.deepEqual(await setups.list(), []);
    // Not late: reserves as before.
    assert.equal((await setups.reserveSetup({ ...reserveInput, attemptId: "attempt-b", notAfter: clock.now + 60_000 })).created, true);
  } finally {
    restore();
    await rm(dir, { recursive: true });
  }
});

test("a reservation whose journal reads take it past the deadline commits nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  const { clock, restore } = withClock(1_000_000);
  try {
    const setups = new ReachabilitySetups(dir);
    const slow = setups as unknown as { load: () => Promise<unknown[]> };
    const load = slow.load.bind(setups);
    // The deadline is still ahead when the section starts, and behind when the read returns.
    slow.load = async () => {
      clock.now += 100;
      return load();
    };
    await assert.rejects(setups.reserveSetup({ ...reserveInput, attemptId: "attempt-a", notAfter: clock.now + 30 }), { code: "operation_in_progress" });
    slow.load = load;
    assert.deepEqual(await setups.list(), []);
  } finally {
    restore();
    await rm(dir, { recursive: true });
  }
});

test("a caller that gave up on the provider lane does not let those behind it jump the line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { service } = await harness(dir);
    const order: string[] = [];
    let release!: () => void;
    const first = service.withProvider("svc", async () => {
      await new Promise<void>((resolve) => (release = resolve));
      order.push("first");
    });
    const gaveUp = service.withProvider("svc", async () => void order.push("gave-up"), { waitMs: 10 }).then(() => "ran", (error: { code?: string }) => error.code);
    const behind = service.withProvider("svc", async () => void order.push("behind"));
    assert.equal(await gaveUp, "operation_in_progress");
    assert.deepEqual(order, [], "the one behind still waits for the first");
    release();
    await Promise.all([first, behind]);
    assert.deepEqual(order, ["first", "behind"]);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("an abandoned attempt is remembered far longer than a setup request can wait", () => {
  assert.ok(ABANDONED_MAX_AGE_MS >= 100 * SETUP_RESERVATION_DEADLINE_MS, "retention is at least a hundred times the deadline");
});

test("an attempt id that is not a short plain token cannot be abandoned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call } = await harness(dir);
    const refused = await call("POST", "/setups/abandon", { providerId: "svc", attemptId: "has spaces" });
    assert.ok(refused.payload.error, "refused");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("concurrent starts for one service create one operation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, calls } = await harness(dir);
    const results = await Promise.all([call("POST", "/setups", start), call("POST", "/setups", start)]);
    const ids = new Set(results.map((item) => item.payload.data.entry.setup.operationId));
    assert.equal(ids.size, 1);
    assert.equal(calls.setupRuns.length, 1);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a second draft request for a service resumes its draft", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, calls } = await harness(dir);
    const first = (await call("POST", "/drafts", { providerId: "svc", expectedRevision: "r0", usage: "durable" })).payload.data;
    const second = (await call("POST", "/drafts", { providerId: "svc", expectedRevision: "r0", usage: "durable" })).payload.data;
    assert.equal(first.draftId, second.draftId);
    assert.equal(calls.begin, 1);
    assert.equal(calls.resume, 1);
    const state = (await call("GET", "/state")).payload.data;
    assert.deepEqual(
      state.services.map((item: { draftId: string }) => item.draftId),
      [first.draftId]
    );
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("the draft GET reports a disappeared draft as not found, not a conflict", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, service } = await harness(dir);
    const read = (id: string) => call("GET", "/drafts/:id", undefined, { id }, { providerId: "svc" });
    const missing = await read("lost");
    assert.equal(missing.status, 404);
    assert.equal(missing.payload.error.code, "draft_not_found");
    assert.equal((await read("d1")).status, 200);
    service.reload = async () => { throw new ReachabilityError("draft_read_unavailable"); };
    const unavailable = await read("d1");
    assert.equal(unavailable.status, 409);
    assert.equal(unavailable.payload.error.code, "draft_read_unavailable");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a draft the host lost is replaced, still one per service", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, calls, setups } = await harness(dir);
    await setups.recordDraft({ providerId: "svc", providerLabel: "Tunnel service", draftId: "gone", usage: null });
    const draft = (await call("POST", "/drafts", { providerId: "svc", expectedRevision: "r0" })).payload.data;
    assert.equal(calls.begin, 1);
    assert.notEqual(draft.draftId, "gone");
    assert.equal((await setups.list()).length, 1);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("services survive a restart and discard keeps a setup in progress", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const before = await harness(dir);
    await before.call("POST", "/drafts", { providerId: "svc", expectedRevision: "r0", usage: "durable" });
    const started = (await before.call("POST", "/setups", { ...start, draftId: "d1" })).payload.data;
    const after = await harness(dir, new ReachabilitySetups(dir));
    const state = (await after.call("GET", "/state")).payload.data;
    assert.equal(state.services.length, 1);
    assert.equal(state.services[0].setup.operationId, started.entry.setup.operationId);
    await after.call("POST", "/drafts/:id/discard", {}, { id: "d1" });
    const kept = (await after.call("GET", "/state")).payload.data.services;
    assert.equal(kept.length, 1);
    assert.equal(kept[0].draftId, null);
    assert.ok(kept[0].setup);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a cancelled setup with nothing to remove leaves the journal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, setups } = await harness(dir);
    const started = (await call("POST", "/setups", start)).payload.data;
    await call("POST", "/drafts/:id/discard", {}, { id: "d1" });
    await call("POST", "/setup-operations/:id/cancel", { providerId: "svc" }, { id: started.entry.setup.operationId });
    assert.deepEqual(await setups.list(), []);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("adopt keeps a setup the host knows, drops unknown ones, and never makes a second card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, known, setups } = await harness(dir);
    known.add("op-live");
    const legacy = {
      providerId: "svc",
      providerLabel: "Tunnel service",
      draftId: "d1",
      actionId: "a",
      expectedConfigurationRevision: "r0",
      usage: "durable",
    };
    const unknown = (await call("POST", "/setups/adopt", { ...legacy, operationId: "op-stale" })).payload.data;
    assert.deepEqual(unknown, { adopted: false, reason: "unknown" });
    const live = (await call("POST", "/setups/adopt", { ...legacy, operationId: "op-live" })).payload.data;
    assert.deepEqual(live, { adopted: true });
    known.add("op-second");
    const second = (await call("POST", "/setups/adopt", { ...legacy, operationId: "op-second" })).payload.data;
    assert.deepEqual(second, { adopted: false, reason: "cancelled" });
    const entries = await setups.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.setup!.operationId, "op-live");
    assert.deepEqual(entries[0]!.cleanup, []);
  } finally {
    await rm(dir, { recursive: true });
  }
});

const legacySetup = {
  providerId: "svc",
  providerLabel: "Tunnel service",
  draftId: "d1",
  actionId: "a",
  expectedConfigurationRevision: "r0",
  usage: "durable",
};

test("a second live setup the host cannot cancel cleanly stays in the journal as a leftover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, hooks, known, setups } = await harness(dir);
    known.add("op-live");
    known.add("op-second");
    await call("POST", "/setups/adopt", { ...legacySetup, operationId: "op-live" });
    hooks.cancel = (id) => setupView(id, "blocked", [{ removal: "required" }]);
    const second = (await call("POST", "/setups/adopt", { ...legacySetup, operationId: "op-second" })).payload.data;
    assert.deepEqual(second, { adopted: false, reason: "needs_cleanup" });
    hooks.cancel = () => {
      throw new ReachabilityError("host_unavailable" as never);
    };
    known.add("op-third");
    assert.equal(
      (await call("POST", "/setups/adopt", { ...legacySetup, operationId: "op-third" })).payload.data.reason,
      "needs_cleanup"
    );
    const entry = (await setups.list())[0]!;
    assert.equal(entry.setup!.operationId, "op-live");
    assert.deepEqual(entry.cleanup, ["op-second", "op-third"]);
    const state = (await call("GET", "/state")).payload.data;
    assert.deepEqual(state.services[0].cleanup, ["op-second", "op-third"]);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a leftover setup leaves the journal once it is cancelled with nothing to remove", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, hooks, known, setups } = await harness(dir);
    known.add("op-live");
    known.add("op-second");
    await call("POST", "/setups/adopt", { ...legacySetup, operationId: "op-live" });
    hooks.cancel = (id) => setupView(id, "blocked", [{ removal: "required" }]);
    await call("POST", "/setups/adopt", { ...legacySetup, operationId: "op-second" });
    hooks.cancel = (id) => setupView(id, "cancelled");
    await call("POST", "/setup-operations/:id/cancel", { providerId: "svc" }, { id: "op-second" });
    assert.deepEqual((await setups.list())[0]!.cleanup, []);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("adopt never turns a host error into adopted:false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, hooks, setups } = await harness(dir);
    hooks.readError = "host_unavailable";
    const answer = await call("POST", "/setups/adopt", { ...legacySetup, operationId: "op-live" });
    assert.notEqual(answer.status, 200);
    assert.equal(answer.payload.data, undefined);
    assert.deepEqual(await setups.list(), []);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("adopt-draft records a draft the host holds, and drops one it has lost", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const { call, setups } = await harness(dir);
    const input = { providerId: "svc", providerLabel: "Tunnel service", usage: "durable" };
    assert.deepEqual((await call("POST", "/setups/adopt-draft", { ...input, draftId: "lost" })).payload.data, {
      adopted: false,
      reason: "unknown",
    });
    assert.deepEqual(await setups.list(), []);
    assert.deepEqual((await call("POST", "/setups/adopt-draft", { ...input, draftId: "d1" })).payload.data, { adopted: true });
    assert.deepEqual((await call("POST", "/setups/adopt-draft", { ...input, draftId: "d9" })).payload.data, {
      adopted: false,
      reason: "service_has_draft",
    });
    assert.equal((await setups.list())[0]!.draftId, "d1");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a journal that is not valid is kept and reported, never overwritten", async () => {
  for (const content of ["{}", "null", "[null]", "not json", '[{"providerId":"svc"}]']) {
    const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
    try {
      await writeFile(join(dir, "services.json"), content);
      const setups = new ReachabilitySetups(dir);
      await assert.rejects(() => setups.list(), (error: { code?: string }) => error.code === "setups_journal_corrupt");
      await assert.rejects(
        () => setups.recordDraft({ providerId: "svc", providerLabel: "S", draftId: "d", usage: null }),
        (error: { code?: string }) => error.code === "setups_journal_corrupt"
      );
      assert.equal(await readFile(join(dir, "services.json"), "utf8"), content);
    } finally {
      await rm(dir, { recursive: true });
    }
  }
});

test("the journal keeps only known fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    await writeFile(
      join(dir, "services.json"),
      JSON.stringify([{ providerId: "svc", providerLabel: "S", token: "secret", setup: null }])
    );
    const [entry] = await new ReachabilitySetups(dir).list();
    assert.deepEqual(entry, {
      providerId: "svc",
      providerLabel: "S",
      draftId: null,
      usage: null,
      committed: false,
      setup: null,
      cleanup: [],
    });
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a save syncs the directory after the rename, and the parent when it made the directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    const root = join(parent, "nested");
    const synced: string[] = [];
    const setups = new ReachabilitySetups(root, async (path) => void synced.push(path));
    await setups.recordDraft({ providerId: "svc", providerLabel: "S", draftId: "d", usage: null });
    assert.deepEqual(synced, [parent, root]);
    synced.length = 0;
    await setups.recordDraft({ providerId: "svc", providerLabel: "S", draftId: "d2", usage: null });
    assert.deepEqual(synced, [root]);
  } finally {
    await rm(parent, { recursive: true });
  }
});

test("public reachability errors never echo raw messages, causes or properties", async () => {
  const { publicReachabilityError } = await import("../server/routes/owner-reachability.ts");
  const secret = "token=abc123 password=hunter2 secret://vault/key /var/lib/app/state.json";
  const error = Object.assign(new Error(secret), { code: "route_not_found", cause: new Error(secret), detail: secret });
  const unknown = Object.assign(new Error(secret), { code: secret });
  for (const candidate of [error, unknown, secret, { message: secret }]) {
    const shown = JSON.stringify(publicReachabilityError(candidate));
    for (const part of ["abc123", "hunter2", "secret://", "/var/lib"]) assert.equal(shown.includes(part), false);
  }
});

test("state reports whether the owner has set a password", async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  try {
    for (const [hosted, expected] of [[async () => false, false], [async () => true, true], [undefined, true]] as const) {
      const { call } = await harness(dir, undefined, hosted);
      assert.equal((await call("GET", "/state")).payload.data.passwordSet, expected);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("approving a route logs the review id and consent digest it received, and nothing else", async (t) => {
  const routes = new Map<string, Handler>();
  const app = {
    get: (path: string, ...args: Handler[]) => routes.set(`GET ${path}`, args.at(-1) as Handler),
    post: (path: string, ...args: Handler[]) => routes.set(`POST ${path}`, args.at(-1) as Handler),
  };
  const applied: unknown[] = [];
  const service = {
    authorizeDisconnect: async () => undefined,
    operationIntent: () => null,
    precheckApply: async () => undefined,
    apply: async (_operation: string, reviewId: string, approval: unknown) => applied.push([reviewId, approval]),
  };
  const operations = {
    start: async (_kind: string, _handle: unknown, effect: (id: string) => Promise<unknown>) => {
      await effect("op-1");
      return { operationId: "op-1" };
    },
  };
  const pass = async (_r: unknown, _s: unknown, next?: () => void) => next?.();
  mountOwnerReachability(app as never, {
    service: service as never,
    operations: operations as never,
    setups: {} as never,
    requireToken: pass,
    requireOwner: pass,
    requireAdmin: pass,
    requireAdminBearer: pass,
    usage: () => {
      throw new Error("unused");
    },
  } as never);
  const logged: string[] = [];
  t.mock.method(console, "info", (line: string) => logged.push(line));
  const response = { setHeader: () => undefined, status: () => response, json: () => response };
  await routes.get("POST /v1/owner/reachability/operations")!(
    { body: { reviewId: "rev-9", kind: "route", consentFactsDigest: "consent-v1:abc", acknowledgeDisconnect: true }, params: {} },
    response
  );
  assert.deepEqual(logged, ["[reachability] approve reviewId=rev-9 consentFactsDigest=consent-v1:abc"]);
  assert.deepEqual(applied, [["rev-9", { acknowledgeDisconnect: true, consentFactsDigest: "consent-v1:abc", kind: "route" }]]);
});

test("concurrent draft creation shares one host draft and one journal record", { timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    const { call, service, setups } = await harness(dir);
    let begins = 0, records = 0;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    service.begin = async () => { begins++; entered(); await gate; return draftFor("shared-draft"); };
    const record = setups.recordDraft.bind(setups);
    setups.recordDraft = async (input) => { records++; return record(input); };
    const input = { providerId: "svc", expectedRevision: "r0" };
    const first = call("POST", "/drafts", input);
    await started;
    let secondSettled = false;
    const second = call("POST", "/drafts", input).finally(() => { secondSettled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const settledBeforeRelease = secondSettled, beginsBeforeRelease = begins;
    release();
    const answers = await Promise.all([first, second]);
    assert.equal(settledBeforeRelease, false);
    assert.equal(beginsBeforeRelease, 1);
    assert.deepEqual(answers.map((item) => item.status), [200, 200]);
    assert.deepEqual(answers.map((item) => item.payload.data.draftId), ["shared-draft", "shared-draft"]);
    assert.equal(records, 1);
    assert.equal((await setups.get("svc"))?.draftId, "shared-draft");
  } finally {
    release();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed shared draft creation permits a later retry", { timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    const { call, service, setups } = await harness(dir);
    let begins = 0, records = 0;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    service.begin = async () => {
      begins++;
      if (begins === 1) { entered(); await gate; throw new ReachabilityError("host_runtime_unavailable"); }
      return draftFor("retry-draft");
    };
    const record = setups.recordDraft.bind(setups);
    setups.recordDraft = async (input) => { records++; return record(input); };
    const input = { providerId: "svc", expectedRevision: "r0" };
    const first = call("POST", "/drafts", input);
    await started;
    const second = call("POST", "/drafts", input);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beginsBeforeRelease = begins;
    release();
    const answers = await Promise.all([first, second]);
    assert.equal(beginsBeforeRelease, 1);
    for (const answer of answers) {
      assert.equal(answer.status, 409);
      assert.equal(answer.payload.error.code, "host_runtime_unavailable");
    }
    assert.equal(records, 0);
    const retry = await call("POST", "/drafts", input);
    assert.equal(retry.status, 200);
    assert.equal(retry.payload.data.draftId, "retry-draft");
    assert.equal(begins, 2);
    assert.equal(records, 1);
  } finally {
    release();
    await rm(dir, { recursive: true, force: true });
  }
});

test("approval rejects unsafe or oversized identifiers before any logging", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "svc-journal-"));
  const logged: unknown[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => { logged.push(args); });
  try {
    const { call } = await harness(dir);
    for (const field of ["reviewId", "consentFactsDigest"]) {
      for (const invalid of ["line\nforged", "trailing\n", "x".repeat(201), "", "contains space"]) {
        const answer = await call("POST", "/operations", {
          kind: "route", reviewId: "rev-9", consentFactsDigest: "consent-v1:abc", [field]: invalid,
        });
        assert.equal(answer.status, 409);
        assert.equal(answer.payload.error.code, "invalid_input");
        assert.deepEqual(logged, []);
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
