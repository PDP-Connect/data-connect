// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A person connects a source with years of history once, and the import carries on by itself until it is complete.
//
// A stand-in connector process with a long made-up history, on the real server: its scheduler, runtime, record store and
// saved positions. Only the clock and the scheduler's interval timer are the test's, so a day passes at once.

import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	BrowserSurfaceLeaseManager,
	DEFAULT_NEKO_PRIORITY_RANKS,
} from "@opendatalabs/remote-surface/leases";
import { __resetControllerInteractionStateForTests } from "../runtime/controller.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import { resolveCredentialFreeFixtureRunEnv } from "./helpers/credential-free-run-fixture.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const PAUSE = 30 * MIN;
const TOTAL = 50;
const PER_RUN = 10;

const manifestOf = (connector: string, posture: string) =>
	withFixtureSourceDeclaration(
		{
			capabilities: {
				human_interaction: ["otp"],
				refresh_policy: {
					background_safe: true,
					bot_detection_sensitivity: "low",
					interaction_posture: posture,
					maximum_staleness_seconds: 7 * 86_400,
					minimum_interval_seconds: PAUSE / 1000,
					rate_limit_sensitivity: "low",
					rationale: "Made-up source with a long history.",
					recommended_interval_seconds: DAY / 1000,
					recommended_mode: "automatic",
				},
			},
			connector_id: connector,
			display_name: "Long history",
			manifest_uri: `https://registry.pdpp.dev/connectors/${connector}`,
			protocol_version: "0.1.0",
			runtime_requirements: { bindings: { network: { required: true } } },
			streams: [
				...["items", "extras"].map((name) => ({
					name,
					primary_key: ["id"],
					schema: {
						properties: { id: { type: "string" } },
						required: ["id"],
						type: "object",
					},
					selection: { fields: true, resources: true },
					semantics: "mutable_state",
				})),
			],
			version: "1.0.0",
		},
		{ sourceId: `https://registry.pdpp.dev/connectors/${connector}` },
	);

/** What the stand-in does in its n-th run (from 1); it reads its next part when the run is not named. */
type Turn =
	| "ask-and-hang"
	| "ask-code"
	| "ask-elsewhere"
	| "crash"
	| "fail-stretch"
	| "hang"
	| "slow-down"
	| "stuck"
	| "tell";

/**
 * Reads PER_RUN items from its saved position, newest first, saves the position, and says so when more is left.
 * `hang`: sends its records and then nothing. `fail-stretch`: could not read the last item, and reports that.
 * `stuck`: says there is more without getting further. `crash`: exits before it did anything.
 * `slow-down`: reads its part, and says the source limited how fast it could read another stream.
 * `ask-and-hang`: asks for a code, and nobody gives it. `ask-code`: asks for a code, and reads its part whatever the
 * answer. `ask-elsewhere`: asks for an approval in another app, sees it given, and reads its part. `tell`: says it is
 * waiting for the source, which needs nobody.
 */
function writeStandIn(
	dir: string,
	turns: Record<number, Turn>,
	always?: Turn,
): { endHung: () => void; path: string; reads: () => number[][] } {
	const readsPath = join(dir, "reads.jsonl");
	const hungPath = join(dir, "hung.pid");
	const path = join(dir, "stand-in.mjs");
	writeFileSync(
		path,
		`
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const reads = ${JSON.stringify(readsPath)};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let answered;
createInterface({ input: process.stdin }).on("line", async (line) => {
  const start = JSON.parse(line);
  if (start.type === "INTERACTION_RESPONSE") return answered(start);
  if (start.type !== "START") return;
  const nth = existsSync(reads) ? readFileSync(reads, "utf8").trim().split("\\n").length + 1 : 1;
  const turn = ${JSON.stringify(turns)}[nth] ?? ${JSON.stringify(always ?? null)};
  const from = start.state?.items?.next ?? 0;
  const to = Math.min(${TOTAL}, from + ${PER_RUN});
  const read = Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
  if (turn === "fail-stretch") read.pop();
  if (turn === "crash") read.length = 0;
  appendFileSync(reads, JSON.stringify(read) + "\\n");
  if (turn === "crash") process.exit(1);
  if (turn === "ask-and-hang") {
    appendFileSync(${JSON.stringify(hungPath)}, process.pid + "\\n");
    send({ type: "INTERACTION", kind: "otp", request_id: "unanswered", message: "Enter the code." });
    return;
  }
  if (turn === "ask-code") {
    send({ type: "INTERACTION", kind: "otp", request_id: "code-" + nth, message: "Enter the code." });
    await new Promise((resolve) => { answered = resolve; });
  }
  if (turn === "ask-elsewhere" || turn === "tell") {
    const id = "assist-" + nth;
    send({ type: "ASSISTANCE", assistance_request_id: id, message: "Waiting.", progress_posture: "blocked", response_contract: "none", owner_action: turn === "tell" ? "none" : "act_elsewhere" });
    send({ type: "ASSISTANCE_STATUS", assistance_request_id: id, status: "resolved" });
  }
  for (const n of read) {
    send({ type: "RECORD", stream: "items", key: "item-" + n, data: { id: "item-" + n }, emitted_at: "2026-01-01T00:00:00.000Z" });
  }
  if (turn === "hang") {
    appendFileSync(${JSON.stringify(hungPath)}, process.pid + "\\n");
    return void setInterval(() => {}, 1000);
  }
  send({ type: "STATE", stream: "items", cursor: { next: turn === "stuck" ? from : to } });
  if (turn === "fail-stretch") {
    send({ type: "SKIP_RESULT", stream: "items", reason: "page_unreadable", message: "One item could not be read.", recovery_hint: { action: "retry_by_runtime", retryable: true } });
  } else if (to < ${TOTAL}) {
    send({
      type: "SKIP_RESULT", stream: "items", reason: "older_items_deferred", message: "The rest comes next time.",
      recovery_hint: { action: "retry_by_runtime", retryable: true },
      continuation: { boundary: "items", considered: read.length, covered: read.length, slice_start: from, slice_end: to, owner: "runtime", remaining: true },
    });
  }
  if (turn === "slow-down") {
    send({ type: "SKIP_RESULT", stream: "extras", reason: "stand_in_rate_limited", message: "The source asked for a slower pace.", recovery_hint: { action: "retry_by_runtime", retryable: true } });
  }
  send({ type: "DONE", status: "succeeded", records_emitted: read.length });
  process.exit(0);
});
`,
		"utf8",
	);
	const readLines = () =>
		existsSync(readsPath)
			? readFileSync(readsPath, "utf8").trim().split("\n")
			: [];
	// Closing DataConnect in this test leaves the test process, and so the connector process, alive.
	const endHung = () => {
		const pids = existsSync(hungPath) ? readFileSync(hungPath, "utf8") : "";
		for (const pid of pids.split("\n").filter(Boolean)) {
			process.kill(Number(pid), "SIGKILL");
		}
	};
	return {
		endHung,
		path,
		reads: () => readLines().map((line) => JSON.parse(line) as number[]),
	};
}

async function until(
	what: string,
	done: () => boolean,
	meanwhile: () => void = () => undefined,
): Promise<void> {
	// The end of a run is a row the runtime writes when the connector process is gone; there is no event to await.
	const deadline = performance.now() + 15_000;
	while (!done()) {
		if (performance.now() > deadline) throw new Error(`${what} was not seen`);
		meanwhile();
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/**
 * A server that runs this source in a browser of its own: its scheduled runs then go through the run controller.
 * The browser answers nothing more once that server closed, so a run still waiting in it does not keep the test process alive.
 */
function managedBrowserFor(connector: string, closed: () => boolean) {
	const at = new Date().toISOString();
	const profile = `${connector}:${makeDefaultAccountConnectorInstanceId("owner_local", connector)}`;
	return {
		browserSurfaceLeaseManager: new BrowserSurfaceLeaseManager({
			config: {
				defaultPriorityClass: "background",
				idleTtlMs: DAY,
				leaseWaitTimeoutMs: MIN,
				managedConnectors: new Set([connector]),
				priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
				staticCdpHttpUrl: "http://browser.invalid:9222",
				staticProfileKey: profile,
				staticStreamBaseUrl: "http://browser.invalid:6080",
				surfaceCap: 1,
				surfaceMode: "static",
			},
			initialSurfaces: [
				{
					backend: "neko",
					cdp_url: "http://browser.invalid:9222",
					connector_id: connector,
					created_at: at,
					health: "ready",
					last_used_at: at,
					profile_key: profile,
					stream_base_url: "http://browser.invalid:6080",
					surface_id: "surface",
				},
			],
		}),
		browserSurfaceReadinessProbe: {
			probe: () =>
				closed()
					? new Promise<never>(() => undefined)
					: Promise.resolve({ ok: true, pageTargetCount: 1 } as const),
		},
	};
}

/** One install of DataConnect whose clock and scheduler ticks belong to the test. `restart` closes and opens it again. */
async function install(
	t: TestContext,
	connector: string,
	turns: Record<number, Turn>,
	always?: Turn,
	{ managedBrowser = false, posture = "none" } = {},
) {
	t.mock.timers.enable({
		apis: ["Date"],
		now: Date.parse("2026-06-01T08:00:00.000Z"),
	});
	// Its own runs only, and no ticks that started nothing: the connector process a test cut short reports its end when it is killed, into whatever is open then.
	const count = (where: string) =>
		(
			getDb()
				.prepare(
					`SELECT COUNT(*) AS n FROM run_history WHERE connector_id = ? AND status <> 'skipped' ${where}`,
				)
				.get(connector) as { n: number }
		).n;
	const settledRuns = () => count("AND status <> 'running'");
	const dir = mkdtempSync(join(tmpdir(), "pdpp-history-import-"));
	const standIn = writeStandIn(dir, turns, always);
	const ticks = new Set<() => void>();
	/** The codes a person was asked for: only a run in a managed browser waits for one. */
	const asked: string[] = [];
	const answered: string[] = [];
	let closes = 0;
	const open = (nth = closes) =>
		startServer({
			asPort: 0,
			...(managedBrowser
				? managedBrowserFor(connector, () => closes > nth)
				: {}),
			onInteractionPending: ({
				interaction_id,
				run_id,
			}: {
				interaction_id: string;
				run_id: string;
			}) => {
				asked.push(interaction_id);
				if (interaction_id === "unanswered") {
					return;
				}
				setImmediate(async () => {
					await api(`/_ref/runs/${run_id}/interaction`, {
						body: {
							data: { code: "123456" },
							interaction_id,
							status: "success",
						},
						method: "POST",
					});
					answered.push(interaction_id);
				});
			},
			connectionScopedRunEnvResolver: resolveCredentialFreeFixtureRunEnv,
			connectorPathResolver: () => standIn.path,
			dbPath: join(dir, "test.db"),
			quiet: true,
			rsPort: 0,
			schedulerClearInterval: ((tick: unknown) =>
				void ticks.delete(
					tick as () => void,
				)) as typeof globalThis.clearInterval,
			schedulerSetInterval: ((tick: () => void) => {
				ticks.add(tick);
				return tick;
			}) as unknown as typeof globalThis.setInterval,
		});
	type Server = Awaited<ReturnType<typeof open>>;
	let server: Server = await open();
	const close = async () => {
		closes += 1;
		server.schedulerManager?.stop?.();
		for (const http of [server.asServer, server.rsServer]) {
			http.closeAllConnections?.();
			await new Promise<void>((resolve) => http.close(() => resolve()));
		}
		closeDb();
	};
	t.after(async () => {
		standIn.endHung();
		await close();
		rmSync(dir, { force: true, recursive: true });
	});
	const api = async (
		path: string,
		init?: { body: unknown; method: string },
	) => {
		const response = await fetch(`http://localhost:${server.asPort}${path}`, {
			...(init ? { body: JSON.stringify(init.body), method: init.method } : {}),
			headers: { "Content-Type": "application/json" },
		});
		assert.ok(response.ok, `${path}: ${response.status}`);
		return response.json() as Promise<unknown>;
	};
	const tickAll = () => {
		for (const tick of [...ticks]) tick();
	};
	await api("/connectors", {
		body: manifestOf(connector, posture),
		method: "POST",
	});
	return {
		answered,
		asked,
		/** Turns the daily schedule on, which starts the first run, and waits for that run. */
		async connect() {
			await api(`/_ref/connectors/${connector}/schedule`, {
				body: {
					enabled: true,
					interval_seconds: DAY / 1000,
					jitter_seconds: 0,
				},
				method: "PUT",
			});
			await until("the first run", () => settledRuns() === 1);
		},
		/** Lets `ms` pass and then `times` runs start and end, one source interval apart, each by a scheduler tick and after `tries` tries. */
		async runsAfter(ms: number, times = 1, tries = 1) {
			for (let n = 0; n < times; n += 1) {
				t.mock.timers.tick(n === 0 ? ms : PAUSE);
				const target = settledRuns() + tries;
				await until("the next run", () => settledRuns() >= target, tickAll);
			}
		},
		/** Lets `ms` pass with scheduler ticks all along, and expects no run to start. */
		async quietFor(ms: number, step = PAUSE) {
			const before = count("");
			for (let passed = 0; passed < ms; passed += step) {
				t.mock.timers.tick(step);
				for (let n = 0; n < 5; n += 1) {
					tickAll();
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
			}
			assert.equal(count(""), before, "no run started");
		},
		async page() {
			const body = (await api("/_ref/connectors?limit=100")) as {
				data: { connector_id: string; history_import?: { state: string } }[];
			};
			return (
				body.data.find((source) => source.connector_id === connector)
					?.history_import?.state ?? null
			);
		},
		reads: standIn.reads,
		/** What each run stored about the history it left, oldest first; null for a run that left none. */
		told: () =>
			(
				getDb()
					.prepare(
						"SELECT facts_json FROM run_history WHERE connector_id = ? ORDER BY id",
					)
					.all(connector) as { facts_json: string }[]
			).map(
				(row) =>
					(JSON.parse(row.facts_json) as { history_continuation?: unknown })
						.history_continuation ?? null,
			),
		async restart() {
			await close();
			// What the run controller keeps in memory would outlive the server here, but not a real restart.
			__resetControllerInteractionStateForTests();
			ticks.clear();
			server = await open();
		},
		tick: tickAll,
		saved: () =>
			(
				getDb()
					.prepare(
						"SELECT record_key FROM records WHERE stream = 'items' ORDER BY record_key",
					)
					.all() as { record_key: string }[]
			).length,
	};
}

const part = (n: number) =>
	Array.from({ length: PER_RUN }, (_, i) => n * PER_RUN + i);

test("a long history is imported over several runs by itself, with nothing read twice or skipped", async (t) => {
	const source = await install(t, "long-history", {});
	await source.connect();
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

test("a part that takes DataConnect down with it is not started early again after the second time, until one run is good", async (t) => {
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
	t.mock.timers.tick(PAUSE);
	await goesDown(2);
	await source.quietFor(PAUSE - MIN, PAUSE - MIN);
	t.mock.timers.tick(MIN);
	await goesDown(3);
	await source.quietFor(6 * PAUSE);
	assert.equal(await source.page(), "continuing");

	t.mock.timers.tick(DAY);
	await goesDown(4);
	// The daily check is still due, so it starts the next run at once.
	await source.runsAfter(MIN);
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

test("a part that DataConnect closed under while it waited for the person is followed by no early part", async (t) => {
	const source = await install(t, "closed-waiting", { 2: "ask-and-hang" }, undefined, {
		managedBrowser: true,
		posture: "otp_likely",
	});
	await source.connect();
	t.mock.timers.tick(PAUSE);
	await until("the request", () => source.asked.length === 1, source.tick);
	await source.restart();
	await source.quietFor(3 * PAUSE);

	await source.runsAfter(DAY);
	await source.runsAfter(PAUSE, 3);
	assert.deepEqual(source.reads(), [0, 1, 1, 2, 3, 4].map(part));
	assert.equal(source.saved(), TOTAL);
});
