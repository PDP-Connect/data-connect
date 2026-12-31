// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * In-process delivery worker for outbound client event subscriptions.
 *
 * Tickable: each `tick()` claims due queue rows, attempts delivery via the
 * injected HTTP transport, logs the attempt, and transitions queue / row
 * state per the delivery operation outcome. A timer drives ticks in
 * production; tests call `tick()` directly so they don't race with timers.
 */

import { isThisDeviceHost } from "./this-device-host.ts";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  type DeliveryDependencies,
  type DeliveryOutcome,
  executeDelivery,
} from "../operations/rs-client-event-deliver/index.ts";
import {
  createPinnedDispatcher,
  type DnsLookupAll,
  isGlobalUnicastAddress,
  resolveAllowedAddresses,
} from "./ssrf-guard.ts";
import {
  claimQueueDelivery,
  finishQueueDelivery,
  listDueQueue,
  type QueueRow,
} from "./stores/client-event-subscription-store.ts";
import { activePersonWhere, sqlAll } from "./stores/people-store.ts";

export type HttpTransport = (req: {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
}) => Promise<{
  statusCode: number | null;
  bodyText: string | null;
  errorMessage: string | null;
  latencyMs: number;
  responseHeaders?: Readonly<Record<string, string>>;
}>;

const RESPONSE_WINDOW_MS = 10_000;
const LOOKUP_WINDOW_MS = 5_000;

// Injectable seams so the SSRF guard is unit-testable without real DNS, mirroring
// `fetchCimdDocument`'s `dnsLookupImpl` seam in `cimd.js`. `DnsLookupAll` is
// shared with ssrf-guard.js's own signature (see ssrf-guard.d.ts).
export interface HttpTransportDeps {
  dnsLookupImpl?: DnsLookupAll;
  isGlobalUnicastAddressImpl?: (ip: string) => boolean;
  lookupTimeout?: (milliseconds: number) => AbortSignal;
  fetchImpl?: typeof fetch;
}

// The sanctioned local-development callback exception. Create-time validation
// (`validateCallbackUrl` in operations/as-client-event-subscriptions/index.ts)
// asks the same `isThisDeviceHost` question: plain http reaches only this
// device's literal loopback hosts, so a `169.254.x`/rebinding attacker cannot
// enter through this path — it is not an
// SSRF vector and MUST stay reachable (the e2e delivery tests post to a real
// loopback receiver). The SSRF vector is exclusively a public-looking callback
// whose host resolves/rebinds to a forbidden address; that is what we guard.

function isSanctionedLocalDevCallback(u: URL): boolean {
  return u.protocol === "http:" && isThisDeviceHost(u.hostname);
}

type SsrfGuardResult =
  | { kind: "blocked"; reason: string }
  | { kind: "exempt" }
  | { kind: "pinned"; addresses: readonly string[] };

/**
 * SSRF guard applied at delivery time (not only at subscription-create time), so a
 * callback host that resolves — or DNS-rebinds — to a forbidden address after
 * creation cannot be reached. Resolution and address classification are shared
 * with `cimd.js` via `ssrf-guard.js` (`resolveAllowedAddresses`) rather than a
 * parallel implementation. The sanctioned local-dev callback exception (http +
 * literal loopback host) is skipped, matching create-time validation — that
 * policy is local to delivery and does not belong in the shared module.
 *
 * On success, returns the exact resolved addresses that passed validation so the
 * caller can pin the outbound connection to them (`createPinnedDispatcher`) — the
 * checked address and the connected address must be the same value, not just the
 * same hostname.
 */
async function checkSsrfGuard(
  url: string,
  dnsLookupImpl: DnsLookupAll,
  isGlobalUnicastAddressImpl: (ip: string) => boolean
): Promise<SsrfGuardResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: "blocked", reason: "callback_url is not a valid URL" };
  }
  if (isSanctionedLocalDevCallback(parsed)) {
    return { kind: "exempt" };
  }
  const resolved = await resolveAllowedAddresses(parsed.hostname, { dnsLookupImpl, isGlobalUnicastAddressImpl });
  if (!resolved.ok) {
    switch (resolved.kind) {
      case "dns_failed":
        return { kind: "blocked", reason: `DNS resolution failed for ${parsed.hostname}` };
      case "no_addresses":
        return { kind: "blocked", reason: `DNS resolution returned no addresses for ${parsed.hostname}` };
      case "too_many_addresses":
        return {
          kind: "blocked",
          reason: `callback host ${parsed.hostname} resolved to ${resolved.count} addresses, exceeding the bound of ${resolved.max}`,
        };
      case "forbidden_address":
        return {
          kind: "blocked",
          reason: `callback host ${parsed.hostname} resolves to a non-public address ${resolved.address}`,
        };
    }
  }
  return { addresses: resolved.addresses, kind: "pinned" };
}

export const defaultHttpTransport = async (
  { url, method, headers, body }: Parameters<HttpTransport>[0],
  deps: HttpTransportDeps = {},
  beforeDispatch?: () => Promise<void>
): ReturnType<HttpTransport> => {
  const dnsLookupImpl = deps.dnsLookupImpl ?? (dnsLookup as unknown as DnsLookupAll);
  const isGlobalUnicastAddressImpl = deps.isGlobalUnicastAddressImpl ?? isGlobalUnicastAddress;
  const start = Date.now();
  const signal = (deps.lookupTimeout ?? AbortSignal.timeout)(LOOKUP_WINDOW_MS);
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<SsrfGuardResult>((resolve) => {
    onAbort = () => resolve({ kind: "blocked", reason: "DNS resolution timed out" });
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  let guard: SsrfGuardResult;
  try {
    guard = await Promise.race([checkSsrfGuard(url, dnsLookupImpl, isGlobalUnicastAddressImpl), timeout]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  if (guard.kind === "blocked") {
    return {
      bodyText: null,
      errorMessage: `delivery blocked: ${guard.reason}`,
      latencyMs: Date.now() - start,
      statusCode: null,
    };
  }
  // DNS can take time. Check again before opening the connection, outside
  // the transport error handler so refusal isn't treated as a failed send.
  await beforeDispatch?.();
  // For the exempt (sanctioned local-dev) case, no addresses were validated, so
  // no dispatcher is pinned — the connection uses default resolution, matching
  // the pre-guard behavior for that narrow, non-SSRF-reachable exception.
  const dispatcher = guard.kind === "pinned" ? createPinnedDispatcher(guard.addresses) : undefined;
  try {
    // `dispatcher` is typed via Node's bundled undici-types, a structurally
    // identical but nominally distinct package from the `undici` npm dependency
    // that provides `Agent` here; the runtime object satisfies the interface.
    const resp = await (deps.fetchImpl ?? fetch)(url, {
      body,
      headers,
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(RESPONSE_WINDOW_MS),
      ...(dispatcher ? { dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]> } : {}),
    });
    const text = await resp.text();
    // Capture headers the operation layer needs for throttle scheduling.
    const responseHeaders: Record<string, string> = {};
    const retryAfter = resp.headers.get("retry-after");
    if (retryAfter !== null) {
      responseHeaders["retry-after"] = retryAfter;
    }
    return {
      bodyText: text,
      errorMessage: null,
      latencyMs: Date.now() - start,
      responseHeaders,
      statusCode: resp.status,
    };
  } catch (err) {
    return {
      bodyText: null,
      errorMessage: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - start,
      statusCode: null,
    };
  } finally {
    if (dispatcher) {
      // Fire-and-forget: don't block the response on pool teardown, and don't
      // let a close error surface as a delivery failure.
      dispatcher.close().catch(() => {
        // Pool teardown errors are not delivery failures; nothing to do.
      });
    }
  }
};

export interface DeliveryWorkerOptions {
  readonly beginTick?: () => () => void;
  readonly afterClaimForTest?: () => Promise<void>;
  readonly beforeSendForTest?: () => Promise<void>;
  readonly beforeSubscriptionTransitionForTest?: () => Promise<void>;
  readonly defaultTransportDeps?: HttpTransportDeps;
  readonly nowMs?: () => number;
  readonly randomJitterFactor?: () => number;
  readonly tickIntervalMs?: number;
  readonly transport?: HttpTransport;
}

export interface DeliveryWorker {
  readonly isRunning: () => boolean;
  readonly start: () => void;
  readonly stop: () => Promise<void>;
  readonly tick: () => Promise<{ readonly attempted: number; readonly outcomes: readonly DeliveryOutcome[] }>;
}

export function createDeliveryWorker(opts: DeliveryWorkerOptions = {}): DeliveryWorker {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const transport = opts.transport;
  const interval = opts.tickIntervalMs ?? 5000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let inFlightDone = Promise.resolve();
  // biome-ignore lint/suspicious/noEmptyBlockStatements: The empty handler intentionally absorbs this best-effort cleanup failure.
  let finishInFlight = (): void => {};
  let stopping = false;
  async function mayDeliver(row: QueueRow, claimId: string): Promise<boolean> {
    const [subscription] = await sqlAll<{ status: string }>(
      `SELECT s.status FROM client_event_subscriptions s
       LEFT JOIN people p ON p.subject_id = s.subject_id
       WHERE s.subscription_id = ? AND s.subject_id = ? AND s.callback_url = ?
         AND ${activePersonWhere("p")}
         AND EXISTS (
           SELECT 1 FROM client_event_queue q WHERE q.queue_id = ? AND q.subscription_id = s.subscription_id
             AND q.status = 'pending' AND q.delivery_claim_id = ? AND q.delivery_claim_until > ?
         )`,
      [row.subscription_id, row.subject_id, row.callback_url, row.queue_id, claimId, new Date(nowMs()).toISOString()]
    );
    return subscription?.status === row.subscription_status;
  }

  async function processOne(row: QueueRow, claimId: string): Promise<DeliveryOutcome | null> {
    if (opts.afterClaimForTest) await opts.afterClaimForTest();
    const inactive = new Error("person_inactive_before_send");
    const requireLiveClaim = async () => {
      if (!(await mayDeliver(row, claimId))) throw inactive;
    };
    const deliveryDeps: DeliveryDependencies = {
      nowIso: () => new Date(nowMs()).toISOString(),
      nowSeconds: () => Math.floor(nowMs() / 1000),
      request: async (request) => {
        await requireLiveClaim();
        return transport ? transport(request) : defaultHttpTransport(request, opts.defaultTransportDeps, requireLiveClaim);
      },
      ...(opts.randomJitterFactor ? { randomJitterFactor: opts.randomJitterFactor } : {}),
    };
    if (!(await mayDeliver(row, claimId))) {
      await dropRow(row, claimId, "person_inactive");
      return null;
    }
    await opts.beforeSendForTest?.();
    let result: DeliveryOutcome;
    try {
      result = await executeDelivery(
        {
          attemptCount: row.attempt_count,
          callbackUrl: row.callback_url,
          eventId: row.event_id,
          eventType: row.event_type,
          payloadJson: row.payload_json,
          queueId: row.queue_id,
          secret: row.secret_text,
          subscriptionId: row.subscription_id,
          verificationChallenge: row.verification_challenge,
        },
        deliveryDeps
      );
    } catch (error) {
      if (error !== inactive) throw error;
      await dropRow(row, claimId, "person_inactive");
      return null;
    }
    if (!(await mayDeliver(row, claimId))) {
      await dropRow(row, claimId, "person_inactive");
      return null;
    }
    const outcome = result;
    const delivered = outcome.kind === "delivered" || outcome.kind === "verified";
    const reschedule = outcome.kind === "retry" || outcome.kind === "throttle";
    const subscriptionStatus = statusAfterDelivery(row, outcome);
    if (subscriptionStatus) await opts.beforeSubscriptionTransitionForTest?.();
    const attemptedAt = new Date(nowMs()).toISOString();
    const committed = await finishQueueDelivery(row, claimId, attemptedAt, {
      attemptCount: delivered ? row.attempt_count + 1 : outcome.attemptCount,
      nextAttemptAt: reschedule ? outcome.nextAttemptIso : attemptedAt,
      status: delivered ? "delivered" : reschedule ? "pending" : "final_failure",
      lastError: delivered ? null : outcome.error,
      ...(subscriptionStatus ? { subscriptionStatus } : {}),
      attempt: {
        statusCode: outcome.statusCode,
        ok: delivered,
        latencyMs: outcome.latencyMs,
        responseSnippet: outcome.bodyText,
      },
    });
    return committed ? outcome : null;
  }

  function statusAfterDelivery(row: QueueRow, outcome: DeliveryOutcome): "active" | "disabled_failure" | undefined {
    if (outcome.kind === "verified" && row.subscription_status === "pending_verification") return "active";
    if (
      (outcome.kind === "permanent_failure" || outcome.kind === "final_failure") &&
      (row.subscription_status === "active" || row.subscription_status === "pending_verification")
    ) return "disabled_failure";
    return undefined;
  }

  // Classifies a queue row into one of three pre-delivery dispositions. The
  // table is the spec; this function makes the table local and exhaustive so
  // the tick loop only orchestrates I/O around it.
  type RowDisposition =
    | { kind: "deliver" }
    | { kind: "skip" }
    | { kind: "drop"; reason: "subscription_inactive" | "subscription_revoked" | "subscription_disabled" };

  function classifyRow(row: QueueRow): RowDisposition {
    if (row.subscription_status === "deleted") {
      return { kind: "drop", reason: "subscription_inactive" };
    }
    if (row.subscription_status === "disabled_revoked") {
      return row.event_type === "pdpp.grant.revoked"
        ? { kind: "deliver" }
        : { kind: "drop", reason: "subscription_revoked" };
    }
    if (row.subscription_status === "pending_verification") {
      return row.event_type === "pdpp.subscription.verify" ? { kind: "deliver" } : { kind: "skip" };
    }
    if (row.subscription_status === "disabled" || row.subscription_status === "disabled_failure") {
      return row.event_type === "pdpp.subscription.verify"
        ? { kind: "deliver" }
        : { kind: "drop", reason: "subscription_disabled" };
    }
    return { kind: "deliver" };
  }

  async function dropRow(row: QueueRow, claimId: string, reason: string): Promise<void> {
    const now = new Date(nowMs()).toISOString();
    await finishQueueDelivery(row, claimId, now, {
      attemptCount: row.attempt_count, nextAttemptAt: now, status: "dropped", lastError: reason,
    });
  }

  async function tickInternal(): Promise<{ attempted: number; outcomes: DeliveryOutcome[] }> {
    if ([inFlight, stopping].includes(true)) {
      return { attempted: 0, outcomes: [] };
    }
    inFlight = true;
    inFlightDone = new Promise<void>((resolve) => {
      finishInFlight = resolve;
    });
    const done = opts.beginTick?.();
    try {
      const due = await listDueQueue(new Date(nowMs()).toISOString());
      const outcomes: DeliveryOutcome[] = [];
      for (const row of due) {
        const disposition = classifyRow(row);
        if (disposition.kind === "skip") {
          continue;
        }
        const claimId = await claimQueueDelivery(row, nowMs());
        if (!claimId) continue;
        if (disposition.kind === "drop") {
          // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
          await dropRow(row, claimId, disposition.reason);
          continue;
        }
        const outcome = await processOne(row, claimId);
        if (outcome) outcomes.push(outcome);
      }
      return { attempted: outcomes.length, outcomes };
    } finally {
      done?.();
      inFlight = false;
      finishInFlight();
    }
  }

  return {
    isRunning: () => timer !== null,
    start(): void {
      if (timer) {
        return;
      }
      stopping = false;
      timer = setInterval(() => {
        tickInternal().catch(() => {
          /* ignored; surfaced via attempt log */
        });
      }, interval);
      if (typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
    },
    async stop(): Promise<void> {
      stopping = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await inFlightDone;
    },
    tick: tickInternal,
  };
}

let defaultWorker: DeliveryWorker | null = null;
let defaultWorkerLeaseCount = 0;
const defaultTickObservers = new Map<() => () => void, number>();

export function getDefaultDeliveryWorker(): DeliveryWorker {
  if (!defaultWorker) {
    defaultWorker = createDeliveryWorker({
      beginTick() {
        const ends = [...defaultTickObservers.keys()].map(begin => begin());
        return () => ends.forEach(end => end());
      },
    });
  }
  return defaultWorker;
}

export interface DefaultDeliveryWorkerLease {
  readonly release: () => Promise<void>;
  readonly worker: DeliveryWorker;
}

export function acquireDefaultDeliveryWorker(beginTick?: () => () => void): DefaultDeliveryWorkerLease {
  const worker = getDefaultDeliveryWorker();
  if (beginTick) defaultTickObservers.set(beginTick, (defaultTickObservers.get(beginTick) ?? 0) + 1);
  defaultWorkerLeaseCount += 1;
  worker.start();
  let released = false;
  let releaseDone = Promise.resolve();
  return {
    release(): Promise<void> {
      if (released) {
        return releaseDone;
      }
      released = true;
      if (beginTick) {
        const leases = defaultTickObservers.get(beginTick) ?? 0;
        if (leases <= 1) defaultTickObservers.delete(beginTick);
        else defaultTickObservers.set(beginTick, leases - 1);
      }
      defaultWorkerLeaseCount -= 1;
      if (defaultWorkerLeaseCount === 0) {
        releaseDone = worker.stop();
      }
      return releaseDone;
    },
    worker,
  };
}
