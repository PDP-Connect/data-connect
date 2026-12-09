// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Staying on: an address the owner turned on stays on until they turn it off, and comes back by
// itself after DataConnect restarts. The relay library re-establishes the route (`forward`); this
// module keeps the owner's saved choice, starts the library at boot, keeps the route's proof fresh,
// and answers the one status question every page asks.
//
// Scope (relay library 0.5.11): only a way that `forward` itself would choose for this request is
// carried here: a session route on the public internet over HTTPS that needs no account. Every other
// way keeps the earlier behaviour and does not come back after a restart. The rule reads the way's
// own facts, never its name.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ForwardRoute,
  Handle,
  OriginAcknowledgmentReply,
  OriginAcknowledgmentRequest,
  Query,
  RouteView as Route,
  Candidate as RouteCandidate,
} from "@tnunamak/gozar";
import { ReachabilityError } from "./approvals.ts";
import type { ForwardSnapshot } from "./forward-adapter.ts";
import { ForwardAdapter } from "./forward-adapter.ts";

/** The managed service name the library keys its own state by. One per DataConnect home. */
export const STAY_ON_APP = "dataconnect";
/** How often the carried route's proof is renewed. The library's observed proof lasts 15 s. */
export const STAY_ON_PROOF_MS = 5000;
/** At boot, how often and how many times to look for the app's own listener before saying it is off. */
const LISTENER_RETRY_MS = 2000;
const LISTENER_ATTEMPTS = 30;

/** What the owner approved when they turned the address on. Cleared only when they turn it off. */
export interface StayIntent {
  disclosureRevision: string;
  facts: unknown[];
  on: true;
  providerId: string;
  since: string;
  target: string;
}

interface IntentRead {
  intent: StayIntent | null;
  unreadable: boolean;
}

function parseIntent(text: string): IntentRead {
  try {
    const value = JSON.parse(text) as Partial<StayIntent>;
    const valid =
      value?.on === true &&
      typeof value.providerId === "string" &&
      value.providerId.length > 0 &&
      typeof value.target === "string" &&
      typeof value.disclosureRevision === "string" &&
      Array.isArray(value.facts) &&
      typeof value.since === "string";
    return valid ? { intent: value as StayIntent, unreadable: false } : { intent: null, unreadable: true };
  } catch {
    return { intent: null, unreadable: true };
  }
}

export class StayIntentFile {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  async read(): Promise<IntentRead> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      return { intent: null, unreadable: (error as { code?: string }).code !== "ENOENT" };
    }
    return parseIntent(text);
  }
  /** The same read, at construction, so the first status a page reads already knows the saved choice. */
  readNow(): IntentRead {
    try {
      return parseIntent(readFileSync(this.path, "utf8"));
    } catch (error) {
      return { intent: null, unreadable: (error as { code?: string }).code !== "ENOENT" };
    }
  }
  async save(intent: StayIntent): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(intent), { mode: 0o600 });
    await rename(temporary, this.path);
  }
  async clear(): Promise<void> {
    await rm(this.path, { force: true });
  }
}

export const stayIntentFile = (stateDir: string) => new StayIntentFile(join(stateDir, "stay-on.json"));

/**
 * The app never says an address is on for longer than its last passing check plus this interval:
 * the check runs every 5 s, so two missed checks and two seconds of margin.
 */
export const STAY_ON_TRUST_MS = 12_000;

/** The app's own checks of the carried address: the last that passed (and for which address), the last that failed. */
export interface StayChecks {
  failedAt: number | null;
  passed: { at: number; url: string } | null;
}

/**
 * The one status every page reads. "returning" is "Turning on again…"; "off-since" is "Off since
 * <time>. <reason>" with one button; "needs-you" is a changed approval the owner must look at.
 */
export type StayOnStatus =
  | { state: "off" }
  | { state: "returning"; since: string | null }
  | { state: "on"; address: string; changedFrom: string | null }
  | { state: "needs-you"; reason: "approval-changed" | "setup" }
  /** `oldAddress`: the last address that passed its check, which no longer works; shown, never offered to copy. */
  | { state: "off-since"; since: string; cause: string; oldAddress: string | null }
  | { state: "cleanup-unconfirmed" };

const isoOf = (ms: number) => new Date(ms).toISOString();

const originOf = (url: string) => URL.parse(url)?.origin ?? url;

/**
 * `address` is the last address the library published in this run (kept through a brief outage of
 * its own watch). The app's own check through that address decides "on"; the library's down signal
 * alone never does, because under 0.5.11 its watch can report down while the address answers.
 */
export function stayOnStatus(
  read: IntentRead & { at: string },
  snapshot: ForwardSnapshot,
  checks: StayChecks,
  now: number,
  address: string | null
): StayOnStatus {
  if (read.unreadable) {
    return { state: "off-since", since: read.at, cause: "saved_choice_unreadable", oldAddress: null };
  }
  if (snapshot.status === "cleanup-unconfirmed") {
    return { state: "cleanup-unconfirmed" };
  }
  if (!read.intent) {
    return { state: "off" };
  }
  if (snapshot.status === "needs-you") {
    return { state: "needs-you", reason: snapshot.step?.kind === "approve" ? "approval-changed" : "setup" };
  }
  const { passed, failedAt } = checks;
  const oldAddress = passed?.url ?? null;
  if (snapshot.status === "down" && !snapshot.down?.retrying) {
    return {
      state: "off-since",
      since: snapshot.down?.since ?? read.at,
      cause: snapshot.down?.cause ?? "provider_unavailable",
      oldAddress,
    };
  }
  // A failed check of the address speaks at once, whatever the library still believes.
  if (failedAt !== null && (!passed || failedAt > passed.at)) {
    return { state: "off-since", since: isoOf(failedAt), cause: "address_stopped", oldAddress };
  }
  const current = snapshot.address?.url ?? (snapshot.status === "down" ? address : null);
  // Not published, or published but not yet checked by the app (a new or changed address): not on yet.
  if (!(current && passed) || passed.url !== originOf(current)) {
    return { state: "returning", since: snapshot.down?.since ?? null };
  }
  if (now - passed.at > STAY_ON_TRUST_MS) {
    return { state: "off-since", since: isoOf(passed.at + STAY_ON_TRUST_MS), cause: "not_confirmed", oldAddress };
  }
  return {
    state: "on",
    address: originOf(current),
    changedFrom:
      snapshot.change && originOf(snapshot.change.to) === originOf(current) ? originOf(snapshot.change.from) : null,
  };
}

/** A way the library's `forward` carries for this request, read from the way's own facts. */
export function carriedWay(
  candidate: Pick<RouteCandidate, "ownership" | "properties">,
  usage: Query["usage"]
): boolean {
  return (
    usage.kind === "session" &&
    candidate.ownership === "gozar-owned" &&
    candidate.properties.reach === "internet" &&
    candidate.properties.transport === "https" &&
    candidate.properties.needsAccount === false
  );
}

interface Api {
  forward: (request: {
    app: string;
    port: number;
    policy?: { accounts?: "existing-only"; lifetime?: "session" };
  }) => Promise<ForwardRoute>;
  listRoutes: (request: { home: string; owner?: string }) => Promise<{ routes: Route[] }>;
  routeStatus: (request: { home: string; handle: Handle }) => Promise<Route>;
}

interface StayOnDeps {
  api: Api;
  currentTarget: () => Promise<string>;
  home: string;
  intents: StayIntentFile;
  now?: () => number;
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const sameFacts = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const portOf = (target: string) => Number(target.slice(target.lastIndexOf(":") + 1));
const live = (route: Route) => route.cleanup.state === "none" && route.state !== "released";

export class StayOn {
  readonly owner = `forward:${STAY_ON_APP}`;
  private readonly adapter: ForwardAdapter;
  private read: IntentRead & { at: string } = { intent: null, unreadable: false, at: new Date(0).toISOString() };
  private runTarget: string | null = null;
  private route: Route | null = null;
  private checks: StayChecks = { passed: null, failedAt: null };
  /** The last address the library published in this run; null when the run ends. */
  private address: string | null = null;
  private readonly acknowledged = new Map<string, string>();
  private loop: AbortController | null = null;

  private readonly deps: StayOnDeps;

  constructor(deps: StayOnDeps) {
    this.deps = deps;
    this.adapter = new ForwardAdapter(deps.api.forward, STAY_ON_APP, () => this.now());
    this.adapter.on("snapshot", (snapshot) => {
      if (snapshot.address) {
        this.address = snapshot.address.url;
      } else if (snapshot.status !== "down") {
        this.address = null;
      }
    });
    // A saved choice reads "Turning on again" from the first moment, before resume() runs.
    this.read = { ...deps.intents.readNow(), at: this.iso() };
    if (this.read.intent) {
      this.adapter.hold();
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  status(): StayOnStatus {
    return stayOnStatus(this.read, this.adapter.snapshot(), this.checks, this.now(), this.address);
  }
  snapshot(): ForwardSnapshot {
    return this.adapter.snapshot();
  }
  on(listener: (snapshot: ForwardSnapshot) => void): () => void {
    return this.adapter.on("snapshot", listener);
  }
  /** The carried route as the library last proved it, for the page's route list. */
  currentRoute(): Route | null {
    return this.route;
  }
  owns(id: string): boolean {
    return this.route?.handle.id === id;
  }
  /** True while a saved choice or a run holds the one address this host offers. */
  active(): boolean {
    return this.read.intent !== null || !["off"].includes(this.adapter.snapshot().status);
  }

  /** Turn on from an approved review. Resolves with the published route, or throws and saves nothing. */
  async turnOn(review: { candidate: RouteCandidate; query: Query }): Promise<Route> {
    const { candidate, query } = review;
    if (!carriedWay(candidate, query.usage)) {
      throw new ReachabilityError("unsupported");
    }
    const intent: StayIntent = {
      on: true,
      providerId: candidate.providerId,
      target: query.target,
      disclosureRevision: candidate.disclosure.revision,
      facts: structuredClone(candidate.consent.facts ?? []),
      since: this.iso(),
    };
    await this.deps.intents.save(intent);
    this.read = { intent, unreadable: false, at: this.iso() };
    try {
      return await this.establish(query.target, true);
    } catch (error) {
      await this.forget();
      throw error;
    }
  }

  /** At boot: bring back an address the owner left on, inside what they approved. Never throws. */
  async resume(): Promise<void> {
    this.read = { ...(await this.deps.intents.read()), at: this.iso() };
    if (!this.read.intent) {
      return;
    }
    this.adapter.hold();
    const pause = this.deps.pause ?? defaultPause;
    const waiting = new AbortController();
    let target: string | null = null;
    let cause = "host_supervisor_unavailable";
    // The app's own listener can start after this server: wait for it, bounded.
    for (let attempt = 0; attempt < LISTENER_ATTEMPTS && this.read.intent; attempt++) {
      try {
        target = await this.deps.currentTarget();
        break;
      } catch (error) {
        cause = (error as { code?: string }).code ?? cause;
        await pause(LISTENER_RETRY_MS, waiting.signal);
      }
    }
    if (!this.read.intent) {
      return;
    }
    if (target === null) {
      this.adapter.fail(cause);
      return;
    }
    await this.establish(target, false).catch(() => undefined);
  }

  /** The owner turned it off: forget the choice first, then close. */
  async turnOff(): Promise<Route> {
    const last = this.route;
    await this.deps.intents.clear();
    this.read = { intent: null, unreadable: false, at: this.iso() };
    this.stopProof();
    let confirmed = true;
    try {
      await this.adapter.stop();
    } catch {
      confirmed = false;
    }
    this.acknowledged.clear();
    this.runTarget = null;
    this.route = null;
    this.checks = { passed: null, failedAt: null };
    if (!last) {
      throw new ReachabilityError("route_generation_mismatch");
    }
    return {
      ...last,
      published: null,
      state: confirmed ? "released" : last.state,
      cleanup: { ...last.cleanup, state: confirmed ? "confirmed" : "unconfirmed" },
    } as Route;
  }

  /** The app is shutting down: close the route and keep the choice, so the next start brings it back. */
  async shutdown(deadlineMs: number): Promise<void> {
    this.stopProof();
    await this.adapter.release(deadlineMs);
    this.route = null;
  }

  /**
   * The narrow exception to "acknowledge only calls this host opened": the library's managed run
   * allocates and re-proves under its own owner, with operation ids the host never sees. Admitted
   * only for that owner, this home, the target this run publishes, the way the owner chose, a
   * session route, and only while the saved choice is on. Returns null for any other owner.
   */
  acknowledge(request: OriginAcknowledgmentRequest): OriginAcknowledgmentReply | null {
    if (request.owner !== this.owner) {
      return null;
    }
    const intent = this.read.intent;
    if (
      !intent ||
      this.runTarget === null ||
      request.home !== this.deps.home ||
      request.target !== this.runTarget ||
      request.providerId !== intent.providerId ||
      request.handle.kind !== "session" ||
      !request.attemptId ||
      !URL.canParse(request.origin)
    ) {
      throw new ReachabilityError("origin_acknowledgment_scope_mismatch");
    }
    this.acknowledged.set(`${request.handle.id}#${request.handle.generation}`, request.origin);
    return {
      acknowledged: true,
      origin: request.origin,
      handle: { id: request.handle.id, generation: request.handle.generation },
      attemptId: request.attemptId,
    };
  }

  approvesAuthority(authority: string): boolean {
    if (!this.read.intent) {
      return false;
    }
    return [...this.acknowledged.values()].some((origin) => URL.parse(origin)?.host === authority);
  }

  /** The carried address while the status says on (a passing check within STAY_ON_TRUST_MS); null otherwise. */
  publishedOrigin(now = this.now()): string | null {
    const route = this.route;
    if (
      !route?.published ||
      stayOnStatus(this.read, this.adapter.snapshot(), this.checks, now, this.address).state !== "on"
    ) {
      return null;
    }
    const origin = URL.parse(route.published);
    return origin?.protocol === "https:" ? origin.origin : null;
  }

  /** Re-proves the carried route now (the page's Check). */
  async check(): Promise<Route> {
    const route = await this.prove();
    if (!route) {
      throw new ReachabilityError("route_not_found");
    }
    return route;
  }

  private async establish(target: string, ownerPresent: boolean): Promise<Route> {
    const intent = this.read.intent!;
    // A run parked on a step from boot is answered, not started again beside itself.
    if (this.adapter.snapshot().status !== "needs-you" || !this.adapter.pendingAction()) {
      this.runTarget = target;
      await this.adapter.start(portOf(target));
    }
    const pending = this.adapter.pendingAction();
    if (pending) {
      // The library asks again only when its own saved approval does not cover this exact request.
      // What the owner approved is reused only when the way's disclosure and facts are unchanged.
      const unchanged =
        pending.step === "approve-route" &&
        pending.disclosure?.revision === intent.disclosureRevision &&
        sameFacts(pending.facts, intent.facts);
      if (!unchanged) {
        if (!ownerPresent) {
          throw new ReachabilityError("consent_changed");
        }
        await this.adapter.answer(pending.step, false).catch(() => undefined);
        throw new ReachabilityError("candidate_stale");
      }
      await this.adapter.answer(pending.step, true).catch(() => undefined);
    }
    const snapshot = this.adapter.snapshot();
    if (snapshot.status !== "on") {
      throw new ReachabilityError(snapshot.down?.cause ?? "provider_unavailable");
    }
    if (snapshot.way?.id !== intent.providerId) {
      // The library chose another way than the owner did: nothing stays published under their choice.
      await this.adapter.stop().catch(() => undefined);
      throw new ReachabilityError("candidate_stale");
    }
    if (intent.target !== target) {
      const moved = { ...intent, target };
      await this.deps.intents.save(moved);
      this.read = { ...this.read, intent: moved };
    }
    const route = await this.prove();
    this.startProof();
    if (!route) {
      throw new ReachabilityError("route_not_found");
    }
    return route;
  }

  /** Reads the one live route of the managed run and proves it through the library: the app's own check. */
  private async prove(): Promise<Route | null> {
    let proved: Route | null = null;
    try {
      const { routes } = await this.deps.api.listRoutes({ home: this.deps.home, owner: this.owner });
      const current = routes.filter(live).sort((a, b) => b.handle.generation - a.handle.generation)[0];
      if (current) {
        proved = await this.deps.api.routeStatus({ home: this.deps.home, handle: current.handle });
      }
    } catch {
      proved = null;
    }
    const at = this.now();
    if (proved && proved.state === "usable" && proved.verification.status === "verified" && proved.published) {
      this.route = proved;
      this.checks = { ...this.checks, passed: { at, url: URL.parse(proved.published)?.origin ?? proved.published } };
    } else {
      if (proved) {
        this.route = proved;
      }
      this.checks = { ...this.checks, failedAt: at };
    }
    this.adapter.touch();
    return proved;
  }

  private startProof(): void {
    this.stopProof();
    const loop = new AbortController();
    this.loop = loop;
    const pause = this.deps.pause ?? defaultPause;
    void (async () => {
      while (!loop.signal.aborted) {
        await pause(STAY_ON_PROOF_MS, loop.signal);
        if (loop.signal.aborted) {
          return;
        }
        await this.prove();
      }
    })();
  }

  private stopProof(): void {
    this.loop?.abort();
    this.loop = null;
  }

  private async forget(): Promise<void> {
    this.stopProof();
    await this.deps.intents.clear().catch(() => undefined);
    this.read = { intent: null, unreadable: false, at: this.iso() };
    this.runTarget = null;
    this.acknowledged.clear();
    this.checks = { passed: null, failedAt: null };
  }
}

function defaultPause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}
