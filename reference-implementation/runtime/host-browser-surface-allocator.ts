// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type {
	BrowserSurface,
	BrowserSurfaceAllocator,
	EnsureBrowserSurfaceRequest,
	StopBrowserSurfaceRequest,
} from "@opendatalabs/remote-surface/leases";
import { PRIVATE_DISPLAY_UNAVAILABLE, PRIVATE_DISPLAY_UNAVAILABLE_SENTENCE } from "../lib/sync-cause.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { hostHasPrivateDisplay } from "./host-private-display.ts";

const DEFAULT_HOST_REQUEST_TIMEOUT_MS = 5_000;
// A private display must become ready before the browser starts.
const PRIVATE_DISPLAY_ACQUIRE_TIMEOUT_MS = 25_000;
const PRIVATE_DISPLAY_FAILURE = {
	code: PRIVATE_DISPLAY_UNAVAILABLE,
	message: PRIVATE_DISPLAY_UNAVAILABLE_SENTENCE,
} as const;
const DEFAULT_RELEASE_RETRY_BASE_DELAY_MS = 1_000;
// Delays of 1, 2, 4, 8 and 16 s, then quarantine: about half a minute of retries.
const DEFAULT_RELEASE_RETRY_MAX_ATTEMPTS = 6;
// After that, one attempt a minute for as long as the host has not acknowledged,
// doubling after each failed attempt up to ten minutes.
const DEFAULT_RELEASE_RECONCILE_INTERVAL_MS = 60_000;
const DEFAULT_RELEASE_RECONCILE_MAX_INTERVAL_MS = 600_000;
// Each delay is scaled by 0.8 to 1.2, so runs quarantined together do not retry together.
const RELEASE_RETRY_JITTER = 0.2;

export interface HostBrowserSurfaceLeaseBinding {
	readonly runId: string;
	readonly surfaceId: string;
	readonly privateDisplay?: boolean;
}

export interface HostBrowserSurfaceAllocatorOptions {
	readonly endpoint: string;
	readonly fetchImpl?: typeof fetch;
	readonly headless: boolean;
	readonly now?: () => Date;
	/**
	 * How a release the host does not acknowledge is retried: delays double from
	 * `baseDelayMs`, and after `maxAttempts` failed releases the run's surface
	 * is quarantined. A quarantined run is then released every
	 * `reconcileIntervalMs`, doubling after each failure up to
	 * `reconcileMaxIntervalMs`, until the host acknowledges it. Every delay is
	 * jittered by `random` (0 to 1, 0.5 for none).
	 */
	readonly releaseRetry?: {
		readonly baseDelayMs?: number;
		readonly maxAttempts?: number;
		readonly random?: () => number;
		readonly reconcileIntervalMs?: number;
		readonly reconcileMaxIntervalMs?: number;
	};
	readonly requestTimeoutMs?: number;
	readonly token: string;
}

/** A run whose start the host has not acknowledged releasing: its ownership is unreconciled. */
export interface HostBrowserSurfaceUnreconciledStart {
	/** Failed releases so far. */
	readonly failedReleases: number;
	/** The retries ran out. The surface reports `unhealthy` and refuses starts until the host acknowledges the release. */
	readonly quarantined: boolean;
	readonly runId: string;
	readonly surfaceId: string;
}

export interface HostBrowserSurfaceStartFailure {
	readonly code: string;
	readonly message: string;
}

export interface HostBrowserSurfaceAllocator extends BrowserSurfaceAllocator {
	/** Runs the host has not confirmed released after a failed release, oldest first. */
	readonly unreconciledStarts: () => readonly HostBrowserSurfaceUnreconciledStart[];
	readonly bindRunToSurface: (binding: HostBrowserSurfaceLeaseBinding) => void;
	/** Last host-reported start failure recorded for this runId's lease POST, if any. */
	readonly lastStartFailure: (
		runId: string,
	) => HostBrowserSurfaceStartFailure | undefined;
	readonly releaseRun: (runId: string) => Promise<void>;
	readonly stopSurface: (
		request: HostStopBrowserSurfaceRequest,
	) => Promise<BrowserSurface | null>;
}

// Bound so a hostile/misbehaving host cannot use the error body to exhaust memory.
/**
 * The failure codes the host reports that this side recognises, with this side's own wording. The host's `error`
 * and `message` strings are untrusted text: they can carry addresses, paths and identifiers, and truncating them
 * is not redacting them. Only a code in this table is kept, and the text shown is the text here.
 */
const KNOWN_HOST_FAILURES: Readonly<Record<string, string>> = {
	[PRIVATE_DISPLAY_FAILURE.code]: PRIVATE_DISPLAY_FAILURE.message,
	browser_profile_in_use:
		"A DataConnect browser window for this account is still open. Close it and try again.",
	browser_sandbox_unavailable:
		"This Linux distribution blocks the bundled browser's sandbox. Install Google Chrome or Chromium from a .deb package.",
};

/**
 * What a failed host request tells us about the host. `refused`: the host
 * created nothing for it. Only one case proves that today: the request never
 * left (a failure to connect). `unknown`: the host may hold a lease, or a
 * browser it could not terminate, for the run that this side has not heard of.
 * That covers no answer in time, a connection cut after the request was sent,
 * an answer that cannot be read or is not a lease, and every HTTP error,
 * including the host's own codes. The host answers `browser_profile_in_use`
 * for this run while a child of the run it failed to terminate is still
 * outstanding (browser_surface_host.rs, `acquire`), and `browser_sandbox_unavailable`
 * after a failed launch even when that cleanup failed too. A code names what to
 * tell the operator; it does not say what exists on the host. Every `unknown`
 * leaves a pending record for the run, so the run is asked for again (the host
 * adopts its one start) or released by the same run id.
 */
export type HostRequestEffect = "refused" | "unknown";

/**
 * What the person is told while a start waits on a browser the host has not
 * confirmed closing. It reaches the sync's error and the browser-session launch
 * message through `lastStartFailure`, so it is plain words with no internal code.
 */
const BROWSER_UNAVAILABLE_FOR_NOW: HostBrowserSurfaceStartFailure = {
	code: "browser_surface_unavailable",
	message:
		"The sign-in browser is unavailable for now: an earlier browser window has not closed yet. DataConnect keeps trying to close it, and this sync will try again.",
};

export class HostBrowserSurfaceAllocatorError extends Error {
	readonly code:
		| "host_browser_surface_http_error"
		| "host_browser_surface_invalid_config"
		| "host_browser_surface_malformed_response"
		| "host_browser_surface_missing_lease_context"
		| "host_browser_surface_quarantined"
		| "host_browser_surface_stale_start"
		| "host_browser_surface_timeout"
		| "host_browser_surface_unreachable"
		| "host_browser_surface_unreconciled"
		| "host_browser_surface_private_display_unavailable";
	/** Set on failures of a host request; absent on this side's own refusals. */
	readonly effect?: HostRequestEffect;
	/** The host's `error` code, only when it is one of {@link KNOWN_HOST_FAILURES}: it fails the start with our wording. */
	readonly hostError?: string;
	/** Our own wording for that code. The host's text is never copied. */
	readonly knownMessage?: string;

	constructor(
		code: HostBrowserSurfaceAllocatorError["code"],
		message: string,
		options?: ErrorOptions & {
			readonly effect?: HostRequestEffect;
			readonly hostError?: string;
			readonly knownMessage?: string;
		},
	) {
		super(message, options);
		this.name = "HostBrowserSurfaceAllocatorError";
		this.code = code;
		if (options?.effect !== undefined) {
			this.effect = options.effect;
		}
		if (options?.hostError !== undefined) {
			this.hostError = options.hostError;
		}
		if (options?.knownMessage !== undefined) {
			this.knownMessage = options.knownMessage;
		}
	}
}

/**
 * A stop of a surface that names who it is for, so a stop that arrives after
 * the surface was handed to another run cannot tear that run's browser down.
 * `runId`: the run that gave up on the surface. `expectedHostSurfaceId`: the
 * host lease (`allocator_metadata.host_surface_id`) the caller read when it
 * decided to stop; an idle, operator or capacity stop has no run to name.
 * Without either the stop applies to whatever the surface holds now.
 */
export type HostStopBrowserSurfaceRequest = StopBrowserSurfaceRequest & {
	readonly expectedHostSurfaceId?: string;
	readonly runId?: string;
};

interface OutstandingStart {
	readonly connectionId: string;
	readonly surface: BrowserSurface;
	readonly surfaceId: string;
	/**
	 * A request for this run was ever sent and not answered with a lease, so
	 * the host may hold a browser for it. Such a record is never dropped
	 * except by the host's acknowledgement of a release.
	 */
	ambiguous: boolean;
	failedReleases: number;
	quarantined: boolean;
	retry?: ReturnType<typeof setTimeout> | undefined;
}

interface HostLeaseRecord {
	/** The host keeps one browser per connection. */
	readonly connectionId: string;
	/** Null while a lease POST for the run has had no answer. */
	readonly hostSurfaceId: string | null;
	readonly runId: string;
	readonly surface: BrowserSurface;
}

interface HostSurfaceLeaseResponse {
	readonly cdp_url: string;
	readonly surface_id: string;
}

interface FetchResponseLike {
	readonly json: () => Promise<unknown>;
	readonly ok: boolean;
	readonly status: number;
}

type FetchImpl = (
	input: string,
	init: RequestInit,
) => Promise<FetchResponseLike>;

/** Settle with `work`, or reject as soon as `signal` aborts. */
function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		work.catch(() => undefined);
		return Promise.reject(signal.reason);
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(resolve, reject).finally(() =>
			signal.removeEventListener("abort", onAbort),
		);
	});
}

export function createHostBrowserSurfaceAllocator(
	options: HostBrowserSurfaceAllocatorOptions,
): HostBrowserSurfaceAllocator {
	return new HostBrowserSurfaceAllocatorImpl(options);
}

class HostBrowserSurfaceAllocatorImpl implements HostBrowserSurfaceAllocator {
	readonly #endpoint: string;
	readonly #fetch: FetchImpl;
	readonly #headless: boolean;
	readonly #now: () => Date;
	readonly #requestTimeoutMs: number;
	readonly #token: string;
	readonly #leasesBySurfaceId = new Map<string, HostLeaseRecord>();
	readonly #pendingRunIdsBySurfaceId = new Map<string, string>();
	readonly #privateDisplaySurfaceIds = new Set<string>();
	readonly #surfaceIdsByRunId = new Map<string, string>();
	/**
	 * Runs whose start was sent and whose host state nothing owns yet. A run
	 * enters before its first request, so a
	 * start still in flight is owned too. It leaves when the host confirms the
	 * run released, when its start is recorded as a ready lease, or when the
	 * host refused the start before creating anything. A start whose answer is
	 * unknown stays, and is released by whichever comes first: the next start on
	 * the surface, a stop that names the run, `releaseRun`, or the backoff
	 * retry. A release the host does not acknowledge makes the entry
	 * unreconciled; after the retry limit its surface is quarantined. Nothing
	 * leaves the map except the host's acknowledgement (or its refusal to
	 * start), so ownership is never evicted blindly.
	 */
	readonly #outstandingStartsByRunId = new Map<string, OutstandingStart>();
	readonly #releaseRetryBaseDelayMs: number;
	readonly #releaseRetryMaxAttempts: number;
	readonly #releaseReconcileIntervalMs: number;
	readonly #releaseReconcileMaxIntervalMs: number;
	readonly #random: () => number;
	/** The one release request in flight for each run: every caller joins it. */
	readonly #releasesInFlightByRunId = new Map<string, Promise<void>>();
	readonly #ensuresInFlightBySurfaceId = new Map<
		string,
		{ readonly ensure: Promise<BrowserSurface>; readonly runId: string | undefined }
	>();
	readonly #lastStartFailureByRunId = new Map<
		string,
		HostBrowserSurfaceStartFailure
	>();

	constructor(options: HostBrowserSurfaceAllocatorOptions) {
		this.#endpoint = normalizeEndpoint(options.endpoint);
		this.#fetch = (options.fetchImpl ?? fetch) as FetchImpl;
		this.#headless = options.headless;
		this.#now = options.now ?? (() => new Date());
		this.#requestTimeoutMs =
			options.requestTimeoutMs ?? DEFAULT_HOST_REQUEST_TIMEOUT_MS;
		this.#releaseRetryBaseDelayMs =
			options.releaseRetry?.baseDelayMs ?? DEFAULT_RELEASE_RETRY_BASE_DELAY_MS;
		this.#releaseRetryMaxAttempts =
			options.releaseRetry?.maxAttempts ?? DEFAULT_RELEASE_RETRY_MAX_ATTEMPTS;
		this.#releaseReconcileIntervalMs =
			options.releaseRetry?.reconcileIntervalMs ??
			DEFAULT_RELEASE_RECONCILE_INTERVAL_MS;
		this.#releaseReconcileMaxIntervalMs =
			options.releaseRetry?.reconcileMaxIntervalMs ??
			DEFAULT_RELEASE_RECONCILE_MAX_INTERVAL_MS;
		this.#random = options.releaseRetry?.random ?? Math.random;
		this.#token = options.token.trim();
		if (!this.#token) {
			throw new HostBrowserSurfaceAllocatorError(
				"host_browser_surface_invalid_config",
				"PDPP_BROWSER_SURFACE_HOST_TOKEN must not be empty",
			);
		}
	}

	bindRunToSurface(binding: HostBrowserSurfaceLeaseBinding): void {
		this.#pendingRunIdsBySurfaceId.set(binding.surfaceId, binding.runId);
		if (binding.privateDisplay) this.#privateDisplaySurfaceIds.add(binding.surfaceId);
		else this.#privateDisplaySurfaceIds.delete(binding.surfaceId);
	}

	lastStartFailure(runId: string): HostBrowserSurfaceStartFailure | undefined {
		return this.#lastStartFailureByRunId.get(runId);
	}

	/**
	 * One host request per surface and run at a time. A second caller for the
	 * same run joins the first one's request: two requests could finish in
	 * either order, and a timed-out one finishing last would record the
	 * surface as starting over the ready lease the other one got. A surface
	 * is reused by the next run once its lease is released, so a caller for a
	 * newly bound run never joins an older run's request.
	 */
	ensureSurface(request: EnsureBrowserSurfaceRequest): Promise<BrowserSurface> {
		const runId = this.#pendingRunIdsBySurfaceId.get(request.surfaceId);
		const inFlight = this.#ensuresInFlightBySurfaceId.get(request.surfaceId);
		if (inFlight && inFlight.runId === runId) {
			return inFlight.ensure;
		}
		const ensure: Promise<BrowserSurface> = this.#ensureSurfaceOnce(
			request,
			runId,
		).finally(() => {
			if (this.#ensuresInFlightBySurfaceId.get(request.surfaceId)?.ensure === ensure) {
				this.#ensuresInFlightBySurfaceId.delete(request.surfaceId);
			}
		});
		this.#ensuresInFlightBySurfaceId.set(request.surfaceId, { ensure, runId });
		return ensure;
	}

	async #ensureSurfaceOnce(
		request: EnsureBrowserSurfaceRequest,
		runId: string | undefined,
	): Promise<BrowserSurface> {
		// A headless browser has no window to keep off the person's screen.
		const privateDisplay = !this.#headless && this.#privateDisplaySurfaceIds.has(request.surfaceId);
		const existing = this.#leasesBySurfaceId.get(request.surfaceId);
		// The binding is consumed when a start succeeds, so an unbound surface
		// with a ready lease is that run's surface. A newly bound run never
		// reuses another run's lease.
		if (existing?.hostSurfaceId && (runId === undefined || existing.runId === runId)) {
			return existing.surface;
		}
		if (!runId) {
			throw new HostBrowserSurfaceAllocatorError(
				"host_browser_surface_missing_lease_context",
				`no run_id was bound for browser surface ${request.surfaceId}`,
			);
		}
		// The host keeps one browser profile per connection. A lease without a
		// connection would fall back to a profile shared by every account of
		// the connector, so it is refused instead.
		const connectionId = request.surfaceSubjectId?.trim();
		if (!connectionId) {
			throw new HostBrowserSurfaceAllocatorError(
				"host_browser_surface_missing_lease_context",
				`no connection id was bound for browser surface ${request.surfaceId}`,
			);
		}
		if (this.#isQuarantined(request.surfaceId)) {
			this.#lastStartFailureByRunId.set(runId, BROWSER_UNAVAILABLE_FOR_NOW);
			throw new HostBrowserSurfaceAllocatorError(
				"host_browser_surface_quarantined",
				"the browser host did not confirm closing an earlier browser on this surface, so the surface is out of use",
				{ effect: "refused" },
			);
		}
		// Another run may still hold this surface: a start unanswered or in
		// flight, or a ready lease whose stop did not finish. Recording this run's
		// lease over it would lose the only record of that browser, and the host
		// would keep a browser nobody releases. So release that run by its own id
		// first. If the host cannot confirm, this start fails and asks again, and
		// that run stays outstanding. Each wait can end with the surface handed to
		// a third run, so the binding is checked again after every release and
		// right before the request.
		for (const otherRunId of this.#otherRunsHolding(request, runId)) {
			try {
				await this.#releaseRunOnHost(otherRunId);
			} catch (error) {
				const unreconciled = new HostBrowserSurfaceAllocatorError(
					"host_browser_surface_unreconciled",
					"the browser host did not confirm closing an earlier browser on this surface yet",
					{ cause: error, effect: "refused" },
				);
				this.#lastStartFailureByRunId.set(runId, BROWSER_UNAVAILABLE_FOR_NOW);
				throw unreconciled;
			}
			if (!this.#isBound(request.surfaceId, runId)) {
				throw this.#staleStart("refused");
			}
		}
		if (!this.#isBound(request.surfaceId, runId)) {
			throw this.#staleStart("refused");
		}
		// An old host ignores unknown POST fields and would open a visible
		// browser. Require an authenticated, versioned positive answer BEFORE
		// any acquire POST. Host tokens are generated per host start.
		if (privateDisplay) {
			const supported = await hostHasPrivateDisplay({
				endpoint: this.#endpoint,
				fetchImpl: this.#fetch,
				token: this.#token,
			});
			if (!this.#isBound(request.surfaceId, runId)) throw this.#staleStart("refused");
			if (!supported) {
				this.#lastStartFailureByRunId.set(runId, PRIVATE_DISPLAY_FAILURE);
				throw new HostBrowserSurfaceAllocatorError(
					"host_browser_surface_private_display_unavailable", PRIVATE_DISPLAY_FAILURE.message,
					{ effect: "refused", hostError: PRIVATE_DISPLAY_FAILURE.code, knownMessage: PRIVATE_DISPLAY_FAILURE.message }
				);
			}
		}
		if (!this.#outstandingStartsByRunId.has(runId)) {
			this.#outstandingStartsByRunId.set(runId, {
				connectionId,
				ambiguous: false,
				failedReleases: 0,
				quarantined: false,
				surface: this.#describeSurface(request, null),
				surfaceId: request.surfaceId,
			});
		}
		let hostLease: HostSurfaceLeaseResponse;
		try {
			const response = await this.#requestJson("POST", this.#leasesUrl(), {
				run_id: runId,
				// Canonical, so the host profile key matches the one the RI's
				// post-delete purge sends (server/browser-profile-purge.ts).
				connector_id:
					canonicalConnectorKey(request.connectorId) ?? request.connectorId,
				connection_id: connectionId,
				headless: this.#headless,
				...(privateDisplay ? { private_display: true } : {}),
			}, privateDisplay ? Math.max(this.#requestTimeoutMs, PRIVATE_DISPLAY_ACQUIRE_TIMEOUT_MS) : this.#requestTimeoutMs);
			hostLease = parseHostSurfaceLeaseResponse(response);
		} catch (error) {
			const outstanding = this.#outstandingStartsByRunId.get(runId);
			if (outstanding) {
				if (error instanceof HostBrowserSurfaceAllocatorError && error.effect === "refused") {
					// This request never left. That says nothing about an earlier one: only a
					// record that was never ambiguous is dropped.
					if (!outstanding.ambiguous) {
						this.#outstandingStartsByRunId.delete(runId);
					}
				} else {
					outstanding.ambiguous = true;
				}
			}
			if (error instanceof HostBrowserSurfaceAllocatorError) {
				this.#lastStartFailureByRunId.set(runId, {
					code: error.hostError ?? error.code,
					message: error.knownMessage ?? error.message,
				});
				if (error.effect === "unknown") {
					// No usable answer does not mean no browser: the host can hold, or
					// still be starting, a lease for this run. Record the surface as
					// starting, with no host surface id: stopping the surface releases
					// the run by the same id, and the host tears down whatever it holds.
					if (!this.#isBound(request.surfaceId, runId)) {
						await this.#releaseIfStale(request.surfaceId, runId);
						throw this.#staleStart();
					}
					const starting = this.#recordSurfaceIfStillBound(request, runId, null);
					if (error.hostError !== undefined) {
						// The host named why the start failed. Fail the start now, so the
						// operator is told at once; the record above stays, and the run
						// stops this surface after a failed start.
						throw error;
					}
					// Otherwise report the surface as starting. The lease manager asks
					// again within its readiness budget (the host answers a repeated
					// run_id with the start it already has).
					return starting;
				}
			}
			throw error;
		}
		this.#lastStartFailureByRunId.delete(runId);
		if (!this.#isBound(request.surfaceId, runId)) {
			// The run lost the surface while its start was in flight. The browser
			// it created is released by its own id; the caller gets no surface.
			await this.#releaseIfStale(request.surfaceId, runId);
			throw this.#staleStart();
		}
		const surface = this.#recordSurfaceIfStillBound(request, runId, hostLease);
		// The lease record owns the browser now.
		this.#outstandingStartsByRunId.delete(runId);
		this.#forgetBinding(request.surfaceId, runId);
		return surface;
	}

	/**
	 * Every run but `runId` that still holds this surface, outstanding or with a lease record, or that holds the same
	 * connection under an earlier surface id: the host keeps one browser per connection and refuses a second.
	 */
	#otherRunsHolding(request: EnsureBrowserSurfaceRequest, runId: string): string[] {
		const { surfaceId } = request;
		const holders = new Set<string>();
		for (const [otherRunId, outstanding] of this.#outstandingStartsByRunId) {
			const sameConnection = outstanding.connectionId === request.surfaceSubjectId?.trim();
			if (outstanding.surfaceId === surfaceId || sameConnection) {
				holders.add(otherRunId);
			}
		}
		const record = this.#leasesBySurfaceId.get(surfaceId);
		if (record) {
			holders.add(record.runId);
		}
		holders.delete(runId);
		return [...holders];
	}

	#staleStart(effect?: HostRequestEffect): HostBrowserSurfaceAllocatorError {
		return new HostBrowserSurfaceAllocatorError(
			"host_browser_surface_stale_start",
			"this browser start was replaced by a newer start on the same surface",
			effect === undefined ? undefined : { effect },
		);
	}

	#isQuarantined(surfaceId: string): boolean {
		for (const outstanding of this.#outstandingStartsByRunId.values()) {
			if (outstanding.surfaceId === surfaceId && outstanding.quarantined) {
				return true;
			}
		}
		return false;
	}

	unreconciledStarts(): readonly HostBrowserSurfaceUnreconciledStart[] {
		return [...this.#outstandingStartsByRunId]
			.filter(([, outstanding]) => outstanding.failedReleases > 0)
			.map(([runId, outstanding]) => ({
				failedReleases: outstanding.failedReleases,
				quarantined: outstanding.quarantined,
				runId,
				surfaceId: outstanding.surfaceId,
			}));
	}

	/**
	 * The host did not acknowledge releasing `runId`. Retry with doubling
	 * delays, and after the limit quarantine the run's surface. A quarantined
	 * run is still released once an interval, so a host that comes back
	 * reconciles it with no caller left to ask. Only the host's acknowledgement
	 * (this retry, a stop naming the run, or `releaseRun`) reconciles the run.
	 */
	#noteFailedRelease(runId: string): void {
		const outstanding = this.#outstandingStartsByRunId.get(runId);
		if (!outstanding) {
			return;
		}
		outstanding.failedReleases += 1;
		if (outstanding.retry !== undefined) {
			clearTimeout(outstanding.retry);
			outstanding.retry = undefined;
		}
		if (outstanding.failedReleases >= this.#releaseRetryMaxAttempts) {
			outstanding.quarantined = true;
		}
		const unjitteredMs = outstanding.quarantined
			? Math.min(
					this.#releaseReconcileIntervalMs *
						2 ** (outstanding.failedReleases - this.#releaseRetryMaxAttempts),
					this.#releaseReconcileMaxIntervalMs,
				)
			: this.#releaseRetryBaseDelayMs * 2 ** (outstanding.failedReleases - 1);
		const delayMs = Math.round(
			unjitteredMs * (1 + RELEASE_RETRY_JITTER * (2 * this.#random() - 1)),
		);
		const timer = setTimeout(() => {
			outstanding.retry = undefined;
			if (this.#outstandingStartsByRunId.get(runId) === outstanding) {
				this.#releaseRunOnHost(runId).catch(() => undefined);
			}
		}, delayMs);
		timer.unref?.();
		outstanding.retry = timer;
	}

	/**
	 * One release request per run at a time. The reconcile timer, `releaseRun`,
	 * a stop and the start of the next run all join the request in flight, so
	 * only its own answer changes state: two requests could answer in either
	 * order, and a late failure must not reset the count or the timer that a
	 * success has just cleared.
	 */
	#releaseRunOnHost(runId: string, url = this.#runUrl(runId)): Promise<void> {
		const inFlight = this.#releasesInFlightByRunId.get(runId);
		if (inFlight) {
			return inFlight;
		}
		const outstanding = this.#outstandingFor(runId);
		const release: Promise<void> = this.#sendRunRelease(runId, outstanding, url).finally(() => {
			if (this.#releasesInFlightByRunId.get(runId) === release) {
				this.#releasesInFlightByRunId.delete(runId);
			}
		});
		this.#releasesInFlightByRunId.set(runId, release);
		return release;
	}

	/**
	 * The entry that watches `runId`'s release. A run with a ready lease has no
	 * entry, because its start was answered; but when its release fails the host
	 * still holds the browser, so the release is watched like an ambiguous start:
	 * retried, and quarantined if the host never acknowledges.
	 */
	#outstandingFor(runId: string): OutstandingStart | undefined {
		const existing = this.#outstandingStartsByRunId.get(runId);
		if (existing) {
			return existing;
		}
		const surfaceId = this.#surfaceIdsByRunId.get(runId);
		const record = surfaceId ? this.#leasesBySurfaceId.get(surfaceId) : undefined;
		if (!surfaceId || record?.runId !== runId) {
			return undefined;
		}
		const watched: OutstandingStart = {
			connectionId: record.connectionId,
			ambiguous: true,
			failedReleases: 0,
			quarantined: false,
			surface: record.surface,
			surfaceId,
		};
		this.#outstandingStartsByRunId.set(runId, watched);
		return watched;
	}

	async #sendRunRelease(
		runId: string,
		outstanding: OutstandingStart | undefined,
		url: string,
	): Promise<void> {
		try {
			await this.#requestNoContent("DELETE", url);
		} catch (error) {
			// A failure counts against the entry this request was sent for.
			if (outstanding && this.#outstandingStartsByRunId.get(runId) === outstanding) {
				this.#noteFailedRelease(runId);
			}
			throw error;
		}
		this.#forgetRun(runId);
	}

	/**
	 * An answer for a run that no longer owns the surface was not recorded. If
	 * the run is still outstanding, release it by its own id now. When the host
	 * cannot confirm, the run stays outstanding for the next start on the
	 * surface (or a stop naming the run) to retry.
	 */
	async #releaseIfStale(surfaceId: string, runId: string): Promise<void> {
		if (
			this.#outstandingStartsByRunId.get(runId)?.surfaceId !== surfaceId ||
			this.#leasesBySurfaceId.get(surfaceId)?.runId === runId
		) {
			return;
		}
		try {
			await this.releaseRun(runId);
		} catch {
			// Still outstanding: the retry reports a failure.
		}
	}

	#isBound(surfaceId: string, runId: string): boolean {
		return this.#pendingRunIdsBySurfaceId.get(surfaceId) === runId;
	}

	// The helpers below run after an awaited host request. While it ran,
	// the surface may have been bound to, or started for, another run, so each
	// removes only state that still belongs to `runId`.

	/** Drop `runId`'s pending binding of `surfaceId`. */
	#forgetBinding(surfaceId: string, runId: string): void {
		if (this.#isBound(surfaceId, runId)) {
			this.#pendingRunIdsBySurfaceId.delete(surfaceId);
			this.#privateDisplaySurfaceIds.delete(surfaceId);
		}
	}

	/** Drop `record`, the lease `runId` held on `surfaceId`, and the run's index entry. */
	#forgetLease(
		surfaceId: string,
		runId: string,
		record: HostLeaseRecord | undefined,
	): void {
		if (
			record?.runId === runId &&
			this.#leasesBySurfaceId.get(surfaceId) === record
		) {
			this.#leasesBySurfaceId.delete(surfaceId);
		}
		if (
			this.#surfaceIdsByRunId.get(runId) === surfaceId &&
			this.#leasesBySurfaceId.get(surfaceId)?.runId !== runId
		) {
			this.#surfaceIdsByRunId.delete(runId);
		}
	}

	/**
	 * Drop everything still held for `runId` once the host has released it. A
	 * start answered while the release ran recorded its lease after the
	 * release began, so this reads the run's state now instead of before the
	 * request.
	 */
	#forgetRun(runId: string): void {
		const outstanding = this.#outstandingStartsByRunId.get(runId);
		if (outstanding?.retry !== undefined) {
			clearTimeout(outstanding.retry);
		}
		this.#outstandingStartsByRunId.delete(runId);
		const surfaceId = this.#surfaceIdsByRunId.get(runId);
		if (surfaceId) {
			this.#forgetLease(
				surfaceId,
				runId,
				this.#leasesBySurfaceId.get(surfaceId),
			);
		}
		for (const [boundSurfaceId, boundRunId] of this.#pendingRunIdsBySurfaceId) {
			if (boundRunId === runId) {
				this.#forgetBinding(boundSurfaceId, runId);
			}
		}
	}

	/**
	 * Record a start's answer, unless the surface was released or bound to
	 * another run while the request ran. That answer belongs to a run that no
	 * longer owns the surface, so it is returned to its caller and not stored
	 * over the current run's state. Releasing a run makes the host drop any
	 * browser it still starts for it.
	 */
	#recordSurfaceIfStillBound(
		request: EnsureBrowserSurfaceRequest,
		runId: string,
		hostLease: HostSurfaceLeaseResponse | null,
	): BrowserSurface {
		const surface = this.#describeSurface(request, hostLease);
		if (!this.#isBound(request.surfaceId, runId)) {
			return surface;
		}
		this.#leasesBySurfaceId.set(request.surfaceId, {
			connectionId: request.surfaceSubjectId?.trim() ?? "",
			hostSurfaceId: hostLease?.surface_id ?? null,
			runId,
			surface,
		});
		this.#surfaceIdsByRunId.set(runId, request.surfaceId);
		return surface;
	}

	#describeSurface(
		request: EnsureBrowserSurfaceRequest,
		hostLease: HostSurfaceLeaseResponse | null,
	): BrowserSurface {
		const now = this.#now().toISOString();
		return {
			...(hostLease
				? { allocator_metadata: { host_surface_id: hostLease.surface_id } }
				: {}),
			backend: "neko",
			cdp_url: hostLease?.cdp_url ?? "",
			connector_id: request.connectorId,
			created_at: now,
			health: hostLease ? "ready" : "starting",
			last_used_at: now,
			profile_key: request.profileKey,
			// The host contract supplies CDP only. The legacy field is required by
			// the lease type, but an empty value prevents callers from mistaking CDP
			// for a browser-stream endpoint.
			stream_base_url: "",
			surface_id: request.surfaceId,
		};
	}

	/**
	 * A quarantined surface reports `unhealthy`, so the lease manager stops
	 * reusing it and takes a different surface for new runs.
	 */
	#statusOf(surfaceId: string): BrowserSurface | null {
		const surface =
			this.#leasesBySurfaceId.get(surfaceId)?.surface ??
			[...this.#outstandingStartsByRunId.values()].find(
				(outstanding) => outstanding.surfaceId === surfaceId,
			)?.surface;
		if (!surface) {
			return null;
		}
		return this.#isQuarantined(surfaceId)
			? { ...surface, health: "unhealthy" }
			: surface;
	}

	async getSurfaceStatus(surfaceId: string): Promise<BrowserSurface | null> {
		return this.#statusOf(surfaceId);
	}

	async listSurfaces(): Promise<BrowserSurface[]> {
		const surfaceIds = new Set([
			...this.#leasesBySurfaceId.keys(),
			...[...this.#outstandingStartsByRunId.values()]
				.filter((outstanding) => outstanding.quarantined)
				.map((outstanding) => outstanding.surfaceId),
		]);
		return [...surfaceIds].flatMap((surfaceId) => this.#statusOf(surfaceId) ?? []);
	}

	async releaseRun(runId: string): Promise<void> {
		await this.#releaseRunOnHost(runId);
		this.#lastStartFailureByRunId.delete(runId);
	}

	async stopSurface(
		request: HostStopBrowserSurfaceRequest,
	): Promise<BrowserSurface | null> {
		const record = this.#leasesBySurfaceId.get(request.surfaceId);
		// A stop on behalf of a run touches only that run's state. When the
		// surface now belongs to another run, or holds nothing, release the
		// stopping run by its own id (the host answers 204 for a run it does not
		// hold) and leave the record alone.
		if (request.runId !== undefined && record?.runId !== request.runId) {
			await this.releaseRun(request.runId);
			return null;
		}
		if (!record) {
			return null;
		}
		// A stop that read the surface earlier names the host lease it saw. If
		// the record now holds another lease, or none yet, the surface was
		// handed on and this stop is not for it.
		if (
			request.expectedHostSurfaceId !== undefined &&
			record.hostSurfaceId !== request.expectedHostSurfaceId
		) {
			return null;
		}
		// An unanswered start has no host surface id. Releasing its run makes
		// the host tear down that browser when the start completes, and refuse
		// the run from then on.
		// A ready lease is released through the same one request per run, so a
		// failed stop is watched and retried like any other release the host
		// does not acknowledge.
		await this.#releaseRunOnHost(
			record.runId,
			record.hostSurfaceId === null ? undefined : this.#leaseUrl(record.hostSurfaceId),
		);
		return { ...record.surface, health: "stopping" };
	}

	#leaseUrl(hostSurfaceId: string): string {
		return `${this.#leasesUrl()}/${encodeURIComponent(hostSurfaceId)}`;
	}

	#runUrl(runId: string): string {
		return `${this.#endpoint}/browser-surface/runs/${encodeURIComponent(runId)}`;
	}

	#leasesUrl(): string {
		return `${this.#endpoint}/browser-surface/leases`;
	}

	#requestJson(
		method: "POST",
		url: string,
		body: Record<string, unknown>,
		timeoutMs = this.#requestTimeoutMs,
	): Promise<unknown> {
		return this.#request(method, url, JSON.stringify(body), async (response) => {
			try {
				return await response.json();
			} catch (error) {
				// A connection cut while the answer is read is a transport failure, not bad JSON.
				if (transportCode(error) !== null) {
					throw error;
				}
				// The parse error can quote the answer, which the host controls: it is not kept.
				throw new HostBrowserSurfaceAllocatorError(
					"host_browser_surface_malformed_response",
					`host browser surface ${describeRequest(method, url)} returned invalid JSON`,
					{ effect: "unknown" },
				);
			}
		}, { timeoutMs });
	}

	async #requestNoContent(method: "DELETE", url: string): Promise<void> {
		// A 404 means the host no longer holds the lease (for example after a
		// host restart), so the release already happened. Treating it as an
		// error would leave the surface ready here and retry the DELETE forever.
		await this.#request(method, url, undefined, async () => undefined, {
			notFoundIsSuccess: true,
		});
	}

	/**
	 * Send one request and read its body within one deadline. Headers alone do
	 * not finish a request: a host that sends them and then stalls the body
	 * times out the same way as one that never answers.
	 */
	async #request<T>(
		method: "DELETE" | "POST",
		url: string,
		body: string | undefined,
		read: (response: FetchResponseLike) => Promise<T>,
		{ notFoundIsSuccess = false, timeoutMs = this.#requestTimeoutMs }: { notFoundIsSuccess?: boolean; timeoutMs?: number } = {},
	): Promise<T> {
		const controller = new AbortController();
		const timeout = setTimeout(
			() => controller.abort(),
			timeoutMs,
		);
		let delivered = false;
		try {
			const response = await this.#fetch(url, {
				headers: {
					Authorization: `Bearer ${this.#token}`,
					...(body ? { "Content-Type": "application/json" } : {}),
				},
				...(body ? { body } : {}),
				method,
				signal: controller.signal,
			});
			delivered = true;
			if (!response.ok && !(notFoundIsSuccess && response.status === 404)) {
				throw await beforeAbort(
					this.#buildHttpError(method, url, response),
					controller.signal,
				);
			}
			return await beforeAbort(read(response), controller.signal);
		} catch (error) {
			if (error instanceof HostBrowserSurfaceAllocatorError) {
				throw error;
			}
			if (controller.signal.aborted) {
				throw new HostBrowserSurfaceAllocatorError(
					"host_browser_surface_timeout",
					`host browser surface ${describeRequest(method, url)} timed out after ${timeoutMs}ms`,
					{ effect: "unknown" },
				);
			}
			// The one place a transport failure becomes a certainty. Only a
			// failure to connect proves the request was not delivered; a
			// connection that broke after it was sent, or while its answer was
			// read, may have been accepted.
			const code = transportCode(error);
			const neverDelivered = !delivered && code !== null && CONNECT_FAILURE_CODES.has(code);
			throw new HostBrowserSurfaceAllocatorError(
				"host_browser_surface_unreachable",
				`host browser surface ${describeRequest(method, url)} is unreachable${code ? ` (${code})` : ""}`,
				{ effect: neverDelivered ? "refused" : "unknown" },
			);
		} finally {
			clearTimeout(timeout);
		}
	}

	async #buildHttpError(
		method: "DELETE" | "POST",
		url: string,
		response: FetchResponseLike,
	): Promise<HostBrowserSurfaceAllocatorError> {
		const baseMessage = `host browser surface ${describeRequest(method, url)} returned HTTP ${response.status}`;
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			return new HostBrowserSurfaceAllocatorError(
				"host_browser_surface_http_error",
				baseMessage,
				{ effect: "unknown" },
			);
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			return new HostBrowserSurfaceAllocatorError(
				"host_browser_surface_http_error",
				baseMessage,
				{ effect: "unknown" },
			);
		}
		const code = (body as Record<string, unknown>).error;
		if (
			typeof code !== "string" ||
			!Object.hasOwn(KNOWN_HOST_FAILURES, code)
		) {
			return new HostBrowserSurfaceAllocatorError(
				"host_browser_surface_http_error",
				baseMessage,
				{ effect: "unknown" },
			);
		}
		const knownMessage = KNOWN_HOST_FAILURES[code] as string;
		// A recognised code gives the operator our wording. It never proves the host created nothing:
		// the host answers both of these codes while a child of this run may be left (see HostRequestEffect).
		return new HostBrowserSurfaceAllocatorError(
			"host_browser_surface_http_error",
			`${baseMessage}: ${code}: ${knownMessage}`,
			{ effect: "unknown", hostError: code, knownMessage },
		);
	}
}

/**
 * Name a request by its method and route, never by its address. The endpoint can carry userinfo, a host name and a
 * path an operator chose, and the id segment of a lease or run route names a run: none of that belongs in a message
 * that reaches logs and the console.
 */
function describeRequest(method: string, url: string): string {
	const route = /\/browser-surface\/(leases|runs)(\/|$)/.exec(url);
	if (!route) {
		return `${method} request`;
	}
	return `${method} /browser-surface/${route[1]}${route[2] === "/" ? "/:id" : ""}`;
}

/** Transport codes that Node's network stack and undici define. Any other code is not repeated. */
const KNOWN_TRANSPORT_CODES: ReadonlySet<string> = new Set([
	"EAI_AGAIN",
	"ECONNABORTED",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"EPIPE",
	"ETIMEDOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
]);

/** Codes that mean the connection to the host was never made, so the request was not delivered. */
const CONNECT_FAILURE_CODES: ReadonlySet<string> = new Set([
	"EAI_AGAIN",
	"ECONNREFUSED",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * The stable code of a transport error (for example ECONNREFUSED), when it has one of the plain form. The error's
 * message and cause chain name the address and are not used.
 */
function transportCode(error: unknown): string | null {
	for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string" && KNOWN_TRANSPORT_CODES.has(code)) {
			return code;
		}
		current = (current as { cause?: unknown }).cause;
	}
	return null;
}

function normalizeEndpoint(endpoint: string): string {
	const trimmed = endpoint.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		// The parse error carries the raw input (`input`), which can hold userinfo, so it is not kept as the cause.
		throw new HostBrowserSurfaceAllocatorError(
			"host_browser_surface_invalid_config",
			"host browser surface endpoint must be a valid http(s) URL; the value given is not a URL",
		);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		// Only the scheme is named: the address and any userinfo in it stay out of the message.
		throw new HostBrowserSurfaceAllocatorError(
			"host_browser_surface_invalid_config",
			`host browser surface endpoint must be a valid http(s) URL; got scheme "${parsed.protocol.slice(0, -1)}"`,
		);
	}
	return parsed.href.endsWith("/") ? parsed.href.slice(0, -1) : parsed.href;
}

function parseHostSurfaceLeaseResponse(
	value: unknown,
): HostSurfaceLeaseResponse {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new HostBrowserSurfaceAllocatorError(
			"host_browser_surface_malformed_response",
			"host browser surface lease response must be an object",
			{ effect: "unknown" },
		);
	}
	const response = value as Record<string, unknown>;
	const surfaceId = response.surface_id;
	const cdpUrl = response.cdp_url;
	const normalizedSurfaceId =
		typeof surfaceId === "string" ? surfaceId.trim() : "";
	const normalizedCdpUrl = typeof cdpUrl === "string" ? cdpUrl.trim() : "";
	if (!normalizedSurfaceId) {
		throw new HostBrowserSurfaceAllocatorError(
			"host_browser_surface_malformed_response",
			"host browser surface lease response must include surface_id",
			{ effect: "unknown" },
		);
	}
	if (!isHttpUrl(normalizedCdpUrl)) {
		throw new HostBrowserSurfaceAllocatorError(
			"host_browser_surface_malformed_response",
			"host browser surface lease response must include an http(s) cdp_url",
			{ effect: "unknown" },
		);
	}
	return { cdp_url: normalizedCdpUrl, surface_id: normalizedSurfaceId };
}

function isHttpUrl(value: string): boolean {
	try {
		const protocol = new URL(value).protocol;
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}
