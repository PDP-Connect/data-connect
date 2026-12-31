// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A person connects a source with years of history once, and the import carries on by itself until it is complete.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import {
	DAY,
	install,
	MIN,
	PAUSE,
	PER_RUN,
	TOTAL,
	until,
} from "./helpers/installed-sources.ts";

const part = (n: number) =>
	Array.from({ length: PER_RUN }, (_, i) => n * PER_RUN + i);

test("a long history is imported over several runs by itself, with nothing read twice or skipped", async (t) => {
	const source = await install(t, "long-history", {});
	await source.connect();
	assert.deepEqual(source.endsAt(), ["2026-06-01T12:00:00.000Z"], "the scheduled child gets its watchdog deadline");
	assert.equal(
		await source.page(),
		"continuing",
		"the page says more is coming",
	);

	await source.quietFor(PAUSE - MIN, PAUSE - MIN);
	await source.runsAfter(MIN, 4);
	assert.deepEqual(
		source.reads(),
		[0, 1, 2, 3, 4].map(part),
		"each part once, in order, hours before the daily check",
	);
	assert.equal(source.saved(), TOTAL);
	assert.equal(
		await source.page(),
		null,
		"and says nothing more once it is complete",
	);
	await source.quietFor(6 * PAUSE);
});

test("a stop in the middle goes on from the last saved place", async (t) => {
	const source = await install(t, "cut-short", { 3: "hang" });
	await source.connect();
	await source.runsAfter(PAUSE);
	t.mock.timers.tick(PAUSE);
	await source.restart();
	await until("the third part", () => source.reads().length === 3, source.tick);
	// DataConnect closes while the third part is going, and opens again.
	await source.restart();
	await source.runsAfter(PAUSE, 3);
	assert.deepEqual(
		source.reads(),
		[0, 1, 2, 2, 3, 4].map(part),
		"only the part that was cut short is read again",
	);
	assert.equal(source.saved(), TOTAL);
	assert.equal(await source.page(), null);
});

test("a stretch the source could not give is read again from where it began, at the next scheduled check", async (t) => {
	const source = await install(t, "failed-stretch", { 2: "fail-stretch" });
	await source.connect();
	await source.runsAfter(PAUSE);
	assert.equal(source.saved(), 2 * PER_RUN - 1, "one item is missing");
	assert.equal(
		source.told()[1],
		null,
		"a failed stretch is not more history to come",
	);
	// A failed stretch is not hurried: the schedule decides.
	await source.quietFor(4 * PAUSE);

	await source.runsAfter(DAY, 4);
	assert.deepEqual(
		source.reads().slice(2),
		[1, 2, 3, 4].map(part),
		"the whole stretch again, then the rest by itself",
	);
	assert.equal(source.saved(), TOTAL, "nothing was lost");
});

// ChatGPT saves its place past the whole list and notes each chat it had no time to open.
test("items a run only noted are fetched between two scheduled checks, each once", async (t) => {
	const source = await install(t, "notes-rest", {}, "note-rest");
	await source.connect();
	assert.deepEqual(source.reads(), [part(0)]);
	assert.equal(await source.page(), null);
	await source.quietFor(PAUSE - MIN, PAUSE - MIN);
	await source.runsAfter(MIN, 4);
	assert.deepEqual(source.reads(), [0, 1, 2, 3, 4].map(part), "a part after each pause, long before the daily check");
	assert.equal(source.saved(), TOTAL);
	await source.quietFor(6 * PAUSE);
});

test("items a run noted are fetched by themselves when it also says that there is more", async (t) => {
	const source = await install(t, "notes-rest-says-so", {}, "note-rest-and-say-so");
	await source.connect();
	assert.equal(await source.page(), "continuing");
	await source.runsAfter(PAUSE, 4);
	assert.deepEqual(source.reads().slice(0, 5), [0, 1, 2, 3, 4].map(part), "each item once, long before the daily check");
	assert.equal(source.saved(), TOTAL);
	// The last part may have been a run for noted items only: one more run then sees that nothing is left.
	if ((await source.page()) !== null) await source.runsAfter(PAUSE);
	assert.equal(await source.page(), null);
	await source.quietFor(6 * PAUSE);
});

test("a source that always says there is more without getting further stops after three such runs, and the page can say so", async (t) => {
	const source = await install(t, "endless", {}, "stuck");
	await source.connect();
	// The first run saved the first place; three more got no further.
	await source.runsAfter(PAUSE, 3);
	const stuck = {
		applied: 0,
		moved: false,
		slowedDown: false,
		streams: ["items"],
	};
	assert.deepEqual(
		source.told(),
		[{ ...stuck, applied: PER_RUN, moved: true }, stuck, stuck, stuck],
		"the same records again are nothing new",
	);
	assert.equal(await source.page(), "stopped");
	await source.quietFor(6 * PAUSE);
	assert.equal(source.saved(), PER_RUN, "what was copied is kept");
	// The daily check still looks.
	await source.runsAfter(DAY);
});

test("a first try that crashes before each good one does not keep an import going that gets no further", async (t) => {
	const source = await install(
		t,
		"crash-then-stuck",
		{ 2: "crash", 4: "crash", 6: "crash" },
		"stuck",
	);
	await source.connect();
	await source.runsAfter(PAUSE, 3, 2);
	assert.equal(source.reads().length, 7, "three rounds of two tries");
	assert.equal(await source.page(), "stopped");
	await source.quietFor(6 * PAUSE);
});

test("a run that was told to slow down starts no early part, though it says more is waiting", async (t) => {
	const source = await install(t, "slowed-down", { 1: "slow-down" });
	await source.connect();
	assert.equal(await source.page(), "continuing");
	await source.quietFor(6 * PAUSE);
	await source.runsAfter(DAY);
	await source.runsAfter(PAUSE);
	assert.deepEqual(source.reads(), [0, 1, 2].map(part), "then it goes on");
});

test("a part that takes DataConnect down with it three times waits for the person, and one good run goes on by itself", async (t) => {
	const source = await install(t, "takes-it-down", {
		2: "hang",
		3: "hang",
		4: "hang",
	});
	/** A run starts, and DataConnect goes down under it and opens again. */
	const goesDown = async (nth: number) => {
		await until(`run ${nth}`, () => source.reads().length === nth, source.tick);
		await source.restart();
	};
	await source.connect();
	for (const nth of [2, 3, 4]) {
		t.mock.timers.tick(PAUSE);
		await goesDown(nth);
		await source.quietFor(PAUSE - MIN, PAUSE - MIN);
		t.mock.timers.tick(MIN);
	}
	await source.quietFor(2 * DAY, DAY);
	assert.equal(await source.page(), "continuing");

	await source.sync();
	await until("the person's run", () => source.settledRuns() === 5);
	await source.runsAfter(PAUSE, 3);
	assert.deepEqual(
		source.reads(),
		[0, 1, 1, 1, 1, 2, 3, 4].map(part),
		"one good run, and the import goes on by itself",
	);
	assert.equal(source.saved(), TOTAL);
	assert.equal(await source.page(), null);
});

test("a source that may ask for a code, and never does, is imported by itself", async (t) => {
	const source = await install(t, "may-ask", { 2: "tell" }, undefined, {
		posture: "otp_likely",
	});
	await source.connect();
	await source.runsAfter(PAUSE, 4);
	assert.deepEqual(source.reads(), [0, 1, 2, 3, 4].map(part));
	assert.equal(source.saved(), TOTAL);
	assert.equal(await source.page(), null);
});

for (const [what, turn, managedBrowser] of [
	["a code when nobody is there", "ask-code", false],
	["a code in a managed browser, and gets it,", "ask-code", true],
	["an approval in another app, and gets it,", "ask-elsewhere", false],
] as const) {
	test(`a part that asks for ${what} is followed by no early part, also after a restart, until one asks nothing`, async (t) => {
		const source = await install(t, `asks-${turn}-${managedBrowser}`, { 2: turn }, undefined, {
			managedBrowser,
			posture: "otp_likely",
		});
		await source.connect();
		await source.runsAfter(PAUSE);
		assert.deepEqual(source.answered, managedBrowser ? ["code-2"] : []);
		assert.equal(await source.page(), "continuing", "the part itself is good");
		await source.quietFor(3 * PAUSE);
		await source.restart();
		await source.quietFor(3 * PAUSE);

		await source.runsAfter(DAY);
		await source.runsAfter(PAUSE, 2);
		assert.deepEqual(
			source.reads(),
			[0, 1, 2, 3, 4].map(part),
			"the daily check read a part that asked nothing, and the rest came by itself",
		);
		assert.equal(source.saved(), TOTAL);
	});
}

test("a part that DataConnect closed under while it waited for the person is read again when the person starts it", async (t) => {
	const source = await install(t, "closed-waiting", { 2: "ask-and-hang" }, undefined, {
		managedBrowser: true,
		posture: "otp_likely",
	});
	await source.connect();
	t.mock.timers.tick(PAUSE);
	await until("the request", () => source.asked.length === 1, source.tick);
	await source.restart();
	await source.quietFor(2 * DAY, DAY);

	await source.sync();
	await until("the person's run", () => source.settledRuns() === 3);
	await source.runsAfter(PAUSE, 3);
	assert.deepEqual(source.reads(), [0, 1, 1, 2, 3, 4].map(part));
	assert.equal(source.saved(), TOTAL);
});

/** Let only the history pause elapse on demand. Server and child I/O use the real clock. */
function historyClock(t: TestContext) {
  const setTimeout = globalThis.setTimeout;
  const clearTimeout = globalThis.clearTimeout;
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>();
  t.mock.method(globalThis, "setTimeout", ((callback: () => void, delay?: number, ...args: unknown[]) => {
    if (delay !== PAUSE) return Reflect.apply(setTimeout, globalThis, [callback, delay, ...args]);
    const handle = { unref() {} } as ReturnType<typeof setTimeout>;
    pending.set(handle, callback);
    return handle;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((handle: ReturnType<typeof setTimeout>) => {
    if (!pending.delete(handle)) clearTimeout(handle);
  }) as typeof clearTimeout);
  return {
    queued: () => pending.size,
    waitForStep: () => until("the next history step is armed", () => pending.size > 0),
    advance() {
      t.mock.timers.tick(PAUSE);
      for (const [handle, fire] of pending) {
        pending.delete(handle);
        fire();
      }
    },
  };
}

async function manualHistory(t: TestContext, databaseUrl = "", connector = "manual-history") {
  const source = await install(t, connector, {}, undefined, {
    databaseUrl, interactive: false, mode: "manual", posture: "manual_action_likely",
  });
  const clock = historyClock(t);
  const { run_id } = await source.sync();
  assert.equal(await source.waitForRun(run_id), "succeeded");
  await clock.waitForStep();
  assert.equal(clock.queued(), 1, "the first part queues one follow-up");
  assert.equal(await source.promisesNextPart(), true);
  assert.deepEqual(source.reads(), [part(0)], "the next part waits for the pause");
  assert.deepEqual(source.endsAt(), ["2026-06-01T12:00:00.000Z"]);
  for (let n = 1; n < TOTAL / PER_RUN; n++) {
    await until(`part ${n + 1} is queued`, () => clock.queued() === 1);
    clock.advance();
    await until(`part ${n + 1}`, () => source.reads().length === n + 1);
    await source.drainRuns();
  }
  assert.deepEqual(source.reads(), [0, 1, 2, 3, 4].map(part));
  assert.equal(clock.queued(), 0);
  await until("the final part settles", async () => !(await source.promisesNextPart()));
}

test("Sync now completes a manual source that pairs outside DataConnect", (t) => manualHistory(t));

test("Sync now completes the same manual source with PostgreSQL", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async (t) => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl,
    databaseName: "manual_history_follow_up",
    closeConnections: closePostgresStorage,
  }, (databaseUrl) => t.test("same Sync now journey", (child) => manualHistory(child, databaseUrl, "pg-manual-history")));
});

for (const action of ["stop", "pause", "restart", "schedule"] as const) {
  test(`a waiting Sync now continuation yields to ${action}`, async (t) => {
    const source = await install(t, `history-${action}`, {}, undefined, action === "schedule" ? undefined : {
      interactive: false, mode: "manual", posture: "manual_action_likely",
    });
    const clock = historyClock(t);
    const { run_id } = await source.sync();
    await source.waitForRun(run_id);
    await clock.waitForStep();
    assert.equal(clock.queued(), 1);
    if (action === "stop") await source.stopRun(run_id);
    if (action === "pause") await source.pauseSource();
    if (action === "restart") await source.restart();
    if (action === "schedule") await source.resume();

    clock.advance();
    if (action === "schedule") {
      await until("the schedule reads the next part", () => source.reads().length >= 2, source.tick);
      await until("the scheduled part settles", () => source.settledRuns() === 2);
      assert.deepEqual(source.reads(), [part(0), part(1)]);
    } else {
      await until("the pending work is gone", async () => !(await source.promisesNextPart()), source.tick);
      assert.deepEqual(source.reads(), [part(0)]);
      if (action === "restart") {
        const next = await source.sync();
        await source.waitForRun(next.run_id);
        assert.deepEqual(source.reads(), [part(0), part(1)], "the saved position survived");
      }
    }
  });
}

for (const [name, turns, expected] of [
  ["only re-saved records", { 2: "repeat" }, 2],
  ["an unanswered sign-in", { 2: "ask-and-hang" }, 2],
  ["an external sign-in request", { 2: "ask-elsewhere-and-hang" }, 2],
  ["a sign-in in the first part", { 1: "ask-code" }, 1],
  ["the part limit", {}, 13],
] as const) {
  test(`Sync now stops handing off after ${name}`, async (t) => {
    const source = await install(t, `history-stop-${expected}-${Object.values(turns)[0] ?? "cap"}`, turns, undefined, {
      itemCount: 200,
    });
    const clock = historyClock(t);
    const { run_id } = await source.sync();
    await source.waitForRun(run_id);
    for (let n = 1; n < expected; n++) {
      await until(`part ${n + 1} is queued`, () => clock.queued() === 1);
      clock.advance();
      await until("the next part starts", () => source.reads().length === n + 1);
      await until("the next part settles", () => source.settledRuns() === n + 1);
      await source.drainRuns();
    }
    assert.equal(clock.queued(), 0);
    assert.equal(source.reads().length, expected);
    await until("the final part settles", async () => !(await source.promisesNextPart()));
    if (name.includes("request") || name.includes("unanswered")) {
      assert.equal(source.assistance(), 0);
      assert.deepEqual(source.asked, []);
      assert.equal(source.pushes(), 0);
      assert.deepEqual(source.runs(), ["succeeded", "cancelled"]);
    }
  });
}

test("Sync now does not repeat a manual source that can trigger a sign-in code", async (t) => {
  const source = await install(t, "history-manual-otp", {}, undefined, { mode: "manual", posture: "otp_likely" });
  const clock = historyClock(t);
  const { run_id } = await source.sync();
  assert.equal(await source.waitForRun(run_id), "succeeded");
  assert.equal(clock.queued(), 0);
  assert.equal(await source.promisesNextPart(), false);
  assert.deepEqual(source.reads(), [part(0)]);
});

test("a connector with the watchdog disabled receives no deadline", async (t) => {
  const previous = process.env.PDPP_MAX_RUN_WALL_CLOCK_MS;
  process.env.PDPP_MAX_RUN_WALL_CLOCK_MS = "Infinity";
  t.after(() => {
    if (previous === undefined) delete process.env.PDPP_MAX_RUN_WALL_CLOCK_MS;
    else process.env.PDPP_MAX_RUN_WALL_CLOCK_MS = previous;
  });
  const source = await install(t, "history-no-deadline", {}, undefined, { itemCount: PER_RUN });
  const root = await source.sync();
  await source.waitForRun(root.run_id);
  assert.deepEqual(source.endsAt(), [null]);
});

const pairedSource = { interactive: "manual_action", mode: "manual", posture: "manual_action_likely" } as const;

test("a managed browser's first sync finishes a history after the person signs in", async (t) => {
  const source = await install(t, "paired-first-history", { 1: "ask-to-sign-in" }, undefined, {
    ...pairedSource, draftSetup: "browser_enrollment", managedBrowser: true,
  });
  const clock = historyClock(t);
  const root = await source.sync();
  assert.equal(await source.waitForRun(root.run_id), "succeeded");
  assert.equal(await source.status(), "active");
  assert.deepEqual(source.answered, ["sign-in-1"]);
  assert.equal(source.skipEvents()[0]?.reason, "messages_deferred");
  assert.equal(source.skipEvents()[0]?.known_gap?.continuation?.owner, "runtime");
  assert.equal(source.gapsColumn(), "[]");
  assert.deepEqual(source.told()[0], { applied: PER_RUN, moved: true, slowedDown: false, streams: ["items"] });
  await clock.waitForStep();
  assert.equal(clock.queued(), 1, "the successful first sync queues more history");

  for (let n = 1; n < TOTAL / PER_RUN; n++) {
    await until(`part ${n + 1} is queued`, () => clock.queued() === 1);
    clock.advance();
    await until(`part ${n + 1} finishes`, () => source.settledRuns() === n + 1);
  }
  assert.deepEqual(source.reads(), [0, 1, 2, 3, 4].map(part));
  assert.deepEqual(source.asked, ["sign-in-1"]);
  assert.equal(clock.queued(), 0);
  assert.equal(source.saved(), TOTAL);
});

test("a source's first setup sync continues after its saved records activate it", async (t) => {
  const source = await install(t, "first-setup-history", {}, undefined, { ...pairedSource, draftSetup: "setup", itemCount: 2 * PER_RUN });
  const clock = historyClock(t);
  const root = await source.sync();
  assert.equal(await source.waitForRun(root.run_id), "succeeded");
  assert.equal(await source.status(), "active");
  await clock.waitForStep();
  assert.equal(clock.queued(), 1);
  clock.advance();
  await until("the rest is saved", () => source.settledRuns() === 2);
  assert.equal(source.saved(), 2 * PER_RUN);
  assert.equal(clock.queued(), 0);
});

test("a managed browser follow-up stops before opening a new sign-in question", async (t) => {
  const source = await install(t, "paired-follow-up-sign-in", { 2: "ask-to-sign-in" }, undefined, {
    ...pairedSource, draftSetup: "browser_enrollment", managedBrowser: true,
  });
  const clock = historyClock(t);
  const root = await source.sync();
  assert.equal(await source.waitForRun(root.run_id), "succeeded");
  await clock.waitForStep();
  assert.equal(clock.queued(), 1);
  clock.advance();
  await until("the follow-up ends", () => source.settledRuns() === 2);
  assert.deepEqual(source.runs(), ["succeeded", "cancelled"]);
  assert.deepEqual(source.asked, []);
  assert.equal(source.assistance(), 0);
  assert.equal(source.pushes(), 0);
  assert.equal(clock.queued(), 0);
});

test("Sync now with the owner's key finishes a source's history", async (t) => {
  const source = await install(t, "paired-owner-key", {}, undefined, { ...pairedSource, itemCount: 2 * PER_RUN });
  const clock = historyClock(t);
  const root = await source.syncWithOwnerKey();
  assert.equal(await source.waitForRun(root.run_id), "succeeded");
  await clock.waitForStep();
  assert.equal(clock.queued(), 1);
  clock.advance();
  await until("the rest is saved", () => source.settledRuns() === 2);
  assert.equal(source.saved(), 2 * PER_RUN);
  assert.equal(clock.queued(), 0);
});
