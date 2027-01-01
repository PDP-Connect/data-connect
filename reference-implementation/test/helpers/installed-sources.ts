// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Stand-in connector processes with a long made-up history, on the real server: its scheduler, runtime, record store and
// saved positions. Only the clock and the scheduler's interval timer are the test's, so a day passes at once.

import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
	BrowserSurfaceLeaseManager,
	DEFAULT_NEKO_PRIORITY_RANKS,
} from "@opendatalabs/remote-surface/leases";
import { clearCurrentBootEpoch } from "../../lib/spine.ts";
import {
	__resetControllerInteractionStateForTests,
	type ScheduleApi,
} from "../../runtime/controller.ts";
import { closeDb, getDb } from "../../server/db.ts";
import { startServer } from "../../server/index.ts";
import { createPostgresConnectorInstanceCredentialStore, createSqliteConnectorInstanceCredentialStore } from "../../server/stores/connector-instance-credential-store.ts";
import { CREDENTIAL_ENCRYPTION_KEY_ENV } from "../../server/stores/credential-encryption.ts";
import { closePostgresStorage } from "../../server/postgres-storage.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../../server/stores/connector-instance-store.ts";
import { resolveCredentialFreeFixtureRunEnv } from "./credential-free-run-fixture.ts";
import { issueOwnerToken } from "./legacy-upgrade.ts";
import { withFixtureSourceDeclaration } from "./fixture-source-declaration.ts";

export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const PAUSE = 30 * MIN;
export const TOTAL = 50;
export const PER_RUN = 10;

/** A source that cannot run without a saved key. */
const SAVED_KEY_SETUP = {
	setup: {
		credential_capture: {
			fields: [
				{
					env: ["STAND_IN_KEY"],
					label: "Key",
					name: "secret",
					required: true,
					secret: true,
					type: "password",
				},
			],
			kind: "api_key",
			label: "Key",
		},
		modality: "static_secret",
	},
};

export const manifestOf = (
	connector: string,
	posture: string,
	savedKey = false,
	browser = false,
	mode = "automatic",
	interactive: boolean | "manual_action" = true,
) =>
	withFixtureSourceDeclaration(
		{
			capabilities: {
				human_interaction: interactive === "manual_action" ? [interactive] : interactive ? ["otp"] : [],
				refresh_policy: {
					background_safe: mode === "automatic",
					bot_detection_sensitivity: "low",
					interaction_posture: posture,
					maximum_staleness_seconds: 7 * 86_400,
					minimum_interval_seconds: PAUSE / 1000,
					rate_limit_sensitivity: "low",
					rationale: "Made-up source with a long history.",
					recommended_interval_seconds: DAY / 1000,
					recommended_mode: mode,
				},
			},
			connector_id: connector,
			display_name: "Long history",
			manifest_uri: `https://registry.pdpp.dev/connectors/${connector}`,
			protocol_version: "0.1.0",
			runtime_requirements: { bindings: { network: { required: true }, ...(browser ? { browser: { required: true } } : {}) } },
			...(savedKey ? SAVED_KEY_SETUP : {}),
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

/** A connection as a person adds it in the app. Its id is not the one that a connector without a named account gets. */
export const connectionOf = (connector: string) => `cin_added_${connector.replaceAll("-", "_")}`;

/** What the stand-in does in its n-th run (from 1); it reads its next part when the run is not named. */
export type Turn =
	| "ask-and-hang"
	| "ask-and-stop"
	| "ask-code"
	| "ask-to-sign-in"
	| "ask-elsewhere"
	| "ask-elsewhere-and-hang"
	| "crash"
	| "extras-failed"
	| "sign-in-failed"
	| "fail"
	| "fail-stretch"
	| "fail-when-freed"
	| "hang"
	| "note-rest"
	| "note-rest-and-say-so"
	| "repeat"
	| "slow-down"
	| "stuck"
	| "tell"
	| "tell-and-hang";

/**
 * Reads PER_RUN items from its saved position, newest first, saves the position, and says so when more is left.
 * `hang`: sends its records and then nothing. `fail-stretch`: could not read the last item, and reports that.
 * `extras-failed`: reads its part, and ends as failed because it could not read its other stream.
 * `stuck`: says there is more without getting further. `crash`: exits before it did anything.
 * `fail`: reports a failure that trying again at once cannot help, so one sync is one failure.
 * `fail-when-freed`: hangs, and then fails like `fail`.
 * `note-rest`: saves its place past the whole list and notes every item it did not open as a DETAIL_GAP; a later run opens
 * the noted ones. `note-rest-and-say-so`: also says that there is more, as long as something is noted.
 * `slow-down`: reads its part, and says the source limited how fast it could read another stream.
 * `ask-and-stop`: the connector reports failure when it receives no code.
 * `ask-and-hang`, `ask-elsewhere-and-hang`: asks for a code or an approval in another app, and nobody gives it. `ask-code`: asks for a code, and reads its part whatever the
 * answer. `ask-elsewhere`: asks for an approval in another app, sees it given, and reads its part. `tell`: says it is
 * waiting for the source, which needs nobody; `tell-and-hang`: and goes on waiting.
 */
function writeStandIn(
	dir: string,
	connector: string,
	turns: Record<number, Turn>,
	always?: Turn,
	itemCount = TOTAL,
){
	const readsPath = join(dir, `${connector}.jsonl`);
	const hungPath = join(dir, `${connector}.hangs`);
	mkdirSync(hungPath, { recursive: true });
	const path = join(dir, `${connector}.mjs`);
	writeFileSync(
		path,
		`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const reads = ${JSON.stringify(readsPath)};
const endsAt = reads + ".deadlines";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let answered;
const markOf = (nth) => ${JSON.stringify(hungPath)} + "/" + nth;
// Hangs until the test takes this run's mark away, and then ends by itself: nothing here signals a process by its number.
const hang = (nth) => setInterval(() => existsSync(markOf(nth)) || process.exit(1), 20);
const noteRest = (start, turn) => {
  const key = (n) => "item-" + n;
  const noted = start.detail_gaps ?? [];
  const first = !start.state?.items;
  const owed = first
    ? Array.from({ length: ${itemCount} }, (_, n) => n)
    : noted.map((gap) => gap.detail_locator.n).sort((a, b) => a - b);
  const read = owed.slice(0, ${PER_RUN});
  const rest = owed.slice(${PER_RUN});
  appendFileSync(reads, JSON.stringify(read) + "\\n");
  for (const n of read) {
    send({ type: "RECORD", stream: "items", key: key(n), data: { id: key(n) }, emitted_at: "2026-01-01T00:00:00.000Z" });
    const gap = noted.find((one) => one.detail_locator.n === n);
    if (gap) send({ type: "DETAIL_GAP_RECOVERED", reference_only: true, gap_id: gap.gap_id, stream: "items", record_key: key(n) });
  }
  if (first) {
    for (const n of rest) {
      send({ type: "DETAIL_GAP", reference_only: true, stream: "items", record_key: key(n), status: "pending", reason: "retry_exhausted", retryable: true, detail_locator: { kind: "item", n } });
    }
    send({ type: "DETAIL_COVERAGE", reference_only: true, stream: "items", state_stream: "items", required_keys: owed.map(key), hydrated_keys: read.map(key), gap_keys: rest.map(key), considered: owed.length, covered: read.length });
  }
  send({ type: "STATE", stream: "items", cursor: { newest: 0, recorded_at: Date.now() } });
  if (turn === "note-rest-and-say-so" && rest.length > 0 && !start.recovery_only) {
    send({
      type: "SKIP_RESULT", stream: "items", reason: "details_deferred", message: "The rest comes next time.",
      recovery_hint: { action: "retry_by_runtime", retryable: true },
      continuation: { boundary: "details", considered: read.length, covered: read.length, slice_start: 0, slice_end: read.length, owner: "runtime", remaining: true },
    });
  }
  send({ type: "DONE", status: "succeeded", records_emitted: read.length });
  process.exit(0);
};
createInterface({ input: process.stdin }).on("line", async (line) => {
  const start = JSON.parse(line);
  if (start.type === "INTERACTION_RESPONSE") return answered(start);
  if (start.type !== "START") return;
  appendFileSync(endsAt, JSON.stringify(process.env.PDPP_RUN_ENDS_AT ?? null) + "\\n");
  const nth = existsSync(reads) ? readFileSync(reads, "utf8").trim().split("\\n").length + 1 : 1;
  const turn = ${JSON.stringify(turns)}[nth] ?? ${JSON.stringify(always ?? null)};
  if (turn?.startsWith("note-rest")) return noteRest(start, turn);
  const from = start.state?.items?.next ?? 0;
  const to = Math.min(${itemCount}, from + ${PER_RUN});
  const read = Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
  if (turn === "fail-stretch") read.pop();
  if (turn === "crash" || turn === "fail" || turn === "fail-when-freed" || turn === "sign-in-failed") read.length = 0;
  // Before anything the test can see: it may take the mark away as soon as it sees this run.
  if (turn?.endsWith("hang") || turn === "fail-when-freed") writeFileSync(markOf(nth), "");
  appendFileSync(reads, JSON.stringify(read) + "\\n");
  if (turn === "crash") process.exit(1);
  if (turn === "sign-in-failed") {
    send({ type: "DONE", status: "failed", records_emitted: 0, error: { code: "authentication_error", message: "Sign in again.", retryable: false } });
    process.exit(1);
  }
  while (turn === "fail-when-freed" && existsSync(markOf(nth))) await new Promise((resolve) => setTimeout(resolve, 20));
  if (turn === "fail" || turn === "fail-when-freed") {
    send({ type: "DONE", status: "failed", records_emitted: 0, error: { code: "stand_in_failed", message: "The stand-in failed.", retryable: false } });
    process.exit(1);
  }
  if (turn === "ask-and-stop") {
    send({ type: "INTERACTION", kind: "otp", request_id: "unanswered", message: "Enter the code.", timeout_seconds: 60 });
    const answer = await new Promise((resolve) => { answered = resolve; });
    if (answer.status === "timeout") {
      send({ type: "DONE", status: "failed", records_emitted: 0, error: { code: "stand_in_failed", message: "No code.", retryable: false } });
      process.exit(1);
    }
  }
  if (turn === "ask-and-hang") {
    hang(nth).unref();
    send({ type: "INTERACTION", kind: "otp", request_id: "unanswered", message: "Enter the code." });
    return;
  }
  if (turn === "ask-to-sign-in") {
    send({ type: "INTERACTION", kind: "manual_action", request_id: "sign-in-" + nth, message: "Sign in to continue." });
    await new Promise((resolve) => { answered = resolve; });
  }
  if (turn === "ask-code") {
    send({ type: "INTERACTION", kind: "otp", request_id: "code-" + nth, message: "Enter the code." });
    await new Promise((resolve) => { answered = resolve; });
  }
  if (turn?.startsWith("ask-elsewhere") || turn?.startsWith("tell")) {
    const id = "assist-" + nth;
    send({ type: "ASSISTANCE", assistance_request_id: id, message: "Waiting.", progress_posture: "blocked", response_contract: "none", owner_action: turn.startsWith("tell") ? "none" : "act_elsewhere" });
    if (turn.endsWith("-and-hang")) return void hang(nth);
    send({ type: "ASSISTANCE_STATUS", assistance_request_id: id, status: "resolved" });
  }
  for (const n of turn === "repeat" ? read.map((item) => item - from) : read) {
    send({ type: "RECORD", stream: "items", key: "item-" + n, data: { id: "item-" + n }, emitted_at: "2026-01-01T00:00:00.000Z" });
  }
  if (turn === "hang") return void hang(nth);
  send({ type: "STATE", stream: "items", cursor: { next: turn === "stuck" ? from : to } });
  if (turn === "fail-stretch") {
    send({ type: "SKIP_RESULT", stream: "items", reason: "page_unreadable", message: "One item could not be read.", recovery_hint: { action: "retry_by_runtime", retryable: true } });
  } else if (to < ${itemCount}) {
    send({
      type: "SKIP_RESULT", stream: "items", reason: "messages_deferred", message: "The rest comes next time.",
      recovery_hint: { action: "retry_by_runtime", retryable: true },
      continuation: { boundary: "items", considered: read.length, covered: read.length, slice_start: 0, slice_end: read.length, owner: "runtime", remaining: true },
    });
  }
  if (turn === "slow-down") {
    send({ type: "SKIP_RESULT", stream: "extras", reason: "stand_in_rate_limited", message: "The source asked for a slower pace.", recovery_hint: { action: "retry_by_runtime", retryable: true } });
  }
  if (turn === "extras-failed") {
    send({ type: "SKIP_RESULT", stream: "extras", reason: "stream_collection_failed", message: "The other stream could not be read." });
    send({ type: "DONE", status: "failed", records_emitted: read.length, error: { code: "stream_collection_failed", message: "One stream failed.", retryable: false } });
    process.exit(1);
  }
  send({ type: "DONE", status: "succeeded", records_emitted: read.length });
  process.exit(0);
});
`,
		"utf8",
	);
	/** Whole lines only: the stand-in may be writing one. */
	const readLines = () =>
		existsSync(readsPath)
			? readFileSync(readsPath, "utf8").split("\n").slice(0, -1)
			: [];
	// Closing DataConnect in this test leaves the test process, and so the connector process, alive.
	const endHung = () => {
		for (const nth of readdirSync(hungPath)) rmSync(join(hungPath, nth));
	};
	return {
		endHung,
		endsAt: () => readFileSync(`${readsPath}.deadlines`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string | null),
		path,
		reads: () => readLines().map((line) => JSON.parse(line) as number[]),
	};
}

export async function until(
	what: string,
	done: () => boolean | Promise<boolean>,
	meanwhile: () => void = () => undefined,
): Promise<void> {
	// The end of a run is a row the runtime writes when the connector process is gone; there is no event to await.
	const deadline = performance.now() + 60_000;
	while (!(await done())) {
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
	const profile = `${connector}:${connectionOf(connector)}`;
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

/**
 * The sources of the tests in this process. A restart here leaves the old server's syncs alive, and they report their end
 * when their test ends, into whatever store is open then. A name used once keeps that out of the next test.
 */
const usedNames = new Set<string>();

/**
 * One install of DataConnect whose clock and scheduler ticks belong to the test. `restart` closes and opens it again.
 * Its sources are read by stand-ins, and each answers `source(connector)` for itself.
 */
export async function installSources(
	t: TestContext,
	sources: Record<
		string,
		{ always?: Turn | undefined; turns?: Record<number, Turn> }
	>,
	{ appBrowser = false, managedBrowser = false, mode = "automatic", databaseUrl = "", draftSetup = null as "browser_enrollment" | "setup" | null, interactive = true as boolean | "manual_action", itemCount = TOTAL, posture = "none", savedKey = false } = {},
) {
	if (savedKey) {
		process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "synthetic-key-for-this-test-only";
		t.after(() => {
			delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
		});
	}
	for (const connector of Object.keys(sources)) {
		assert.ok(!usedNames.has(connector), `${connector} is a source of an earlier test in this file: its cut syncs would end in this one`);
		usedNames.add(connector);
	}
	t.mock.timers.enable({
		apis: ["Date"],
		now: Date.parse("2026-06-01T08:00:00.000Z"),
	});
	// Its own runs only, and no ticks that started nothing: the connector process a test cut short reports its end when it is killed, into whatever is open then.
	const count = (connector: string, where = "") =>
		(
			getDb()
				.prepare(
					`SELECT COUNT(*) AS n FROM run_history WHERE connector_id = ? AND status <> 'skipped' ${where}`,
				)
				.get(connector) as { n: number }
		).n;
	const dir = mkdtempSync(join(tmpdir(), "pdpp-history-import-"));
	const standIns = new Map(
		Object.entries(sources).map(([connector, { always, turns }]) => [
			connector,
			writeStandIn(dir, connector, turns ?? {}, always, itemCount),
		]),
	);
	/** Every time DataConnect looked up where to send a person a notice. */
	let pushes = 0;
	const deadlines = new Map<() => void, number>();
	const ticks = new Set<() => void>();
	/** The codes a person was asked for: the controller keeps these open for an answer. */
	const asked: string[] = [];
	const answered: string[] = [];
	let closes = 0;
	const open = (nth = closes) =>
		startServer({
			asPort: 0,
			...(databaseUrl ? { storageBackend: "postgres" as const, databaseUrl } : {}),
			...(mode === "manual" ? {
				interactionTimeoutTimers: {
					setTimeout(callback: () => void, ms: number) { deadlines.set(callback, ms); return callback; },
					clearTimeout(timer: unknown) { deadlines.delete(timer as () => void); },
				},
			} : {}),
			...(managedBrowser
				? managedBrowserFor(
						Object.keys(sources)[0] as string,
						() => closes > nth,
					)
				: {}),
			// The browser that the desktop app starts, which the caller plays through the environment.
			...(appBrowser
				? {
						browserSurfaceReadinessProbe: {
							probe: () => Promise.resolve({ ok: true, pageTargetCount: 1 } as const),
						},
					}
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
			connectorPathResolver: (connector: string) =>
				standIns.get(connector)?.path ?? null,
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
			webPushConfig: {
				enabled: true,
				privateKey: "k",
				publicKey: "p",
				subject: "mailto:test@example.invalid",
				unavailableReason: null,
			},
			webPushSubscriptionStore: {
				listActiveRaw: () => {
					pushes += 1;
					return [];
				},
			} as never,
		});
	type Server = Awaited<ReturnType<typeof open>>;
	let server: Server = await open();
	const close = async () => {
		closes += 1;
		server.schedulerManager?.stop?.();
		server.controller?.stopHistoryContinuations();
		for (const http of [server.asServer, server.rsServer]) {
			http.closeAllConnections?.();
			await new Promise<void>((resolve) => http.close(() => resolve()));
		}
		if (databaseUrl) await closePostgresStorage();
		closeDb();
	};
	t.after(async () => {
		const endAll = () => {
			for (const standIn of standIns.values()) standIn.endHung();
		};
		endAll();
		await close();
		endAll();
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
	for (const connector of standIns.keys()) {
		await api("/connectors", {
			body: manifestOf(connector, posture, savedKey, appBrowser || draftSetup === "browser_enrollment", mode, interactive),
			method: "POST",
		});
		const at = new Date().toISOString();
		await (databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore()).upsert({
			connectorId: connector,
			connectorInstanceId: connectionOf(connector),
			createdAt: at,
			displayName: "Long history",
			ownerSubjectId: "owner_local",
			sourceBinding: draftSetup === "browser_enrollment"
				? { kind: "browser_enrollment_shell", connector_id: connector, enrollment_expires_at: new Date(Date.now() + DAY).toISOString() }
				: { kind: "account" },
			sourceBindingKey: "added",
			sourceKind: "account",
			status: draftSetup ? "draft" : "active",
			updatedAt: at,
		});
	}

	function source(connector: string) {
		const standIn = standIns.get(connector);
		assert.ok(standIn);
		const connection = connectionOf(connector);
		const settledRuns = () => count(connector, "AND status <> 'running'");
		const schedule = (enabled: boolean) =>
			api(`/_ref/connections/${connection}/schedule`, {
				body: { enabled, interval_seconds: DAY / 1000, jitter_seconds: 0 },
				method: "PUT",
			});
		const onPage = async () => {
			const body = (await api("/_ref/connectors?limit=100")) as {
				data: {
					connector_id: string;
					history_import?: { state: string; continuing_after_sync_now?: true };
					schedule: ScheduleApi;
				}[];
			};
			return body.data.find((row) => row.connector_id === connector);
		};
		return {
			/** Turns the daily schedule on, which starts the first run, and waits for that run. */
			async connect() {
				await schedule(true);
				await until("the first run", () => settledRuns() === 1);
			},
			/** Ends the connector process of a run that hangs, as a crash of the connector alone. */
			endHung: standIn.endHung,
			async page() {
				return (await onPage())?.history_import?.state ?? null;
			},
			/** Turns the schedule off and on. */
			pause: () => schedule(false),
			resume: () => schedule(true),
			async agentToggle(on: boolean) {
				const token = await issueOwnerToken(`http://localhost:${server.asPort}`);
				const path = `/v1/owner/connections/${connection}/schedule/${on ? "resume" : "pause"}`;
				const response = await fetch(`http://localhost:${server.rsPort}${path}`, {
					method: "POST", headers: { Authorization: `Bearer ${token}` },
				});
				await response.text();
				return response.status;
			},
			/** What the person reads the source's schedule from. */
			async schedule() {
				const found = (await onPage())?.schedule;
				assert.ok(found);
				return found;
			},
			reads: standIn.reads,
			endsAt: standIn.endsAt,
			async promisesNextPart() {
				return (await onPage())?.history_import?.continuing_after_sync_now === true;
			},
			pauseSource: () => api(`/_ref/connections/${connection}/pause`, { body: {}, method: "POST" }),
			stopRun: (runId: string) => api(`/_ref/runs/${runId}/cancel`, { body: {}, method: "POST" }),
			/** A newer version of its connector opens no browser. */
			opensNoBrowser: () => api("/connectors", { body: { ...manifestOf(connector, posture, savedKey), version: "1.1.0" }, method: "POST" }),
			pauseByPolicy: () => api("/connectors", {
				body: { ...manifestOf(connector, posture, savedKey, appBrowser, "paused"), version: "1.1.0" },
				method: "POST",
			}),
			/** Saves a key, also in place of one that is no longer good. */
			saveKey: (kind = "api_key", secret = "synthetic-key") =>
				(databaseUrl ? createPostgresConnectorInstanceCredentialStore() : createSqliteConnectorInstanceCredentialStore()).capture({
					connectorInstanceId: connection,
					credentialKind: kind,
					now: new Date().toISOString(),
					ownerSubjectId: "owner_local",
					secret,
				}),
			/** The saved key stops being good while nothing is syncing. */
			loseKey: async (how: "refused" | "revoked") => {
				const at = new Date().toISOString();
				const store = createSqliteConnectorInstanceCredentialStore();
				return how === "revoked"
					? await store.revoke({ connectorInstanceId: connection, now: at })
					: await store.markRejected({
							connectorInstanceId: connection,
							fingerprint: (await store.getMetadata(connection))?.fingerprint ?? null,
							reason: "credential_rejected",
							rejectedAt: at,
						});
			},
			/** A person starts a sync. */
			sync: async () =>
				await api(`/_ref/connections/${connection}/run`, {
					body: draftSetup ? { run_admission: draftSetup } : {}, method: "POST",
				}) as { run_id: string },
			async syncWithOwnerKey() {
				const token = await issueOwnerToken(`http://localhost:${server.asPort}`);
				const response = await fetch(`http://localhost:${server.rsPort}/v1/owner/connections/${connection}/run`, {
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
					method: "POST",
					body: JSON.stringify({ continueHistory: false }),
				});
				const started = await response.json() as { run_id: string };
				assert.equal(response.status, 202, JSON.stringify(started));
				return started;
			},
			status: async () => (await (databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore()).get(connection))?.status,
			skipEvents: () => (getDb().prepare(
				"SELECT data_json FROM spine_events WHERE event_type = 'run.stream_skipped' AND actor_id = ? ORDER BY rowid",
			).all(connector) as { data_json: string }[]).map(({ data_json }) => JSON.parse(data_json)),
			gapsColumn: () => (getDb().prepare(
				"SELECT known_gaps_json FROM run_history WHERE connector_id = ? ORDER BY id LIMIT 1",
			).get(connector) as { known_gaps_json: string }).known_gaps_json,
			waitForRun: (runId: string) => server.controller?.awaitRun(runId),
			drainRuns: () => server.controller?.drainActiveRuns(50),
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
				const before = standIn.reads().length;
				const rows = databaseUrl ? null : count(connector);
				for (let passed = 0; passed < ms; passed += step) {
					t.mock.timers.tick(step);
					for (let n = 0; n < 5; n += 1) {
						tickAll();
						await new Promise((resolve) => setTimeout(resolve, 20));
					}
				}
				assert.equal(standIn.reads().length, before, "no connector started");
				if (rows !== null) assert.equal(count(connector), rows, "no run started");
			},
			/** How many requests and notes its connector sent without waiting for an answer. */
			assistance: () =>
				(
					getDb()
						.prepare(
							"SELECT COUNT(*) AS n FROM spine_events WHERE event_type = 'run.assistance_requested' AND data_json LIKE ?",
						)
						.get(`%${connector}%`) as { n: number }
				).n,
			/** How each run ended, oldest first. */
			runs: () =>
				(
					getDb()
						.prepare(
							"SELECT status FROM run_history WHERE connector_id = ? ORDER BY id",
						)
						.all(connector) as { status: string }[]
				).map((row) => row.status),
			/** How often the scheduler wrote an entry that starts with `text`. */
			noted: (text: string) =>
				(
					getDb()
						.prepare(
							"SELECT COUNT(*) AS n FROM run_history WHERE connector_id = ? AND instr(error, ?) = 1",
						)
						.get(connector, text) as { n: number }
				).n,
			settledRuns,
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
		};
	}

	return {
		answered,
		asked,
		pushes: () => pushes,
		expireQuestion() {
			assert.deepEqual([...deadlines.values()], [MIN]);
			t.mock.timers.tick(MIN);
			for (const expire of [...deadlines.keys()]) expire();
		},
		/** Without `closing`, DataConnect goes down under its runs; with it, somebody closed it. */
		async restart({ closing }: { closing?: () => Promise<void> } = {}) {
			await closing?.();
			await close();
			// What the server keeps in memory would outlive it here, but not a real restart.
			__resetControllerInteractionStateForTests();
			clearCurrentBootEpoch();
			ticks.clear();
			server = await open();
		},
		saved: () =>
			(
				getDb()
					.prepare(
						"SELECT record_key FROM records WHERE stream = 'items' ORDER BY record_key",
					)
					.all() as { record_key: string }[]
			).length,
		source,
		tick: tickAll,
	};
}

/** An install with one source. */
export async function install(
	t: TestContext,
	connector: string,
	turns: Record<number, Turn>,
	always?: Turn,
	options?: Parameters<typeof installSources>[2],
) {
	const installed = await installSources(
		t,
		{ [connector]: { always, turns } },
		options,
	);
	return { ...installed, ...installed.source(connector) };
}
