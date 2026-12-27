// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { inspect } from "node:util";
import test from "node:test";

import {
	BrowserSurfaceLeaseManager,
	DEFAULT_NEKO_PRIORITY_RANKS,
	type EnsureBrowserSurfaceRequest,
	type StopBrowserSurfaceRequest,
} from "@opendatalabs/remote-surface/leases";
import { parseNekoBrowserSurfaceRuntimeConfig } from "../runtime/browser-surface-leases.ts";
import {
	createHostBrowserSurfaceAllocator,
	type HostBrowserSurfaceAllocator,
	HostBrowserSurfaceAllocatorError,
} from "../runtime/host-browser-surface-allocator.ts";
import { createBrowserProfilePurger } from "../server/browser-profile-purge.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";

interface MockResponse {
	readonly json: () => Promise<unknown>;
	readonly ok: boolean;
	readonly status: number;
}

interface MockRequest {
	readonly body?: string;
	readonly headers?: Record<string, string>;
	readonly method?: string;
	readonly url: string;
}

function createMockHostEndpoint(response: MockResponse): {
	readonly calls: MockRequest[];
	readonly fetchImpl: typeof fetch;
} {
	const calls: MockRequest[] = [];
	const fetchImpl = (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<MockResponse> => {
		calls.push({
			...(init?.body === undefined ? {} : { body: String(init.body) }),
			...(init?.headers === undefined
				? {}
				: { headers: init.headers as Record<string, string> }),
			...(init?.method === undefined ? {} : { method: init.method }),
			url: String(input),
		});
		return Promise.resolve(response);
	};
	return { calls, fetchImpl: fetchImpl as typeof fetch };
}

function dynamicManager(): BrowserSurfaceLeaseManager {
	return new BrowserSurfaceLeaseManager({
		config: {
			defaultPriorityClass: "background",
			idleTtlMs: 300_000,
			leaseWaitTimeoutMs: 60_000,
			managedConnectors: new Set(["chase"]),
			priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
			surfaceCap: 1,
			surfaceMode: "dynamic",
		},
		makeLeaseId: () => "lease_1",
		makeSurfaceId: () => "surface_1",
		nextFencingToken: () => 1,
		now: () => new Date("2026-09-16T16:00:00.000Z"),
	});
}

function hostAllocator(fetchImpl: typeof fetch): HostBrowserSurfaceAllocator {
	return createHostBrowserSurfaceAllocator({
		endpoint: "http://127.0.0.1:9916/agent",
		fetchImpl,
		headless: false,
		now: () => new Date("2026-09-16T16:00:00.000Z"),
		token: "shared-secret",
	});
}

test("an endpoint with another scheme is refused by naming the scheme, never the address or its credentials", () => {
	let refusal: unknown;
	try {
		createHostBrowserSurfaceAllocator({
			endpoint: "ftp://operator:hunter2@files.internal.example:2121/agent",
			headless: false,
			token: "shared-secret",
		});
	} catch (error) {
		refusal = error;
	}
	assert.ok(refusal instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(refusal.code, "host_browser_surface_invalid_config");
	assert.match(refusal.message, /http\(s\) URL/);
	assert.match(refusal.message, /ftp/);
	const visible = `${refusal.message} ${String(refusal.cause)} ${JSON.stringify(refusal.cause)}`;
	assert.doesNotMatch(visible, /operator|hunter2|files\.internal|2121/);
});

const SENTINEL_USERINFO = "SENTINEL-USERINFO-7f3a";
const SENTINEL_HOST = "sentinel-host-7f3a.internal.example";
const SENTINEL_CAUSE = "SENTINEL-CAUSE-7f3a";

/** Everything a log line, a serializer or a debugger could show about an error and its causes. */
function everythingShownAbout(error: unknown): string {
	const parts: string[] = [String(error), inspect(error, { depth: null, showHidden: true })];
	for (let current: unknown = error, depth = 0; current && depth < 10; depth++) {
		if (current instanceof Error) {
			parts.push(current.message, current.stack ?? "", JSON.stringify(current, Object.getOwnPropertyNames(current)));
			current = (current as { cause?: unknown }).cause;
		} else {
			parts.push(String(current));
			break;
		}
	}
	return parts.join("\n");
}

function sentinelEndpointAllocator(fetchImpl: typeof fetch): HostBrowserSurfaceAllocator {
	return createHostBrowserSurfaceAllocator({
		endpoint: `http://operator:${SENTINEL_USERINFO}@${SENTINEL_HOST}:9916/agent`,
		fetchImpl,
		headless: false,
		now: () => new Date("2026-09-16T16:00:00.000Z"),
		requestTimeoutMs: 50,
		token: "shared-secret",
	});
}

const sentinelRequest: EnsureBrowserSurfaceRequest = {
	connectorId: "chase",
	profileKey: "chase:cin_chase",
	surfaceSubjectId: "cin_chase",
	surfaceId: "surface_1",
};

for (const [label, fetchImpl, code] of [
	[
		"an unreachable host",
		(async () => {
			throw new TypeError(`fetch failed for ${SENTINEL_HOST}`, {
				cause: Object.assign(new Error(`connect ECONNREFUSED ${SENTINEL_HOST} ${SENTINEL_CAUSE}`), { code: "ECONNREFUSED" }),
			});
		}) as typeof fetch,
		"host_browser_surface_unreachable",
	],
	[
		"a stalled host",
		((_url: unknown, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new Error(`aborted ${SENTINEL_HOST} ${SENTINEL_CAUSE}`)),
				);
			})) as typeof fetch,
		"host_browser_surface_timeout",
	],
	[
		"an answer that is not JSON",
		(async () =>
			({
				json: async () => {
					throw new SyntaxError(`Unexpected token ${SENTINEL_CAUSE} in JSON at ${SENTINEL_HOST}`);
				},
				ok: true,
				status: 200,
			}) as unknown as Response) as typeof fetch,
		"host_browser_surface_malformed_response",
	],
	[
		"an HTTP error without a body",
		(async () =>
			({
				json: async () => {
					throw new SyntaxError(SENTINEL_CAUSE);
				},
				ok: false,
				status: 500,
			}) as unknown as Response) as typeof fetch,
		"host_browser_surface_http_error",
	],
] as const) {
	test(`a failed host request (${label}) shows no address, credentials or raw cause`, async () => {
		const allocator = sentinelEndpointAllocator(fetchImpl);
		allocator.bindRunToSurface({ runId: "run-sentinel", surfaceId: "surface_1" });
		let refusal: unknown;
		try {
			await allocator.ensureSurface(sentinelRequest);
		} catch (error) {
			refusal = error;
		}
		const recorded = allocator.lastStartFailure("run-sentinel");
		assert.equal(recorded?.code, code);
		if (code !== "host_browser_surface_unreachable") {
			// No usable answer, or an error that is not the host's own recognised refusal, from a host that
			// may have accepted the lease is reported as a surface that is still starting; the failure is
			// recorded, not thrown.
			assert.equal(refusal, undefined);
		} else {
			assert.ok(refusal instanceof HostBrowserSurfaceAllocatorError, "the request failed with the allocator's own error");
			assert.equal(refusal.code, code);
			assert.equal((refusal as { cause?: unknown }).cause, undefined, "no raw cause is kept");
			assert.match(refusal.message, /host browser surface (POST|DELETE)/);
		}
		const shown = `${everythingShownAbout(refusal)}\n${JSON.stringify(recorded)}`;
		for (const sentinel of [SENTINEL_USERINFO, SENTINEL_HOST, SENTINEL_CAUSE]) {
			assert.ok(!shown.includes(sentinel), `${sentinel} appears in what the failure shows`);
		}
	});
}

test("an endpoint that is not a URL is refused without echoing what was given", () => {
	let refusal: unknown;
	try {
		createHostBrowserSurfaceAllocator({ endpoint: "//operator:hunter2@files.internal.example", headless: false, token: "shared-secret" });
	} catch (error) {
		refusal = error;
	}
	assert.ok(refusal instanceof HostBrowserSurfaceAllocatorError);
	assert.match(refusal.message, /http\(s\) URL/);
	const cause = refusal.cause as { input?: unknown } | undefined;
	assert.doesNotMatch(`${refusal.message} ${String(cause)} ${String(cause?.input)}`, /hunter2/);
});

test("host mode refuses to boot without its bearer token", () => {
	assert.throws(
		() =>
			parseNekoBrowserSurfaceRuntimeConfig({
				PDPP_BROWSER_SURFACE_HOST_ENDPOINT: "http://127.0.0.1:9916/agent",
				PDPP_BROWSER_SURFACE_MODE: "host",
			}),
		/PDPP_BROWSER_SURFACE_HOST_TOKEN is required when PDPP_BROWSER_SURFACE_MODE=host/,
	);
});

test("host mode manages connectors by manifest browser binding with a safe dynamic cap", () => {
	const config = parseNekoBrowserSurfaceRuntimeConfig({
		PDPP_BROWSER_HEADLESS: "1",
		PDPP_BROWSER_SURFACE_HOST_ENDPOINT: "http://127.0.0.1:9916/agent",
		PDPP_BROWSER_SURFACE_HOST_TOKEN: "shared-secret",
		PDPP_BROWSER_SURFACE_MODE: "host",
	});

	assert.equal(config.host?.headless, true);
	assert.equal(config.leaseConfig.surfaceMode, "dynamic");
	assert.equal(config.leaseConfig.surfaceCap, 2);
	assert.equal(config.leaseConfig.managedConnectors, config.manifestManagedConnectors);
	assert.equal(config.leaseConfig.managedConnectors.has("chase"), false);
	config.manifestManagedConnectors?.observe("chase", {
		runtime_requirements: { bindings: { browser: { required: true } } },
	});
	assert.equal(config.leaseConfig.managedConnectors.has("chase"), true);
	config.manifestManagedConnectors?.observe("chase", {
		runtime_requirements: { bindings: { network: { required: true } } },
	});
	assert.equal(config.leaseConfig.managedConnectors.has("chase"), false);
});

test("host lease POST returns the host CDP URL and release DELETE targets host surface_id", async () => {
	const mock = createMockHostEndpoint({
		json: async () => ({
			cdp_url: "http://127.0.0.1:9222/host-cdp",
			surface_id: "host-surface-7",
		}),
		ok: true,
		status: 200,
	});
	const allocator = hostAllocator(mock.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-7", surfaceId: "surface_1" });

	const request: EnsureBrowserSurfaceRequest = {
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		surfaceId: "surface_1",
	};
	const surface = await allocator.ensureSurface(request);

	assert.equal(surface.cdp_url, "http://127.0.0.1:9222/host-cdp");
	assert.equal(surface.stream_base_url, "");
	assert.deepEqual(JSON.parse(mock.calls[0]?.body ?? "{}"), {
		connection_id: "cin_chase",
		connector_id: "chase",
		headless: false,
		run_id: "run-7",
	});
	assert.equal(mock.calls[0]?.headers?.Authorization, "Bearer shared-secret");

	const stopRequest: StopBrowserSurfaceRequest = {
		reason: "operator",
		surfaceId: "surface_1",
	};
	await allocator.stopSurface(stopRequest);
	assert.equal(mock.calls[1]?.method, "DELETE");
	assert.equal(
		mock.calls[1]?.url,
		"http://127.0.0.1:9916/agent/browser-surface/leases/host-surface-7",
	);
});

async function leasedHostAllocator(deleteStatus: number) {
	const calls: MockRequest[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({
			...(init?.method === undefined ? {} : { method: init.method }),
			url: String(input),
		});
		if (init?.method === "POST") {
			return {
				json: async () => ({
					cdp_url: "http://127.0.0.1:9222/host-cdp",
					surface_id: "host-surface-9",
				}),
				ok: true,
				status: 200,
			} as Response;
		}
		return {
			json: async () => ({}),
			ok: deleteStatus >= 200 && deleteStatus < 300,
			status: deleteStatus,
		} as Response;
	}) as typeof fetch;
	const allocator = hostAllocator(fetchImpl);
	allocator.bindRunToSurface({ runId: "run-9", surfaceId: "surface_9" });
	await allocator.ensureSurface({
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		surfaceId: "surface_9",
	});
	return { allocator, calls };
}

test("lease DELETE answered 404 counts as released, so idle cleanup does not retry it forever", async () => {
	const { allocator, calls } = await leasedHostAllocator(404);

	const stopped = await allocator.stopSurface({ reason: "idle_ttl", surfaceId: "surface_9" });

	assert.equal(stopped?.health, "stopping");
	assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
	// The lease is forgotten: a second stop has nothing to release.
	assert.equal(await allocator.stopSurface({ reason: "idle_ttl", surfaceId: "surface_9" }), null);
	assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
});

test("lease DELETE answered 500 still fails and keeps the lease for a later retry", async () => {
	const { allocator, calls } = await leasedHostAllocator(500);

	await assert.rejects(
		allocator.stopSurface({ reason: "idle_ttl", surfaceId: "surface_9" }),
		/HTTP 500/,
	);
	await assert.rejects(
		allocator.stopSurface({ reason: "idle_ttl", surfaceId: "surface_9" }),
		/HTTP 500/,
	);
	assert.equal(calls.filter((call) => call.method === "DELETE").length, 2);
});

/**
 * A host that keeps the lease protocol's contract: one start per run_id, which
 * a repeated POST joins, and a released run whose late start is torn down and
 * refused. Its start completes only when the test calls finishStart.
 */
function createSlowStartHost(): {
	readonly calls: MockRequest[];
	readonly fetchImpl: typeof fetch;
	readonly finishStart: () => Promise<void>;
	readonly heldRunIds: ReadonlySet<string>;
	readonly startedRunIds: readonly string[];
} {
	const calls: MockRequest[] = [];
	const heldRunIds = new Set<string>();
	const releasedRunIds = new Set<string>();
	const startedRunIds: string[] = [];
	const starts = new Map<string, Promise<void>>();
	let finish: () => void = () => undefined;
	const startFinished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const refused = {
		json: async () => ({
			error: "surface_start_failed",
			message: "Run id has already been released",
		}),
		ok: false,
		status: 500,
	} as Response;
	const fetchImpl = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url = String(input);
		calls.push({
			...(init?.body === undefined ? {} : { body: String(init.body) }),
			...(init?.method === undefined ? {} : { method: init.method }),
			url,
		});
		if (init?.method === "DELETE") {
			const runId = decodeURIComponent(
				url.split("/browser-surface/runs/")[1] ?? "",
			);
			releasedRunIds.add(runId);
			heldRunIds.delete(runId);
			return { json: async () => ({}), ok: true, status: 204 } as Response;
		}
		const { run_id: runId } = JSON.parse(String(init?.body)) as {
			run_id: string;
		};
		if (releasedRunIds.has(runId)) {
			return refused;
		}
		let start = starts.get(runId);
		if (!start) {
			startedRunIds.push(runId);
			start = startFinished.then(() => {
				if (!releasedRunIds.has(runId)) {
					heldRunIds.add(runId);
				}
			});
			starts.set(runId, start);
		}
		const joined = start;
		await new Promise<void>((resolve, reject) => {
			init?.signal?.addEventListener("abort", () =>
				reject(new Error("aborted")),
			);
			joined.then(resolve, reject);
		});
		if (releasedRunIds.has(runId)) {
			return refused;
		}
		return {
			json: async () => ({
				cdp_url: "http://127.0.0.1:9222/host-cdp",
				surface_id: `host-surface-${runId}`,
			}),
			ok: true,
			status: 200,
		} as Response;
	}) as typeof fetch;
	return {
		calls,
		fetchImpl,
		finishStart: async () => {
			finish();
			await Promise.all(starts.values());
		},
		heldRunIds,
		startedRunIds,
	};
}

function slowStartAllocator(
	fetchImpl: typeof fetch,
): HostBrowserSurfaceAllocator {
	return createHostBrowserSurfaceAllocator({
		endpoint: "http://127.0.0.1:9916/agent",
		fetchImpl,
		headless: false,
		now: () => new Date("2026-09-16T16:00:00.000Z"),
		requestTimeoutMs: 1,
		token: "shared-secret",
	});
}

test("an unanswered lease POST leaves the surface starting, and asking again adopts the host's one start", async () => {
	const host = createSlowStartHost();
	const allocator = slowStartAllocator(host.fetchImpl);
	const manager = dynamicManager();
	const acquired = manager.acquire({
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		runId: "run-slow",
	});
	allocator.bindRunToSurface({ runId: "run-slow", surfaceId: "surface_1" });

	// Two POSTs time out while the host is still starting the browser.
	for (const _attempt of [1, 2]) {
		const waiting = await manager.ensureStartingSurfaceReady({
			allocator,
			leaseId: acquired.lease.lease_id,
		});
		assert.equal(waiting.lease.status, "starting_surface");
		assert.equal(waiting.surface?.health, "starting");
	}
	await host.finishStart();
	const ready = await manager.ensureStartingSurfaceReady({
		allocator,
		leaseId: acquired.lease.lease_id,
	});

	assert.equal(ready.lease.status, "leased");
	assert.equal(ready.surface?.cdp_url, "http://127.0.0.1:9222/host-cdp");
	assert.deepEqual(host.startedRunIds, ["run-slow"]);
	assert.equal(allocator.lastStartFailure("run-slow"), undefined);
	const postedRunIds = host.calls.map(
		(call) => (JSON.parse(call.body ?? "{}") as { run_id?: string }).run_id,
	);
	assert.deepEqual(postedRunIds, ["run-slow", "run-slow", "run-slow"]);
});

const CHASE_SURFACE_REQUEST: EnsureBrowserSurfaceRequest = {
	connectorId: "chase",
	profileKey: "chase:cin_chase",
	surfaceSubjectId: "cin_chase",
	surfaceId: "surface_1",
};

test("a lease answer whose body stalls after its headers counts as an unanswered start", async () => {
	const mock = createMockHostEndpoint({
		json: () => new Promise<unknown>(() => undefined),
		ok: true,
		status: 200,
	});
	const allocator = slowStartAllocator(mock.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-stalled", surfaceId: "surface_1" });

	const surface = await allocator.ensureSurface(CHASE_SURFACE_REQUEST);

	assert.equal(surface.health, "starting");
	assert.equal(
		allocator.lastStartFailure("run-stalled")?.code,
		"host_browser_surface_timeout",
	);
});

test("overlapping ensures of one surface share one host request, so a ready lease is never downgraded", async () => {
	let answer: () => void = () => undefined;
	const answered = new Promise<void>((resolve) => {
		answer = resolve;
	});
	const calls: string[] = [];
	const fetchImpl = (async (input: string | URL | Request) => {
		calls.push(String(input));
		await answered;
		return {
			json: async () => ({
				cdp_url: "http://127.0.0.1:9222/host-cdp",
				surface_id: "host-surface-shared",
			}),
			ok: true,
			status: 200,
		} as Response;
	}) as typeof fetch;
	const allocator = hostAllocator(fetchImpl);
	allocator.bindRunToSurface({ runId: "run-shared", surfaceId: "surface_1" });

	const first = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	const second = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	answer();
	const [a, b] = await Promise.all([first, second]);

	assert.equal(calls.length, 1);
	assert.equal(a.health, "ready");
	assert.deepEqual(b, a);
	// The binding is consumed once; a later ensure reuses the ready lease.
	assert.deepEqual(await allocator.ensureSurface(CHASE_SURFACE_REQUEST), a);
	assert.equal(calls.length, 1);
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.health, "ready");
});

/**
 * A host whose lease answers wait until the test answers each run by id. A
 * release answers at once and is recorded.
 */
function createGatedHost(): {
	readonly answer: (runId: string) => void;
	readonly deletedRunIds: string[];
	readonly postedRunIds: string[];
	readonly fetchImpl: typeof fetch;
} {
	const gates = new Map<string, () => void>();
	const postedRunIds: string[] = [];
	const deletedRunIds: string[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		if (init?.method === "DELETE") {
			deletedRunIds.push(decodeURIComponent(String(input).split("/browser-surface/runs/")[1] ?? ""));
			return new Response(null, { status: 204 });
		}
		const runId = (JSON.parse(String(init?.body ?? "{}")) as { run_id: string }).run_id;
		postedRunIds.push(runId);
		await new Promise<void>((resolve) => {
			gates.set(runId, resolve);
		});
		return {
			json: async () => ({
				cdp_url: `http://127.0.0.1:9222/${runId}`,
				surface_id: `host-surface-${runId}`,
			}),
			ok: true,
			status: 200,
		} as Response;
	}) as typeof fetch;
	const answer = (runId: string) => {
		const open = gates.get(runId);
		assert.ok(open, `no start is waiting for ${runId}`);
		open();
	};
	return { answer, deletedRunIds, fetchImpl, postedRunIds };
}

/** Let queued promise callbacks run, so a fake fetch reaches its gate. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A host whose DELETE waits until the test completes it; starts answer at once. */
function createDeleteGatedHost() {
	let started!: () => void;
	let complete!: () => void;
	const deleteStarted = new Promise<void>((resolve) => {
		started = resolve;
	});
	const deleteCompleted = new Promise<void>((resolve) => {
		complete = resolve;
	});
	const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
		if (init?.method === "DELETE") {
			started();
			await deleteCompleted;
			return new Response(null, { status: 204 });
		}
		const { run_id } = JSON.parse(String(init?.body));
		return Response.json({ cdp_url: `http://127.0.0.1:9222/${run_id}`, surface_id: `host-${run_id}` });
	}) as typeof fetch;
	return { deleteStarted, complete, fetchImpl };
}

test("a late run release does not erase the next run's pending binding", async () => {
	const host = createDeleteGatedHost();
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-old", surfaceId: "surface_1" });
	const release = allocator.releaseRun("run-old");
	await host.deleteStarted;
	allocator.bindRunToSurface({ runId: "run-next", surfaceId: "surface_1" });
	host.complete();
	await release;
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).cdp_url, "http://127.0.0.1:9222/run-next");
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.cdp_url, "http://127.0.0.1:9222/run-next");
});

test("a late surface stop does not erase the next run's ready lease", async () => {
	const host = createDeleteGatedHost();
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-old", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	const stopping = allocator.stopSurface({ reason: "surface_failed", surfaceId: "surface_1" });
	await host.deleteStarted;
	allocator.bindRunToSurface({ runId: "run-next", surfaceId: "surface_1" });
	// The next run's start joins the stop already in flight, then starts.
	const nextStart = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	host.complete();
	await stopping;
	const next = await nextStart;
	assert.equal(next.cdp_url, "http://127.0.0.1:9222/run-next");
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.cdp_url, next.cdp_url);
});

test("a surface rebound to the next run starts for that run, and the older run's late answer is not recorded", async () => {
	const host = createGatedHost();
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-old", surfaceId: "surface_1" });
	const older = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	allocator.bindRunToSurface({ runId: "run-next", surfaceId: "surface_1" });
	const next = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();

	// The older start has not answered, so the next run releases it by its id before it starts.
	assert.deepEqual(host.deletedRunIds, ["run-old"]);
	assert.deepEqual(host.postedRunIds, ["run-old", "run-next"]);
	host.answer("run-next");
	assert.equal((await next).cdp_url, "http://127.0.0.1:9222/run-next");
	host.answer("run-old");
	await assertStaleStart(older);
	assert.deepEqual(host.deletedRunIds, ["run-old"], "the late answer of an already released run is not released twice");
	assert.equal(
		(await allocator.getSurfaceStatus("surface_1"))?.cdp_url,
		"http://127.0.0.1:9222/run-next",
	);
});

test("an older run's answer that lands after the next run is bound leaves that binding in place", async () => {
	const host = createGatedHost();
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-old", surfaceId: "surface_1" });
	const older = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	allocator.bindRunToSurface({ runId: "run-next", surfaceId: "surface_1" });
	host.answer("run-old");
	await assertStaleStart(older);

	assert.deepEqual(host.deletedRunIds, ["run-old"], "the stale answer's run is released by its own id");
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
	const next = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	host.answer("run-next");
	assert.equal((await next).cdp_url, "http://127.0.0.1:9222/run-next");
	assert.deepEqual(host.postedRunIds, ["run-old", "run-next"]);
});

/**
 * A host whose every request waits until the test answers it by method and
 * run id, oldest first. A request that is never answered fails when the
 * allocator aborts it, as a real fetch does.
 */
function createRequestGatedHost() {
	const waiting: { key: string; open: () => void }[] = [];
	const fetchImpl = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const method = init?.method ?? "GET";
		const runId =
			method === "POST"
				? (JSON.parse(String(init?.body)) as { run_id: string }).run_id
				: decodeURIComponent(
						String(input).split("/browser-surface/runs/")[1] ?? "",
					);
		await new Promise<void>((resolve, reject) => {
			const entry = { key: `${method} ${runId}`, open: resolve };
			waiting.push(entry);
			init?.signal?.addEventListener("abort", () => {
				const index = waiting.indexOf(entry);
				if (index >= 0) waiting.splice(index, 1);
				reject(init.signal?.reason);
			});
		});
		return method === "POST"
			? Response.json({
					cdp_url: `http://127.0.0.1:9222/${runId}`,
					surface_id: `host-${runId}`,
				})
			: new Response(null, { status: 204 });
	}) as typeof fetch;
	const answer = async (key: string) => {
		const index = waiting.findIndex((entry) => entry.key === key);
		assert.ok(index >= 0, `no request is waiting for ${key}`);
		waiting.splice(index, 1)[0]?.open();
		await settle();
	};
	return { answer, fetchImpl };
}

test("a start answered while its run is being released is not kept after the release", async () => {
	const host = createRequestGatedHost();
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	const started = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	const release = allocator.releaseRun("run-a");
	await settle();

	await host.answer("POST run-a");
	assert.equal((await started).health, "ready");
	await host.answer("DELETE run-a");
	await release;

	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
	assert.deepEqual(await allocator.listSurfaces(), []);
});

test("a start answered while its unanswered surface is being stopped is not kept after the stop", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRequestGatedHost();
	const allocator = createHostBrowserSurfaceAllocator({
		endpoint: "http://127.0.0.1:9916/agent",
		fetchImpl: host.fetchImpl,
		headless: false,
		now: () => new Date("2026-09-16T16:00:00.000Z"),
		requestTimeoutMs: 1_000,
		token: "shared-secret",
	});
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	const unanswered = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	t.mock.timers.tick(1_000);
	assert.equal((await unanswered).health, "starting");
	const retried = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	const stopping = allocator.stopSurface({
		reason: "surface_failed",
		surfaceId: "surface_1",
	});
	await settle();

	await host.answer("POST run-a");
	assert.equal((await retried).health, "ready");
	await host.answer("DELETE run-a");
	await stopping;

	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
	assert.deepEqual(await allocator.listSurfaces(), []);
});

test("stopping an unanswered start releases its run, so the host drops the browser when the start completes", async () => {
	const host = createSlowStartHost();
	const allocator = slowStartAllocator(host.fetchImpl);
	const manager = dynamicManager();
	const acquired = manager.acquire({
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		runId: "run-abandoned",
	});
	allocator.bindRunToSurface({
		runId: "run-abandoned",
		surfaceId: "surface_1",
	});
	const waiting = await manager.ensureStartingSurfaceReady({
		allocator,
		leaseId: acquired.lease.lease_id,
	});
	assert.equal(waiting.surface?.health, "starting");

	const stopped = await allocator.stopSurface({
		reason: "surface_failed",
		surfaceId: "surface_1",
	});
	await host.finishStart();

	assert.equal(stopped?.health, "stopping");
	assert.equal(
		host.calls.at(-1)?.url,
		"http://127.0.0.1:9916/agent/browser-surface/runs/run-abandoned",
	);
	assert.equal(host.heldRunIds.size, 0);
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
	assert.deepEqual(await allocator.listSurfaces(), []);
	// A late retry of the released run is refused, never leased.
	allocator.bindRunToSurface({
		runId: "run-abandoned",
		surfaceId: "surface_1",
	});
	const retried = await manager.ensureStartingSurfaceReady({
		allocator,
		leaseId: acquired.lease.lease_id,
	});
	// The host answers a released run with `surface_start_failed`, which it also answers after a browser it
	// could not terminate (src-tauri browser_surface_host.rs), so the allocator cannot read it as "nothing
	// was created": the retry waits, and it never leases.
	assert.equal(retried.lease.status, "starting_surface");
	assert.equal(host.heldRunIds.size, 0);
	assert.deepEqual(host.startedRunIds, ["run-abandoned"]);
});

test("release after a lost acquire response targets the stable run id", async () => {
	const calls: MockRequest[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({
			...(init?.body === undefined ? {} : { body: String(init.body) }),
			...(init?.method === undefined ? {} : { method: init.method }),
			url: String(input),
		});
		if (init?.method === "POST") {
			throw new Error("response was lost after host acquisition");
		}
		return { json: async () => ({}), ok: true, status: 204 } as Response;
	}) as typeof fetch;
	const allocator = hostAllocator(fetchImpl);
	allocator.bindRunToSurface({ runId: "run-lost-response", surfaceId: "surface_1" });
	const request: EnsureBrowserSurfaceRequest = {
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		surfaceId: "surface_1",
	};

	// The lost response may have been an accepted lease, so the surface is starting, not failed.
	assert.equal((await allocator.ensureSurface(request)).health, "starting");
	await allocator.releaseRun("run-lost-response");

	assert.equal(calls[0]?.method, "POST");
	assert.equal(calls[1]?.method, "DELETE");
	assert.equal(
		calls[1]?.url,
		"http://127.0.0.1:9916/agent/browser-surface/runs/run-lost-response",
	);
});

test("an unrecognised 503 keeps admission waiting, because the host may have accepted the lease", async () => {
	const mock = createMockHostEndpoint({
		json: async () => ({}),
		ok: false,
		status: 503,
	});
	const allocator = hostAllocator(mock.fetchImpl);
	const manager = dynamicManager();
	const acquired = manager.acquire({
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		runId: "run-down",
	});
	allocator.bindRunToSurface({ runId: "run-down", surfaceId: "surface_1" });
	const waiting = await manager.ensureStartingSurfaceReady({
		allocator,
		leaseId: acquired.lease.lease_id,
	});

	assert.equal(waiting.lease.status, "starting_surface");
	assert.equal(allocator.lastStartFailure("run-down")?.code, "host_browser_surface_http_error");
});

test("the host's own recognised refusal terminalizes admission before a connector can start", async () => {
	const mock = createMockHostEndpoint({
		json: async () => ({ error: "browser_sandbox_unavailable" }),
		ok: false,
		status: 500,
	});
	const allocator = hostAllocator(mock.fetchImpl);
	const manager = dynamicManager();
	const acquired = manager.acquire({
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		runId: "run-down",
	});
	assert.equal(acquired.lease.status, "starting_surface");
	assert.equal(acquired.lease.surface_id, "surface_1");

	allocator.bindRunToSurface({ runId: "run-down", surfaceId: "surface_1" });
	const ready = await manager.ensureStartingSurfaceReady({
		allocator,
		leaseId: acquired.lease.lease_id,
	});

	assert.equal(ready.lease.status, "surface_failed");
	assert.equal(ready.lease.wait_reason, "surface_start_failed");
	assert.equal(mock.calls.length, 1);
});

test("host endpoint 500 with a structured sandbox-unavailable body surfaces the recognised code and our own wording", async () => {
	const mock = createMockHostEndpoint({
		json: async () => ({
			error: "browser_sandbox_unavailable",
			message: `host said ${SENTINEL_CAUSE} at ${SENTINEL_HOST}`,
		}),
		ok: false,
		status: 500,
	});
	const allocator = hostAllocator(mock.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-sandbox", surfaceId: "surface_1" });

	let caught: unknown;
	try {
		await allocator.ensureSurface(sentinelRequest);
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(caught.hostError, "browser_sandbox_unavailable");
	assert.match(caught.message, /browser_sandbox_unavailable/);
	assert.match(caught.message, /This Linux distribution blocks the bundled browser's sandbox/);
	assert.ok(!everythingShownAbout(caught).includes(SENTINEL_CAUSE), "the host's text is not copied");

	const failure = allocator.lastStartFailure("run-sandbox");
	assert.equal(failure?.code, "browser_sandbox_unavailable");
	assert.match(failure?.message ?? "", /This Linux distribution blocks the bundled browser's sandbox/);
	assert.ok(!JSON.stringify(failure).includes(SENTINEL_CAUSE));
});

test("a non-OK host answer with an unrecognised code or free text shows none of the host's text", async () => {
	for (const body of [
		{ error: `custom_${SENTINEL_CAUSE}`, message: `at ${SENTINEL_HOST} ${SENTINEL_USERINFO}` },
		{ error: "browser_profile_in_use_but_not_really", message: SENTINEL_CAUSE },
		{ message: `${SENTINEL_CAUSE} ${SENTINEL_HOST}` },
		{ error: ["browser_profile_in_use"], message: SENTINEL_CAUSE },
	]) {
		const mock = createMockHostEndpoint({ json: async () => body, ok: false, status: 502 });
		const allocator = hostAllocator(mock.fetchImpl);
		allocator.bindRunToSurface({ runId: "run-free-text", surfaceId: "surface_1" });
		// Not the host's recognised refusal, so the start stays pending and the failure is recorded.
		// biome-ignore lint/performance/noAwaitInLoops: each body is checked on its own allocator.
		assert.equal((await allocator.ensureSurface(sentinelRequest)).health, "starting");
		const failure = allocator.lastStartFailure("run-free-text");
		assert.equal(failure?.code, "host_browser_surface_http_error");
		assert.match(failure?.message ?? "", /returned HTTP 502$/);
		const shown = JSON.stringify(failure);
		for (const sentinel of [SENTINEL_CAUSE, SENTINEL_HOST, SENTINEL_USERINFO]) {
			assert.ok(!shown.includes(sentinel), `${sentinel} appears in what the failure shows`);
		}
	}
});

test("a transport error code that is not a known one is not repeated", async () => {
	const fetchImpl = (async () => {
		throw Object.assign(new TypeError("fetch failed"), { code: "SENTINEL_CODE_X" });
	}) as typeof fetch;
	const allocator = sentinelEndpointAllocator(fetchImpl);
	allocator.bindRunToSurface({ runId: "run-code", surfaceId: "surface_1" });
	// An unrecognised failure may have followed an accepted lease: it is recorded, and the surface is starting.
	assert.equal((await allocator.ensureSurface(sentinelRequest)).health, "starting");
	const recorded = allocator.lastStartFailure("run-code");
	assert.equal(recorded?.code, "host_browser_surface_unreachable");
	assert.ok(!JSON.stringify(recorded).includes("SENTINEL_CODE_X"));
	// A known connect failure still is, and still fails the start.
	const known = sentinelEndpointAllocator((async () => {
		throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" });
	}) as typeof fetch);
	known.bindRunToSurface({ runId: "run-code-2", surfaceId: "surface_1" });
	await assert.rejects(known.ensureSurface(sentinelRequest), /\(ECONNREFUSED\)/);
});

test("browser_profile_in_use reaches lastStartFailure after ensureStartingSurfaceReady swallows the host error", async () => {
	const mock = createMockHostEndpoint({
		json: async () => ({
			error: "browser_profile_in_use",
			message:
				"A DataConnect browser window for this account is still open. Close it and try again.",
		}),
		ok: false,
		status: 500,
	});
	const allocator = hostAllocator(mock.fetchImpl);
	const manager = dynamicManager();
	const acquired = manager.acquire({
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		runId: "run-profile-in-use",
	});
	allocator.bindRunToSurface({
		runId: "run-profile-in-use",
		surfaceId: "surface_1",
	});

	const ready = await manager.ensureStartingSurfaceReady({
		allocator,
		leaseId: acquired.lease.lease_id,
	});

	assert.equal(ready.lease.status, "surface_failed");
	assert.equal(ready.lease.wait_reason, "surface_start_failed");

	const failure = allocator.lastStartFailure("run-profile-in-use");
	assert.equal(failure?.code, "browser_profile_in_use");
	assert.match(
		failure?.message ?? "",
		/A DataConnect browser window for this account is still open/,
	);
});

test("host endpoint 500 with a non-JSON body keeps today's plain HTTP-status message and records no structured failure", async () => {
	const mock = createMockHostEndpoint({
		json: async () => {
			throw new SyntaxError("Unexpected token in JSON");
		},
		ok: false,
		status: 500,
	});
	const allocator = hostAllocator(mock.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-nonjson", surfaceId: "surface_1" });

	const request: EnsureBrowserSurfaceRequest = {
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		surfaceId: "surface_1",
	};

	// Not the host's recognised refusal: the start stays pending and the plain message is recorded.
	assert.equal((await allocator.ensureSurface(request)).health, "starting");

	const failure = allocator.lastStartFailure("run-nonjson");
	assert.equal(failure?.code, "host_browser_surface_http_error");
	assert.match(failure?.message ?? "", /returned HTTP 500$/);
});

function okHostEndpoint() {
	return createMockHostEndpoint({
		json: async () => ({
			cdp_url: "http://127.0.0.1:9222/host-cdp",
			surface_id: "host-surface-1",
		}),
		ok: true,
		status: 200,
	});
}

test("host lease POST refuses a lease without a connection instead of sharing a connector profile", async () => {
	const mock = okHostEndpoint();
	const allocator = hostAllocator(mock.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-1", surfaceId: "surface_1" });

	await assert.rejects(
		allocator.ensureSurface({
			connectorId: "chase",
			profileKey: "chase",
			surfaceId: "surface_1",
		}),
		/no connection id was bound/,
	);
	assert.equal(mock.calls.length, 0, "the host is never asked for a shared profile");
});

test("a URL-form connector id leases and purges the same host profile key", async () => {
	const mock = okHostEndpoint();
	const allocator = hostAllocator(mock.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-1", surfaceId: "surface_1" });
	await allocator.ensureSurface({
		connectorId: "https://registry.pdpp.dev/connectors/github",
		profileKey: "https://registry.pdpp.dev/connectors/github:cin_gh",
		surfaceId: "surface_1",
		surfaceSubjectId: "cin_gh",
	});
	const lease = JSON.parse(mock.calls[0]?.body ?? "{}");

	// The desktop host stores one profile per (connector_id, connection_id);
	// model it and let the RI purge address it.
	const hostProfiles = new Set([`${lease.connector_id}/${lease.connection_id}`]);
	const purgeCalls: string[] = [];
	const purge = createBrowserProfilePurger({
		env: {
			PDPP_BROWSER_SURFACE_HOST_ENDPOINT: "http://127.0.0.1:9916/agent",
			PDPP_BROWSER_SURFACE_HOST_TOKEN: "shared-secret",
			PDPP_BROWSER_SURFACE_MODE: "host",
		},
		fetchImpl: (async (url: string) => {
			purgeCalls.push(url);
			const key = decodeURIComponent(
				new URL(url).pathname.replace("/agent/browser-surface/profiles/", ""),
			);
			return new Response(null, { status: hostProfiles.delete(key) ? 204 : 404 });
		}) as typeof fetch,
		logger: null,
	});
	const result = await purge({
		connectorInstanceId: "cin_gh",
		connectorKey:
			canonicalConnectorKey("https://registry.pdpp.dev/connectors/github") ?? "",
	});

	assert.equal(lease.connector_id, "github");
	assert.deepEqual(result, { removed: 1, status: "purged", target: "host" });
	assert.equal(hostProfiles.size, 0, "the leased profile is the one purged");
});

// A host that records a lease POST as accepted and then lets the caller's read
// of the answer fail. `cutOffReads` is how many accepted POSTs answer with a
// socket error instead of their body; the host's state is what matters: a lease
// stays live until its run or lease is released.
function createCutOffAnswerHost(options: {
	readonly cutOffReads: number;
	/** What the first accepted POST is answered with instead of the lease, as a proxy in front of the host might. */
	readonly errorAnswer?: { readonly json: () => Promise<unknown>; readonly status: number };
	readonly failOnFetch?: Error;
}): {
	readonly calls: MockRequest[];
	readonly fetchImpl: typeof fetch;
	readonly liveHostSurfaceIdsByRunId: ReadonlyMap<string, string>;
} {
	const calls: MockRequest[] = [];
	const live = new Map<string, string>();
	const released = new Set<string>();
	let cutOff = options.cutOffReads;
	let errorAnswer = options.errorAnswer;
	const refused = { json: async () => ({ error: "surface_start_failed" }), ok: false, status: 500 } as Response;
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		calls.push({
			...(init?.body === undefined ? {} : { body: String(init.body) }),
			...(init?.method === undefined ? {} : { method: init.method }),
			url,
		});
		if (init?.method === "DELETE") {
			const [, runId] = /\/browser-surface\/runs\/(.+)$/.exec(url) ?? [];
			const [, hostSurfaceId] = /\/browser-surface\/leases\/(.+)$/.exec(url) ?? [];
			if (runId) {
				released.add(decodeURIComponent(runId));
				live.delete(decodeURIComponent(runId));
			}
			for (const [liveRunId, liveSurfaceId] of live) {
				if (liveSurfaceId === decodeURIComponent(hostSurfaceId ?? "")) {
					live.delete(liveRunId);
				}
			}
			return { json: async () => ({}), ok: true, status: 204 } as Response;
		}
		const { run_id: runId } = JSON.parse(String(init?.body)) as { run_id: string };
		if (released.has(runId)) {
			return refused;
		}
		if (options.failOnFetch) {
			live.set(runId, `host-surface-${runId}`);
			throw options.failOnFetch;
		}
		live.set(runId, `host-surface-${runId}`);
		if (errorAnswer) {
			const answer = errorAnswer;
			errorAnswer = undefined;
			return { json: answer.json, ok: false, status: answer.status } as unknown as Response;
		}
		if (cutOff > 0) {
			cutOff -= 1;
			return {
				json: async () => {
					throw Object.assign(new TypeError("terminated"), {
						cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
					});
				},
				ok: true,
				status: 200,
			} as unknown as Response;
		}
		return {
			json: async () => ({ cdp_url: "http://127.0.0.1:9222/host-cdp", surface_id: `host-surface-${runId}` }),
			ok: true,
			status: 200,
		} as Response;
	}) as typeof fetch;
	return { calls, fetchImpl, liveHostSurfaceIdsByRunId: live };
}

async function outcomeOf(start: Promise<unknown>): Promise<{ readonly error?: unknown; readonly surface?: { health?: string } }> {
	return start.then(
		(surface) => ({ surface: surface as { health?: string } }),
		(error: unknown) => ({ error }),
	);
}

/** An answer for a run that lost the surface is a typed stale-start failure, never a usable surface. */
async function assertStaleStart(start: Promise<unknown>): Promise<void> {
	const outcome = await outcomeOf(start);
	assert.ok(outcome.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(outcome.error.code, "host_browser_surface_stale_start");
	assert.equal(outcome.surface, undefined);
}

test("an answer cut off after the host accepted the lease leaves the surface starting, and asking again adopts the one lease", async () => {
	const host = createCutOffAnswerHost({ cutOffReads: 1 });
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-cut-off", surfaceId: "surface_1" });

	const first = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	assert.equal(first.error, undefined, "an interrupted read is not a refusal");
	assert.equal(first.surface?.health, "starting");
	assert.deepEqual([...host.liveHostSurfaceIdsByRunId.keys()], ["run-cut-off"], "the host holds the accepted lease");
	assert.equal(allocator.lastStartFailure("run-cut-off")?.code, "host_browser_surface_unreachable");

	const second = await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	assert.equal(second.health, "ready");
	assert.equal(host.liveHostSurfaceIdsByRunId.size, 1, "asking again adopts the lease; it does not start another");
	assert.equal(allocator.lastStartFailure("run-cut-off"), undefined);

	// Cancel after the adopted start: one release, nothing left on the host, nothing resurrected.
	assert.equal((await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" }))?.health, "stopping");
	assert.equal(host.liveHostSurfaceIdsByRunId.size, 0);
	assert.equal(await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" }), null);
	await assert.rejects(allocator.ensureSurface(CHASE_SURFACE_REQUEST), /no run_id was bound/);
	assert.equal(host.liveHostSurfaceIdsByRunId.size, 0);
	assert.equal(host.calls.filter((call) => call.method === "POST").length, 2);
});

test("cancelling after an answer was cut off releases the run, and a late retry of it leases nothing", async () => {
	const host = createCutOffAnswerHost({ cutOffReads: 1 });
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-cut-off-cancel", surfaceId: "surface_1" });
	const first = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.equal(first.surface?.health, "starting");

	const stopped = await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" });

	assert.equal(stopped?.health, "stopping");
	assert.equal(host.liveHostSurfaceIdsByRunId.size, 0, "the host's lease for the run is released");
	allocator.bindRunToSurface({ runId: "run-cut-off-cancel", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "starting");
	assert.equal(host.liveHostSurfaceIdsByRunId.size, 0, "a released run is never leased again");
});

test("a connection reset after the host accepted the lease also leaves the surface starting", async () => {
	const host = createCutOffAnswerHost({
		cutOffReads: 0,
		failOnFetch: Object.assign(new TypeError("fetch failed"), {
			cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
		}),
	});
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-reset", surfaceId: "surface_1" });

	const first = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	assert.equal(first.error, undefined);
	assert.equal(first.surface?.health, "starting");
	assert.equal((await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" }))?.health, "stopping");
	assert.equal(host.liveHostSurfaceIdsByRunId.size, 0);
});

test("a lease answer that is not a lease leaves the surface starting, because the host answered success", async () => {
	const calls: MockRequest[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({ ...(init?.method === undefined ? {} : { method: init.method }), url: String(input) });
		return { json: async () => ({ surface_id: "host-surface-x" }), ok: true, status: 200 } as Response;
	}) as typeof fetch;
	const allocator = hostAllocator(fetchImpl);
	allocator.bindRunToSurface({ runId: "run-odd-answer", surfaceId: "surface_1" });

	const first = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	assert.equal(first.error, undefined);
	assert.equal(first.surface?.health, "starting");
	await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" });
	assert.equal(calls.at(-1)?.url, "http://127.0.0.1:9916/agent/browser-surface/runs/run-odd-answer");
});

test("a connection that never reached the host is a refusal: nothing is pending and nothing is released", async () => {
	const calls: MockRequest[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({ ...(init?.method === undefined ? {} : { method: init.method }), url: String(input) });
		throw Object.assign(new TypeError("fetch failed"), {
			cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
		});
	}) as typeof fetch;
	const allocator = hostAllocator(fetchImpl);
	allocator.bindRunToSurface({ runId: "run-refused", surfaceId: "surface_1" });

	const first = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	assert.ok(first.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(first.error.code, "host_browser_surface_unreachable");
	assert.equal(await allocator.stopSurface({ reason: "surface_failed", surfaceId: "surface_1" }), null);
	assert.deepEqual(calls.map((call) => call.method), ["POST"]);
});

// An HTTP error is not proof that the host created nothing: a proxy in front of
// a host that accepted the request can answer 502, with a body of its own or none.
for (const [label, errorAnswer] of [
	[
		"a 502 from a proxy with an HTML body",
		{
			json: async () => {
				throw new SyntaxError("<html>");
			},
			status: 502,
		},
	],
	[
		"a 503 with an unrecognised error code",
		{ json: async () => ({ error: "upstream_unavailable" }), status: 503 },
	],
	[
		"a surface_start_failed answer from a host whose browser could not be terminated",
		{
			json: async () => ({
				error: "surface_start_failed",
				message: "Timed out waiting for host browser CDP endpoint; termination failed",
			}),
			status: 500,
		},
	],
	[
		"an error whose body read is cut",
		{
			json: async () => {
				throw Object.assign(new TypeError("terminated"), {
					cause: { code: "UND_ERR_SOCKET" },
				});
			},
			status: 500,
		},
	],
] as const) {
	test(`${label} after the host accepted the lease leaves the surface starting; asking again adopts it and stopping releases it`, async () => {
		const host = createCutOffAnswerHost({ cutOffReads: 0, errorAnswer });
		const allocator = hostAllocator(host.fetchImpl);
		allocator.bindRunToSurface({
			runId: "run-proxy-error",
			surfaceId: "surface_1",
		});

		const first = await outcomeOf(
			allocator.ensureSurface(CHASE_SURFACE_REQUEST),
		);

		assert.equal(
			first.error,
			undefined,
			"an HTTP error that is not the host's own refusal is not a failed start",
		);
		assert.equal(first.surface?.health, "starting");
		assert.deepEqual(
			[...host.liveHostSurfaceIdsByRunId.keys()],
			["run-proxy-error"],
		);

		const second = await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
		assert.equal(second.health, "ready");
		assert.equal(
			host.liveHostSurfaceIdsByRunId.size,
			1,
			"the retry adopts the same run id's lease",
		);
		assert.equal(host.calls.filter((call) => call.method === "POST").length, 2);

		assert.equal(
			(
				await allocator.stopSurface({
					reason: "operator",
					surfaceId: "surface_1",
				})
			)?.health,
			"stopping",
		);
		assert.equal(
			host.liveHostSurfaceIdsByRunId.size,
			0,
			"stopSurface released the lease",
		);
	});
}

test("a proxy error after the host accepted the lease is released by the run id when the run ends", async () => {
	const host = createCutOffAnswerHost({
		cutOffReads: 0,
		errorAnswer: { json: async () => ({}), status: 502 },
	});
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({
		runId: "run-proxy-release",
		surfaceId: "surface_1",
	});
	assert.equal(
		(await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST))).surface
			?.health,
		"starting",
	);

	await allocator.releaseRun("run-proxy-release");

	assert.equal(host.liveHostSurfaceIdsByRunId.size, 0);
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
});

/**
 * A host that behaves as browser_surface_host.rs does when a browser it launched cannot be terminated: the child
 * of the run stays outstanding, the first answer is the failure that caused the launch to fail, a repeated POST
 * for the same run is answered `browser_profile_in_use`, and releasing the run clears the child.
 */
function createFailedCleanupHost(firstError: "browser_profile_in_use" | "browser_sandbox_unavailable"): {
	readonly calls: MockRequest[];
	readonly fetchImpl: typeof fetch;
	readonly outstandingRunIds: Set<string>;
	/** While true, releasing a run cannot terminate its child: the host answers 409 and keeps the child. */
	terminationFails: boolean;
} {
	const calls: MockRequest[] = [];
	const outstandingRunIds = new Set<string>();
	const state = { terminationFails: false };
	const answered = new Set<string>();
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const method = init?.method ?? "GET";
		const url = String(input);
		calls.push({ method, url });
		if (method === "DELETE") {
			const runId = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
			if (state.terminationFails) {
				// Not a 204: the host acknowledges a release only once the child is gone (browser_surface_host.rs).
				return { json: async () => ({ error: "cleanup_pending" }), ok: false, status: 409 } as Response;
			}
			outstandingRunIds.delete(runId);
			return { json: async () => ({}), ok: true, status: 204 } as Response;
		}
		const runId = (JSON.parse(String(init?.body)) as { run_id: string }).run_id;
		const code = answered.has(runId) ? "browser_profile_in_use" : firstError;
		// Every POST this host fails leaves a child of the run behind: a launch it could not terminate, or one from
		// before this side kept any record of the run.
		outstandingRunIds.add(runId);
		answered.add(runId);
		return { json: async () => ({ error: code }), ok: false, status: 500 } as Response;
	}) as typeof fetch;
	return {
		calls,
		fetchImpl,
		outstandingRunIds,
		get terminationFails() {
			return state.terminationFails;
		},
		set terminationFails(value: boolean) {
			state.terminationFails = value;
		},
	};
}

test("a sandbox failure whose cleanup also failed fails the start and the run is later released by its id", async () => {
	const host = createFailedCleanupHost("browser_sandbox_unavailable");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-sandbox-pending", surfaceId: "surface_1" });

	const first = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	assert.ok(first.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(first.error.hostError, "browser_sandbox_unavailable", "the operator still gets the sandbox wording");
	assert.deepEqual([...host.outstandingRunIds], ["run-sandbox-pending"], "the host kept a child of the run");
	assert.notEqual(await allocator.getSurfaceStatus("surface_1"), null, "the allocator remembers the run");

	await allocator.stopSurface({ reason: "surface_failed", surfaceId: "surface_1" });

	assert.deepEqual(
		host.calls.map((call) => call.method),
		["POST", "DELETE"],
	);
	assert.ok(host.calls[1]?.url.endsWith("/browser-surface/runs/run-sandbox-pending"));
	assert.equal(host.outstandingRunIds.size, 0, "releasing the run cleared the host's child");
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
});

/**
 * A host that holds one lease per run and answers its two release endpoints as browser_surface_host.rs does:
 * 204 only when the browser is gone, else 409 `cleanup_pending` with the browser kept.
 */
function createReleasingHost(): {
	readonly calls: MockRequest[];
	readonly fetchImpl: typeof fetch;
	readonly liveRunIds: Set<string>;
	terminationFails: boolean;
} {
	const calls: MockRequest[] = [];
	const liveRunIds = new Set<string>();
	const state = { terminationFails: false };
	const release = (runId: string | undefined): Response => {
		if (runId !== undefined && liveRunIds.has(runId)) {
			if (state.terminationFails) {
				return { json: async () => ({ error: "cleanup_pending" }), ok: false, status: 409 } as Response;
			}
			liveRunIds.delete(runId);
		}
		return { json: async () => ({}), ok: true, status: 204 } as Response;
	};
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		calls.push({ method, url });
		if (method === "DELETE") {
			const [, runId] = /\/browser-surface\/runs\/(.+)$/.exec(url) ?? [];
			const [, surfaceId] = /\/browser-surface\/leases\/host-surface-(.+)$/.exec(url) ?? [];
			return release(decodeURIComponent(runId ?? surfaceId ?? ""));
		}
		const { run_id: runId } = JSON.parse(String(init?.body)) as { run_id: string };
		liveRunIds.add(runId);
		return {
			json: async () => ({ cdp_url: "http://127.0.0.1:9222", surface_id: `host-surface-${runId}` }),
			ok: true,
			status: 200,
		} as Response;
	}) as typeof fetch;
	return {
		calls,
		fetchImpl,
		liveRunIds,
		get terminationFails() {
			return state.terminationFails;
		},
		set terminationFails(value: boolean) {
			state.terminationFails = value;
		},
	};
}

test("a lease release the host cannot complete keeps the record; a later stop of the same surface releases the same run", async () => {
	const host = createReleasingHost();
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-lease", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	host.terminationFails = true;

	// A transient failure: the host answers that the browser is still there.
	await assert.rejects(allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" }), /HTTP 409/);

	assert.deepEqual([...host.liveRunIds], ["run-lease"], "the browser is still on the host");
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.health, "ready", "the run is still associated with its surface");

	host.terminationFails = false;
	assert.equal((await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" }))?.health, "stopping");

	assert.equal(host.liveRunIds.size, 0, "the retry released the same run's browser");
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
	const deletes = host.calls.filter((call) => call.method === "DELETE").map((call) => call.url);
	assert.equal(deletes.length, 2);
	assert.equal(deletes[0], deletes[1], "both attempts name the same lease");
});

test("a release the host cannot complete keeps the record, and a later release clears the child", async () => {
	const host = createFailedCleanupHost("browser_sandbox_unavailable");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-stubborn", surfaceId: "surface_1" });
	await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	host.terminationFails = true;

	// The host answers that the child is still there. That is not a release.
	await assert.rejects(allocator.stopSurface({ reason: "surface_failed", surfaceId: "surface_1" }), /HTTP 409/);

	assert.equal(host.outstandingRunIds.size, 1, "the child is still on the host");
	assert.notEqual(await allocator.getSurfaceStatus("surface_1"), null, "the allocator still holds the only record of it");

	host.terminationFails = false;
	await allocator.releaseRun("run-stubborn");

	assert.equal(host.outstandingRunIds.size, 0, "the later release cleared the child");
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
	assert.deepEqual(
		host.calls.map((call) => call.method),
		["POST", "DELETE", "DELETE"],
	);
});

test("releasing a refused run leaves the successful run on the same profile alive", async () => {
	// Run A holds the profile. Run B is refused for the same profile and is released by its own id.
	const liveByRun = new Map<string, string>();
	const calls: MockRequest[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		calls.push({ method, url });
		if (method === "DELETE") {
			liveByRun.delete(decodeURIComponent(url.slice(url.lastIndexOf("/") + 1)));
			return { json: async () => ({}), ok: true, status: 204 } as Response;
		}
		const { run_id: runId } = JSON.parse(String(init?.body)) as { run_id: string };
		if ([...liveByRun.keys()].some((held) => held !== runId)) {
			return { json: async () => ({ error: "browser_profile_in_use" }), ok: false, status: 500 } as Response;
		}
		liveByRun.set(runId, `host-surface-${runId}`);
		return {
			json: async () => ({ cdp_url: "http://127.0.0.1:9222", surface_id: `host-surface-${runId}` }),
			ok: true,
			status: 200,
		} as Response;
	}) as typeof fetch;
	const allocator = hostAllocator(fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_a" });
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_b" });

	const a = await allocator.ensureSurface({ ...CHASE_SURFACE_REQUEST, surfaceId: "surface_a" });
	const b = await outcomeOf(allocator.ensureSurface({ ...CHASE_SURFACE_REQUEST, surfaceId: "surface_b" }));
	assert.equal(a.health, "ready");
	assert.ok(b.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(b.error.hostError, "browser_profile_in_use");

	await allocator.stopSurface({ reason: "surface_failed", surfaceId: "surface_b" });

	assert.deepEqual([...liveByRun.keys()], ["run-a"], "releasing B did not touch A");
	assert.equal((await allocator.getSurfaceStatus("surface_a"))?.health, "ready");
	assert.ok(calls.filter((call) => call.method === "DELETE").every((call) => call.url.endsWith("/runs/run-b")));
});

test("a generic proxy 502 after the host accepted the lease is released by exactly one DELETE of the run id", async () => {
	for (const act of ["stop", "retry-then-stop"] as const) {
		const host = createCutOffAnswerHost({
			cutOffReads: 0,
			errorAnswer: { json: async () => ({}), status: 502 },
		});
		const allocator = hostAllocator(host.fetchImpl);
		allocator.bindRunToSurface({ runId: "run-502", surfaceId: "surface_1" });
		// biome-ignore lint/performance/noAwaitInLoops: each variant uses its own host and allocator.
		assert.equal((await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST))).surface?.health, "starting");
		if (act === "retry-then-stop") {
			assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
		}

		await allocator.stopSurface({ reason: "surface_failed", surfaceId: "surface_1" });

		const deletes = host.calls.filter((call) => call.method === "DELETE");
		assert.equal(deletes.length, 1, act);
		assert.equal(host.liveHostSurfaceIdsByRunId.size, 0, act);
	}
});

test("browser_profile_in_use for the same run after a failed cleanup fails the start and the run is later released", async () => {
	const host = createFailedCleanupHost("browser_sandbox_unavailable");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-retry-pending", surfaceId: "surface_1" });
	await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	// Asked again for the same run, the host answers that its own child still holds the profile.
	const second = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	assert.ok(second.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(second.error.hostError, "browser_profile_in_use");
	assert.equal(host.outstandingRunIds.size, 1);

	await allocator.stopSurface({ reason: "surface_failed", surfaceId: "surface_1" });

	assert.equal(host.outstandingRunIds.size, 0, "the same run released the child it was told is outstanding");
});

test("browser_profile_in_use for a run this side has no record of still releases that run id", async () => {
	// For example after this side restarted: the host holds a child of the run, and the first answer we see is the
	// profile being in use.
	const host = createFailedCleanupHost("browser_profile_in_use");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-unrecorded", surfaceId: "surface_1" });

	const first = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.ok(first.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(first.error.hostError, "browser_profile_in_use");

	await allocator.stopSurface({ reason: "surface_failed", surfaceId: "surface_1" });

	assert.equal(host.outstandingRunIds.size, 0);
	assert.deepEqual(
		host.calls.map((call) => call.method),
		["POST", "DELETE"],
	);
});

/**
 * A host that records each request as text and tracks which runs hold a
 * browser. A start answers 502 for a run in `unknownRuns` after creating its
 * browser (the host accepted it, the answer is lost), and waits for
 * `finishStart` for a run in `heldRuns`.
 */
function createRunTrackingHost() {
	const live = new Map<string, string>();
	const calls: string[] = [];
	const unknownRuns = new Set<string>();
	const heldRuns = new Set<string>();
	const gates = new Map<string, () => void>();
	const heldDeletes = new Set<string>();
	const deleteGates = new Map<string, (() => void)[]>();
	const state = { refusePosts: false, terminationFails: false };
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (init?.method === "DELETE") {
			const [, runId] = /\/browser-surface\/runs\/(.+)$/.exec(url) ?? [];
			const [, leaseId] = /\/browser-surface\/leases\/(.+)$/.exec(url) ?? [];
			calls.push(runId ? `DELETE run ${decodeURIComponent(runId)}` : `DELETE lease ${decodeURIComponent(leaseId ?? "")}`);
			if (runId && heldDeletes.has(decodeURIComponent(runId))) {
				await new Promise<void>((resolve) => {
					const key = decodeURIComponent(runId);
					deleteGates.set(key, [...(deleteGates.get(key) ?? []), resolve]);
				});
			}
			if (state.terminationFails) {
				return Response.json({ error: "cleanup_pending" }, { status: 409 });
			}
			for (const [liveRunId, hostSurfaceId] of live) {
				if (liveRunId === decodeURIComponent(runId ?? "") || hostSurfaceId === decodeURIComponent(leaseId ?? "")) {
					live.delete(liveRunId);
				}
			}
			return new Response(null, { status: 204 });
		}
		const { run_id: runId } = JSON.parse(String(init?.body)) as { run_id: string };
		calls.push(`POST ${runId}`);
		if (state.refusePosts) {
			// The connection never reached the host: nothing was created.
			throw Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
			});
		}
		live.set(runId, `host-${runId}`);
		if (heldRuns.has(runId)) {
			await new Promise<void>((resolve) => gates.set(runId, resolve));
		}
		return unknownRuns.has(runId)
			? Response.json({}, { status: 502 })
			: Response.json({ cdp_url: `http://127.0.0.1:9222/${runId}`, surface_id: `host-${runId}` });
	}) as typeof fetch;
	return {
		calls,
		fetchImpl,
		finishDelete: (runId: string) => {
			for (const open of deleteGates.get(runId) ?? []) open();
			deleteGates.delete(runId);
		},
		finishStart: (runId: string) => gates.get(runId)?.(),
		heldDeletes,
		heldRuns,
		live,
		state,
		unknownRuns,
	};
}

test("a surface handed to the next run releases the older run's unanswered start first, so no browser is left unreleased", async () => {
	const host = createRunTrackingHost();
	host.unknownRuns.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "starting");
	assert.deepEqual([...host.live.keys()], ["run-a"], "the host holds the start whose answer was lost");

	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	const next = await allocator.ensureSurface(CHASE_SURFACE_REQUEST);

	assert.equal(next.health, "ready");
	assert.deepEqual(host.calls, ["POST run-a", "DELETE run run-a", "POST run-b"]);
	assert.deepEqual([...host.live.keys()], ["run-b"], "run A's browser was released by its own id");
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.cdp_url, "http://127.0.0.1:9222/run-b");
});

test("a start for the next run waits, and keeps the older run's record, while the host cannot release the older run", async () => {
	const host = createRunTrackingHost();
	host.unknownRuns.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	host.state.terminationFails = true;

	const refused = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	assert.ok(refused.error instanceof HostBrowserSurfaceAllocatorError);
	assert.deepEqual(host.calls, ["POST run-a", "DELETE run run-a"], "run B was not started over run A's browser");
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.health, "starting", "run A's record is kept");

	host.state.terminationFails = false;
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	assert.deepEqual([...host.live.keys()], ["run-b"]);
});

test("a stop by a run that lost the surface releases that run and leaves the next run's lease alone", async () => {
	const host = createRunTrackingHost();
	host.heldRuns.add("run-a");
	host.unknownRuns.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	const older = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	host.finishStart("run-a");
	await assertStaleStart(older);

	// Run A gives up on its start and stops the surface by id, after run B holds it.
	assert.equal(await allocator.stopSurface({ reason: "surface_failed", runId: "run-a", surfaceId: "surface_1" }), null);

	assert.deepEqual([...host.live.keys()], ["run-b"], "run A's browser is released, run B's is not");
	assert.ok(!host.calls.includes("DELETE lease host-run-b"));
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.cdp_url, "http://127.0.0.1:9222/run-b");

	// Run B stopping its own surface still works.
	assert.equal(
		(await allocator.stopSurface({ reason: "surface_failed", runId: "run-b", surfaceId: "surface_1" }))?.health,
		"stopping",
	);
	assert.equal(host.live.size, 0);
});

test("a start still in flight when the surface is handed to the next run is released by its own id before the next run starts", async () => {
	const host = createRunTrackingHost();
	host.heldRuns.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	const older = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });

	const next = await allocator.ensureSurface(CHASE_SURFACE_REQUEST);

	assert.equal(next.health, "ready");
	assert.deepEqual(host.calls, ["POST run-a", "DELETE run run-a", "POST run-b"]);
	// The older start answers after it lost the surface: it is not recorded, and nothing of it is left on the host.
	host.finishStart("run-a");
	await assertStaleStart(older);
	assert.deepEqual([...host.live.keys()], ["run-b"]);
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.cdp_url, "http://127.0.0.1:9222/run-b");
});

test("a start whose answer comes back after its run lost the surface releases that run by its own id", async () => {
	const host = createRunTrackingHost();
	host.heldRuns.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	const older = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });

	host.finishStart("run-a");
	await assertStaleStart(older);

	assert.deepEqual(host.calls, ["POST run-a", "DELETE run run-a"]);
	assert.equal(host.live.size, 0, "the browser the stale start created is released");
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
});

test("a release the host cannot confirm for a stale start stays pending, and the next start on the surface retries it", async () => {
	const host = createRunTrackingHost();
	host.heldRuns.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	const older = allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await settle();
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	host.state.terminationFails = true;

	const refused = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.ok(refused.error instanceof HostBrowserSurfaceAllocatorError, "run B does not start over run A's browser");
	assert.deepEqual(host.calls, ["POST run-a", "DELETE run run-a"]);

	// Run A's answer lands while the host still cannot release it: the allocator keeps the cleanup pending.
	host.finishStart("run-a");
	await assertStaleStart(older);
	assert.deepEqual(host.calls, ["POST run-a", "DELETE run run-a", "DELETE run run-a"]);
	assert.deepEqual([...host.live.keys()], ["run-a"]);

	host.state.terminationFails = false;
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	assert.deepEqual([...host.live.keys()], ["run-b"], "the next start released run A first");
});

test("a stop that expects an earlier lease leaves the record that replaced it untouched", async () => {
	const host = createRunTrackingHost();
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	await allocator.stopSurface({ reason: "operator", surfaceId: "surface_1" });
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	const callsBefore = host.calls.length;

	// An idle cleanup that read the surface while run A held it, and stops it after run B took it.
	const late = await allocator.stopSurface({
		expectedHostSurfaceId: "host-run-a",
		reason: "idle_ttl",
		surfaceId: "surface_1",
	});

	assert.equal(late, null);
	assert.equal(host.calls.length, callsBefore, "nothing was sent to the host");
	assert.deepEqual([...host.live.keys()], ["run-b"]);
	assert.equal(
		(
			await allocator.stopSurface({
				expectedHostSurfaceId: "host-run-b",
				reason: "idle_ttl",
				surfaceId: "surface_1",
			})
		)?.health,
		"stopping",
	);
	assert.equal(host.live.size, 0);
});

test("a middle run that lost the surface while it waited for the first run's release starts nothing", async () => {
	const host = createRunTrackingHost();
	host.unknownRuns.add("run-a");
	host.heldDeletes.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "starting");

	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	const middle = outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	await settle();
	// While run A's release is delayed, run C takes the surface.
	allocator.bindRunToSurface({ runId: "run-c", surfaceId: "surface_1" });
	const last = outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	await settle();
	host.finishDelete("run-a");

	const middleOutcome = await middle;
	assert.ok(middleOutcome.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(middleOutcome.error.code, "host_browser_surface_stale_start");
	assert.equal(middleOutcome.surface, undefined, "a lost binding never returns a usable surface");
	assert.equal((await last).surface?.health, "ready");
	assert.ok(!host.calls.includes("POST run-b"), "run B never started a browser it no longer owns");
	assert.deepEqual([...host.live.keys()], ["run-c"]);
});

test("a start whose answer comes back after its run lost the surface is a typed stale-start failure, not a usable surface", async () => {
	const host = createRunTrackingHost();
	host.heldRuns.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	const older = outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	await settle();
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	host.finishStart("run-a");

	const outcome = await older;

	assert.ok(outcome.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(outcome.error.code, "host_browser_surface_stale_start");
	assert.equal(outcome.surface, undefined);
	assert.equal(host.live.size, 0, "the stale start's browser is released");
});

/** Random 0.5 is no jitter, and a cap equal to the interval keeps the reconcile interval fixed. */
function retryingAllocator(
	fetchImpl: typeof fetch,
	releaseRetry: NonNullable<Parameters<typeof createHostBrowserSurfaceAllocator>[0]["releaseRetry"]> = {},
) {
	return createHostBrowserSurfaceAllocator({
		endpoint: "http://127.0.0.1:9916/agent",
		fetchImpl,
		headless: false,
		now: () => new Date("2026-09-16T16:00:00.000Z"),
		releaseRetry: {
			baseDelayMs: 100,
			maxAttempts: 3,
			random: () => 0.5,
			reconcileIntervalMs: 1_000,
			reconcileMaxIntervalMs: 1_000,
			...releaseRetry,
		},
		token: "shared-secret",
	});
}

test("a release the host never acknowledges is retried with backoff, then the surface is quarantined and starts fail closed", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	host.unknownRuns.add("run-a");
	host.state.terminationFails = true;
	const allocator = retryingAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });

	const first = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.ok(first.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(first.error.code, "host_browser_surface_unreconciled");
	assert.deepEqual(allocator.unreconciledStarts(), [
		{ failedReleases: 1, quarantined: false, runId: "run-a", surfaceId: "surface_1" },
	]);

	t.mock.timers.tick(100);
	await settle();
	t.mock.timers.tick(200);
	await settle();
	const releases = () => host.calls.filter((call) => call === "DELETE run run-a").length;
	assert.equal(releases(), 3, "one start attempt and two backoff retries");
	assert.deepEqual(allocator.unreconciledStarts(), [
		{ failedReleases: 3, quarantined: true, runId: "run-a", surfaceId: "surface_1" },
	]);
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.health, "unhealthy", "the lease manager retires a quarantined surface");
	assert.equal((await allocator.listSurfaces())[0]?.health, "unhealthy");

	// A start on the quarantined surface is refused without any request to the host.
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	const callsBefore = host.calls.length;
	const refused = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.ok(refused.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(refused.error.code, "host_browser_surface_quarantined");
	assert.equal(host.calls.length, callsBefore);

	// Ownership is never evicted blindly: only the host's acknowledgement reconciles it.
	host.state.terminationFails = false;
	await allocator.releaseRun("run-a");
	assert.deepEqual(allocator.unreconciledStarts(), []);
	assert.notEqual((await allocator.getSurfaceStatus("surface_1"))?.health, "unhealthy");
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	assert.deepEqual([...host.live.keys()], ["run-b"]);
});

test("a backoff retry that the host acknowledges reconciles the run before any limit", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	host.unknownRuns.add("run-a");
	host.state.terminationFails = true;
	const allocator = retryingAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.equal(allocator.unreconciledStarts().length, 1);

	host.state.terminationFails = false;
	t.mock.timers.tick(100);
	await settle();

	assert.deepEqual(allocator.unreconciledStarts(), []);
	assert.equal(host.live.size, 0, "the retry released run A's browser");
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
});

/** Quarantine run A's surface: its release fails until `host.state.terminationFails` is cleared. */
async function quarantinedAllocator(t: { mock: { timers: { tick: (ms: number) => void } } }, host: ReturnType<typeof createRunTrackingHost>) {
	host.unknownRuns.add("run-a");
	host.state.terminationFails = true;
	const allocator = retryingAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	t.mock.timers.tick(100);
	await settle();
	t.mock.timers.tick(200);
	await settle();
	assert.equal(allocator.unreconciledStarts()[0]?.quarantined, true);
	return allocator;
}

test("a quarantined surface keeps being reconciled once an interval, and the host's acknowledgement lifts the quarantine", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	const allocator = await quarantinedAllocator(t, host);
	const releases = () => host.calls.filter((call) => call === "DELETE run run-a").length;
	assert.equal(releases(), 3);

	// The host is still down: one attempt per interval, never a blind eviction.
	t.mock.timers.tick(1_000);
	await settle();
	assert.equal(releases(), 4);
	t.mock.timers.tick(999);
	await settle();
	assert.equal(releases(), 4, "no attempt before the interval has passed");
	t.mock.timers.tick(1);
	await settle();
	assert.equal(releases(), 5);
	assert.equal(allocator.unreconciledStarts()[0]?.quarantined, true);
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.health, "unhealthy");

	// The host comes back. The next attempt is acknowledged, and a new start succeeds.
	host.state.terminationFails = false;
	t.mock.timers.tick(1_000);
	await settle();
	assert.deepEqual(allocator.unreconciledStarts(), []);
	assert.equal(host.live.size, 0, "run A's browser was released by the reconciliation");
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	assert.deepEqual([...host.live.keys()], ["run-b"]);
	t.mock.timers.tick(10_000);
	await settle();
	assert.equal(releases(), 6, "no attempts once the host acknowledged");
});

test("the host's late acknowledgement reconciles a run whose surface the lease manager already retired", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	const allocator = await quarantinedAllocator(t, host);

	// The lease manager retires the unhealthy surface and asks the allocator to stop it; the host is still down.
	await assert.rejects(allocator.stopSurface({ reason: "surface_failed", runId: "run-a", surfaceId: "surface_1" }));

	// Nobody asks again. The host comes back and the reconciliation's next attempt is acknowledged.
	host.state.terminationFails = false;
	t.mock.timers.tick(1_000);
	await settle();

	assert.deepEqual(allocator.unreconciledStarts(), []);
	assert.equal(host.live.size, 0);
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null, "nothing of the retired surface is left");
	assert.deepEqual(await allocator.listSurfaces(), []);
	allocator.bindRunToSurface({ runId: "run-c", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
});

test("a sync that waits on an unclosed earlier browser is told in plain words, never a raw code", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	host.unknownRuns.add("run-a");
	host.state.terminationFails = true;
	const allocator = retryingAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	const whileRetrying = allocator.lastStartFailure("run-b");

	t.mock.timers.tick(100);
	await settle();
	t.mock.timers.tick(200);
	await settle();
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	const whileQuarantined = allocator.lastStartFailure("run-b");

	for (const failure of [whileRetrying, whileQuarantined]) {
		assert.ok(failure, "the run has a reason to show");
		assert.match(failure.message, /sign-in browser is unavailable for now/);
		assert.match(failure.message, /try again/);
		assert.doesNotMatch(`${failure.code} ${failure.message}`, /host_browser_surface|quarantin|unreconciled|run-/);
	}
});

test("the lease manager's failed start carries the plain-words reason for a quarantined surface", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	const allocator = await quarantinedAllocator(t, host);
	const manager = dynamicManager();
	const acquired = manager.acquire({
		connectorId: "chase",
		profileKey: "chase:cin_chase",
		surfaceSubjectId: "cin_chase",
		runId: "run-b",
	});
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });

	const ready = await manager.ensureStartingSurfaceReady({ allocator, leaseId: acquired.lease.lease_id });

	assert.equal(ready.lease.status, "surface_failed");
	assert.match(allocator.lastStartFailure("run-b")?.message ?? "", /sign-in browser is unavailable for now/);
});

const releasesOfRunA = (host: ReturnType<typeof createRunTrackingHost>) =>
	host.calls.filter((call) => call === "DELETE run run-a").length;

test("an explicit release or stop joins the reconcile attempt already in flight instead of sending a second release", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	const allocator = await quarantinedAllocator(t, host);
	assert.equal(releasesOfRunA(host), 3);
	host.heldDeletes.add("run-a");

	t.mock.timers.tick(1_000);
	await settle();
	assert.equal(releasesOfRunA(host), 4, "the timer's release is in flight");
	const explicit = allocator.releaseRun("run-a");
	const stopping = allocator.stopSurface({ reason: "surface_failed", runId: "run-a", surfaceId: "surface_1" });
	await settle();
	assert.equal(releasesOfRunA(host), 4, "the explicit release and the stop join it");

	host.state.terminationFails = false;
	host.finishDelete("run-a");
	await explicit;
	await stopping;

	assert.equal(releasesOfRunA(host), 4, "one request answered every caller");
	assert.deepEqual(allocator.unreconciledStarts(), []);
	assert.equal(host.live.size, 0);
});

test("a reconcile attempt joins an explicit release already in flight, and its one failure counts once", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	const allocator = await quarantinedAllocator(t, host);
	assert.equal(allocator.unreconciledStarts()[0]?.failedReleases, 3);
	host.heldDeletes.add("run-a");

	const explicit = outcomeOf(allocator.releaseRun("run-a"));
	await settle();
	assert.equal(releasesOfRunA(host), 4);
	t.mock.timers.tick(1_000);
	await settle();
	assert.equal(releasesOfRunA(host), 4, "the timer joined the explicit release");

	// The host answers 409 to that one request.
	host.finishDelete("run-a");
	assert.ok((await explicit).error);
	await settle();

	assert.equal(allocator.unreconciledStarts()[0]?.failedReleases, 4, "one failed request, one failure");
	assert.equal(allocator.unreconciledStarts()[0]?.quarantined, true);
	// One timer is scheduled from that failure: a single attempt an interval later.
	host.heldDeletes.clear();
	t.mock.timers.tick(1_000);
	await settle();
	assert.equal(releasesOfRunA(host), 5);
	host.state.terminationFails = false;
	t.mock.timers.tick(1_000);
	await settle();
	assert.equal(releasesOfRunA(host), 6);
	assert.deepEqual(allocator.unreconciledStarts(), []);
});

test("the reconcile interval backs off to a cap, with jitter so quarantined runs do not retry in lockstep", async (t) => {
	for (const [random, factor] of [[0, 0.8], [1, 1.2]] as const) {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const host = createRunTrackingHost();
		host.unknownRuns.add("run-a");
		host.state.terminationFails = true;
		const allocator = retryingAllocator(host.fetchImpl, {
			maxAttempts: 1,
			random: () => random,
			reconcileIntervalMs: 1_000,
			reconcileMaxIntervalMs: 4_000,
		});
		allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
		await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
		allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
		// biome-ignore lint/performance/noAwaitInLoops: each variant uses its own host, allocator and clock.
		await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
		assert.equal(allocator.unreconciledStarts()[0]?.quarantined, true, "one failed release is the limit here");

		// Intervals of 1, 2, then 4 s (the cap), each scaled by the jitter factor.
		let attempts = releasesOfRunA(host);
		for (const interval of [1_000, 2_000, 4_000, 4_000]) {
			const delay = Math.round(interval * factor);
			t.mock.timers.tick(delay - 1);
			// biome-ignore lint/performance/noAwaitInLoops: the attempts are sequential by construction.
			await settle();
			assert.equal(releasesOfRunA(host), attempts, `no attempt before ${delay} ms (random ${random})`);
			t.mock.timers.tick(1);
			await settle();
			attempts += 1;
			assert.equal(releasesOfRunA(host), attempts, `one attempt at ${delay} ms (random ${random})`);
		}
		t.mock.timers.reset();
	}
});

test("a start that was ever ambiguous stays watched when its retry is refused, so a failed cleanup is retried until the browser is released", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	host.unknownRuns.add("run-a");
	const allocator = retryingAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });

	// The first POST may have reached the host: the answer is lost, and the host holds the browser.
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "starting");
	assert.deepEqual([...host.live.keys()], ["run-a"]);

	// The retry never connects. That proves nothing about the first POST.
	host.state.refusePosts = true;
	const refused = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.ok(refused.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(refused.error.effect, "refused");

	// The named cleanup fails once. The run must still be watched and retried.
	host.state.terminationFails = true;
	await assert.rejects(allocator.stopSurface({ reason: "surface_failed", runId: "run-a", surfaceId: "surface_1" }));
	assert.deepEqual(allocator.unreconciledStarts(), [
		{ failedReleases: 1, quarantined: false, runId: "run-a", surfaceId: "surface_1" },
	]);
	assert.deepEqual([...host.live.keys()], ["run-a"], "the browser is still running");

	// The host recovers; the scheduled retry releases the browser with no caller left.
	host.state.terminationFails = false;
	t.mock.timers.tick(100);
	await settle();
	assert.equal(host.live.size, 0);
	assert.deepEqual(allocator.unreconciledStarts(), []);
});

test("a start refused before it was ever sent leaves nothing outstanding", async () => {
	const host = createRunTrackingHost();
	host.state.refusePosts = true;
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });

	const refused = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));

	assert.ok(refused.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(await allocator.getSurfaceStatus("surface_1"), null);
	// Nothing is outstanding, so the next run's start on the surface sends no release for it.
	host.state.refusePosts = false;
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	assert.ok(!host.calls.some((call) => call.startsWith("DELETE")));
});

test("a ready lease whose stop the host refuses stays watched, and the next run releases it before it starts", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	const allocator = retryingAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");

	// The stop of run A's ready lease fails: the host is still holding the browser.
	host.state.terminationFails = true;
	await assert.rejects(allocator.stopSurface({ reason: "surface_failed", runId: "run-a", surfaceId: "surface_1" }));
	assert.deepEqual(allocator.unreconciledStarts(), [
		{ failedReleases: 1, quarantined: false, runId: "run-a", surfaceId: "surface_1" },
	]);

	// Run B takes the surface. It must not start over run A's browser.
	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	const refused = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.ok(refused.error instanceof HostBrowserSurfaceAllocatorError);
	assert.equal(refused.error.code, "host_browser_surface_unreconciled");
	assert.ok(!host.calls.includes("POST run-b"), "run B sent nothing while run A's browser was held");
	assert.deepEqual([...host.live.keys()], ["run-a"]);

	// The host recovers: run B releases run A by its id, then starts.
	host.state.terminationFails = false;
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	assert.deepEqual([...host.live.keys()], ["run-b"], "run A's browser was released");
	assert.deepEqual(allocator.unreconciledStarts(), []);
	assert.ok(host.calls.indexOf("DELETE run run-a") < host.calls.indexOf("POST run-b"));
});

test("a ready lease whose stop failed is retried on its own once the host recovers, and quarantined while it does not", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const host = createRunTrackingHost();
	const allocator = retryingAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	await allocator.ensureSurface(CHASE_SURFACE_REQUEST);
	host.state.terminationFails = true;
	await assert.rejects(allocator.stopSurface({ reason: "surface_failed", runId: "run-a", surfaceId: "surface_1" }));

	// Backoff retries fail, then the surface is out of use.
	for (const delay of [100, 200]) {
		t.mock.timers.tick(delay);
		await settle();
	}
	assert.deepEqual(allocator.unreconciledStarts(), [
		{ failedReleases: 3, quarantined: true, runId: "run-a", surfaceId: "surface_1" },
	]);
	assert.equal((await allocator.getSurfaceStatus("surface_1"))?.health, "unhealthy");

	host.state.terminationFails = false;
	t.mock.timers.tick(1_000);
	await settle();
	assert.equal(host.live.size, 0);
	assert.deepEqual(allocator.unreconciledStarts(), []);
});

test("a start whose retry was refused is released before the next run starts, so stopping the next run cannot strand it", async () => {
	const host = createRunTrackingHost();
	host.unknownRuns.add("run-a");
	const allocator = hostAllocator(host.fetchImpl);
	allocator.bindRunToSurface({ runId: "run-a", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "starting");

	// The retry never connects: that proves nothing about the first POST, which the host holds.
	host.state.refusePosts = true;
	const refused = await outcomeOf(allocator.ensureSurface(CHASE_SURFACE_REQUEST));
	assert.ok(refused.error instanceof HostBrowserSurfaceAllocatorError);
	host.state.refusePosts = false;
	host.unknownRuns.delete("run-a");

	allocator.bindRunToSurface({ runId: "run-b", surfaceId: "surface_1" });
	assert.equal((await allocator.ensureSurface(CHASE_SURFACE_REQUEST)).health, "ready");
	assert.deepEqual([...host.live.keys()], ["run-b"], "run A's browser was released before run B started");

	await allocator.stopSurface({ reason: "surface_failed", runId: "run-b", surfaceId: "surface_1" });
	assert.equal(host.live.size, 0, "stopping run B leaves no browser behind");
});

test("private display requires versioned positive capability before a lease POST", async () => {
	for (const [status, capability] of [
		[404, {}],
		[200, { private_display: true }],
		[200, { protocol_version: 1, private_display: false }],
		[200, { protocol_version: 2, private_display: true }],
	] as const) {
		const calls: string[] = [];
		const allocator = hostAllocator((async (_input, init) => {
			calls.push(init?.method ?? "");
			return new Response(JSON.stringify(capability), {status});
		}) as typeof fetch);
		allocator.bindRunToSurface({runId:"private",surfaceId:"surface_1",privateDisplay:true});
		await assert.rejects(allocator.ensureSurface(sentinelRequest), /Install Xvfb/);
		assert.deepEqual(calls, ["GET"]);
		assert.equal(allocator.lastStartFailure("private")?.code,"private_display_unavailable");
	}
});

test("positive capability allows private headed lease and host refusal retains cleanup", async () => {
	const calls: {method:string;body:unknown}[] = [];
	const allocator = hostAllocator((async (_input, init) => {
		const method=init?.method??"";
		calls.push({method,body:init?.body ? JSON.parse(String(init.body)) : undefined});
		if(method==="GET") return Response.json({protocol_version:1,private_display:true});
		if(method==="POST") return Response.json({error:"private_display_unavailable",message:"untrusted details"},{status:500});
		return new Response(null,{status:204});
	}) as typeof fetch);
	allocator.bindRunToSurface({runId:"private",surfaceId:"surface_1",privateDisplay:true});
	await assert.rejects(allocator.ensureSurface(sentinelRequest), /Install Xvfb/);
	assert.deepEqual(calls.map(c=>c.method),["GET","POST"]);
	assert.deepEqual(calls[1]?.body,{run_id:"private",connector_id:"chase",connection_id:"cin_chase",headless:false,private_display:true});
	assert.equal(allocator.lastStartFailure("private")?.code,"private_display_unavailable");
	await allocator.releaseRun("private");
	assert.equal(calls.at(-1)?.method,"DELETE");
});

test("a private acquisition rechecks binding after the read-only preflight", async () => {
	const calls:string[]=[];
	let answer!: (response:Response)=>void;
	const allocator=hostAllocator((async (_input,init)=>{
		calls.push(init?.method??"");
		return await new Promise<Response>(resolve=>{answer=resolve;});
	}) as typeof fetch);
	allocator.bindRunToSurface({runId:"private",surfaceId:"surface_1",privateDisplay:true});
	const pending=allocator.ensureSurface(sentinelRequest);
	await Promise.resolve();
	allocator.bindRunToSurface({runId:"manual",surfaceId:"surface_1"});
	answer(Response.json({protocol_version:1,private_display:true}));
	await assert.rejects(pending,{code:"host_browser_surface_stale_start"});
	assert.deepEqual(calls,["GET"]);
});

test("a host that never opens a window needs no private display", async () => {
	const calls: { method: string; body: unknown }[] = [];
	const allocator = createHostBrowserSurfaceAllocator({
		endpoint: "http://127.0.0.1:7711",
		fetchImpl: (async (_input, init) => {
			calls.push({ method: init?.method ?? "", body: init?.body ? JSON.parse(String(init.body)) : undefined });
			return Response.json({ surface_id: "host-surface-1", cdp_url: "http://127.0.0.1:9333" });
		}) as typeof fetch,
		headless: true,
		token: "secret",
	});
	allocator.bindRunToSurface({ runId: "private", surfaceId: "surface_1", privateDisplay: true });
	await allocator.ensureSurface(sentinelRequest);
	assert.deepEqual(calls, [
		{ method: "POST", body: { run_id: "private", connector_id: "chase", connection_id: "cin_chase", headless: true } },
	]);
});
