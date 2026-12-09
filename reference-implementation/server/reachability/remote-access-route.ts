// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Remote access is one managed route of the relay library (`forward.start`). The library owns the way
// the route is opened, its steps, approvals, proof, recovery, restart and cleanup, and says all of it in
// one status object (the snapshot). This module only adds what is DataConnect's own: the gates in front
// of every change (an owner password, the saved posture, the live listener), the way the owner chose
// (the library keeps the route's intent but not the chosen way), and the answers the rest of the server
// asks of remote access: which addresses it may name, and whether a request may come from outside.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  ManagedRoute,
  OriginAcknowledgmentReply,
  OriginAcknowledgmentRequest,
  RouteAnswer,
  RouteExposure,
  RouteSnapshot,
  RouteWay,
  RouteWayAbsence,
  createGozar,
} from "@tnunamak/gozar";
import { ReachabilityError } from "./approvals.ts";
import { type AddressMemory, provenOn, type StayOnStatus, stayOnStatus } from "./stay-on.ts";

/** How long a shutdown waits for the library to hand the route back, inside the supervisor's 5 s grace. */
export const REMOTE_ACCESS_RELEASE_DEADLINE_MS = 3000;

/** The app name the library keeps this route under. One DataConnect install is one app. */
export const REMOTE_ACCESS_APP = "dataconnect";

/** Where a way can be reached from, in the order the owner is shown them. */
export const WAY_REACHES = ["internet", "tailnet", "lan"] as const;
export type WayReach = (typeof WAY_REACHES)[number];

/** The library calls this module makes. A test passes a scripted stand-in with the same shapes. */
export type ManagedRouteLibrary = Pick<ReturnType<typeof createGozar>, "forward" | "plan" | "settle" | "exposure">;

/**
 * The host's gates. `prepare` runs before a route starts and before every answer the owner gives, so a
 * password removed or a posture changed since the page loaded refuses the change. `currentTarget` names
 * the loopback listener the route forwards to, and refuses when there is none.
 */
export type RouteGate = { prepare: () => Promise<void>; currentTarget: () => Promise<string> };

/** One way the owner can choose, with the reach it was listed for. */
export type ListedWay = RouteWay & { need: WayReach };
export type WayList = { ways: ListedWay[]; absent: (RouteWayAbsence & { need: WayReach })[] };

/** The way the owner chose, and the address apps were last given through it. */
type ChosenWay = { way: string; need: WayReach; address?: string | null };
type OriginProof = Pick<OriginAcknowledgmentRequest, "handle" | "operationId" | "origin">;
type AnsweringOrigin = { url: URL; proof: OriginProof | null };

export type RemoteAccessRouteOptions = {
  owner: string;
  gate: RouteGate;
  /** Where DataConnect keeps the way the owner chose, so a restart opens the same one. */
  wayFile: string;
  /** The reaches this host lists ways for. */
  reaches?: readonly WayReach[];
  /** The id a lasting route keeps, so a route an earlier release made under this id is the same route. */
  routeId?: string;
};

const portOf = (target: string): number => {
  const port = Number(target.slice(target.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ReachabilityError("host_supervisor_unavailable");
  return port;
};

const isReach = (value: unknown): value is WayReach => (WAY_REACHES as readonly unknown[]).includes(value);

const haltedRoute = (route: RouteSnapshot): boolean =>
  route.intent === "on" && route.status === "down" && route.down?.retrying === false;

function httpsOrigin(value: unknown): URL | null {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash ? url : null;
}

/**
 * The one remote access route of this install. Created once per process; `boot` settles what an earlier
 * process left and brings back a route the owner left on.
 */
export class RemoteAccessRoute {
  private route: ManagedRoute | null = null;
  private chosen: ChosenWay | null = null;
  private settled: RouteSnapshot | null = null;
  private booted = false;
  private acknowledged = new Set<string>();
  private routeTarget: string | null = null;
  private suppliedOrigin: string | null = null;
  private answeringOrigin: AnsweringOrigin | null = null;
  private originProof: OriginProof | null = null;
  private exposureAtBoot: RouteExposure = "unknown";
  private unfollow: (() => void) | null = null;
  private memory: AddressMemory = { changedFrom: null, lastOn: null, seenAt: new Date().toISOString() };
  private lastStatus: string | null = null;
  /** Saves of the chosen way, one after another, so the last address seen is the one kept. */
  private saving: Promise<void> = Promise.resolve();
  /** The owner's Turn on, answers and Turn off, one at a time, in the order they came. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The last settle failed: what an earlier run left is not known, so the next owner action settles first. */
  private bootFailed = false;
  /** The app is shutting down: nothing new starts. */
  private released = false;

  private readonly library: ManagedRouteLibrary;
  private readonly options: RemoteAccessRouteOptions;
  /** A chosen way is saved while the owner wants remote access on: before the first settle, it comes back. */
  private readonly leftOn: boolean;

  constructor(library: ManagedRouteLibrary, options: RemoteAccessRouteOptions) {
    this.library = library;
    this.options = options;
    this.leftOn = existsSync(options.wayFile);
  }

  /**
   * Finish what an earlier process left (a stop cut short, an unconfirmed removal), then bring back a
   * route the owner left on, through the way they chose. A gate that now refuses (the password is gone)
   * turns that route off instead: it must not stay reachable while the install has no sign-in.
   */
  async boot(): Promise<RouteSnapshot | null> {
    try {
      const result = await this.settleAndResume();
      this.bootFailed = false;
      return result;
    } catch (error) {
      this.bootFailed = true;
      throw error;
    } finally {
      this.booted = true;
    }
  }

  private async settleAndResume(): Promise<RouteSnapshot | null> {
    this.settled = await this.library.settle({ app: REMOTE_ACCESS_APP, owner: this.options.owner });
    this.exposureAtBoot = this.settled.exposure;
    const saved = await this.readChosen();
    this.memory.lastOn = saved?.address ?? null;
    if (this.settled.intent !== "on") return this.snapshot();
    let open = false;
    if (saved) {
      try {
        await this.options.gate.prepare();
        await this.open(saved);
        open = true;
      } catch {
        open = false;
      }
    }
    // Left on, but it may not come back (no way saved, or a gate refuses now): take it down instead.
    if (!open) await this.stopRoute();
    return this.snapshot();
  }

  /**
   * Runs an owner action after the ones before it. Refused while the first settle runs and once the app
   * is shutting down; after a settle that failed, the action settles again first.
   */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.released) return Promise.reject(new ReachabilityError("host_runtime_unavailable"));
    if (!this.booted) return Promise.reject(new ReachabilityError("busy"));
    const next = this.queue.then(async () => {
      if (this.bootFailed) await this.boot();
      return run();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The one status Home, Settings and Connect show for an address that stays on. */
  stayOn(): StayOnStatus {
    const snapshot = this.snapshot();
    if (!snapshot && !this.booted && this.leftOn) return { routeId: null, since: null, state: "returning" };
    return stayOnStatus(snapshot, this.memory);
  }

  /** The current status object, or null before the first settle. */
  snapshot(): RouteSnapshot | null {
    return this.route?.snapshot() ?? this.settled;
  }

  /** Subscribe to every new status of the current route. */
  private follow(route: ManagedRoute): void {
    this.unfollow?.();
    let following = true;
    const unsubscribe = route.on("snapshot", (snapshot) => {
      if (!following || this.route !== route) return;
      if (snapshot.status !== this.lastStatus) {
        this.lastStatus = snapshot.status;
        this.memory.seenAt = new Date().toISOString();
      }
      const url = provenOn(snapshot) ? httpsOrigin(snapshot.address?.url) : null;
      if (!url) return;
      // The proven address is the one the server answers for from now on.
      this.acknowledged.add(url.host);
      if (this.memory.lastOn === url.origin) return;
      // A new address is never silent: the one apps had is kept beside it until the owner turns it off.
      if (this.memory.lastOn) this.memory.changedFrom = this.memory.lastOn;
      this.memory.lastOn = url.origin;
      if (this.chosen) {
        this.chosen = { ...this.chosen, address: url.origin };
        const chosen = this.chosen;
        this.saving = this.saving.then(() => this.saveChosen(chosen)).catch(() => undefined);
      }
    });
    this.unfollow = () => {
      following = false;
      unsubscribe();
    };
  }

  /** The ways this install can be reached now, recommended first within each reach. Read-only. */
  async ways(): Promise<WayList> {
    const port = portOf(await this.options.gate.currentTarget());
    const ways: ListedWay[] = [];
    const absent: WayList["absent"] = [];
    const seen = new Set<string>();
    for (const need of this.options.reaches ?? WAY_REACHES) {
      const request = { app: REMOTE_ACCESS_APP, port, needs: { reach: need }, protection: "sign-in-required" as const, owner: this.options.owner };
      const [listed, missing] = await Promise.all([this.library.plan(request), this.library.plan.diagnostics(request)]);
      for (const way of listed) {
        if (seen.has(way.id)) continue;
        seen.add(way.id);
        ways.push({ ...way, need });
      }
      for (const row of missing) absent.push({ ...row, need });
    }
    return { ways, absent: absent.filter((row) => !row.way || !seen.has(row.way)) };
  }

  /** Turn remote access on through the way the owner chose. A route already open through another way is turned off first. */
  async start(input: { way: unknown; need: unknown }): Promise<RouteSnapshot> {
    const { need, way } = input;
    if (typeof way !== "string" || !way || !isReach(need)) throw new ReachabilityError("invalid_input");
    return this.exclusive(async () => {
      await this.options.gate.prepare();
      const current = this.route?.snapshot();
      if (current?.intent === "on" && this.chosen?.way === way && current.status !== "off") {
        if (!haltedRoute(current)) return current;
        return this.reopen({ ...this.chosen, need });
      }
      if (this.route) await this.stopRoute();
      return this.open({ address: null, need, way });
    });
  }

  /** Retry only the route and revision the owner saw, using the way this install saved. */
  async retry(revision: unknown): Promise<RouteSnapshot> {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
      throw new ReachabilityError("invalid_input");
    }
    return this.exclusive(async () => {
      await this.options.gate.prepare();
      const current = this.route?.snapshot();
      const chosen = this.chosen;
      if (!current || !chosen) throw new ReachabilityError("route_not_found");
      if (current.revision !== revision || !haltedRoute(current)) return current;
      return this.reopen(chosen);
    });
  }

  private async reopen(chosen: ChosenWay): Promise<RouteSnapshot> {
    await this.stopRoute();
    return this.open(chosen);
  }

  private async open(chosen: ChosenWay): Promise<RouteSnapshot> {
    const port = portOf(await this.options.gate.currentTarget());
    await this.saveChosen(chosen);
    this.chosen = chosen;
    this.acknowledged.clear();
    this.originProof = null;
    this.answeringOrigin = null;
    this.routeTarget = `127.0.0.1:${port}`;
    const saved = httpsOrigin(chosen.address);
    this.suppliedOrigin = saved?.origin ?? null;
    if (saved) this.acknowledged.add(saved.host);
    const route = this.library.forward.start({
      app: REMOTE_ACCESS_APP,
      port,
      owner: this.options.owner,
      way: chosen.way,
      needs: { reach: chosen.need },
      ...(this.options.routeId ? { routeId: this.options.routeId } : {}),
      // Every gate in front of a route requires the owner's password, so the address always asks for it.
      protection: "sign-in-required",
    });
    this.route = route;
    this.follow(route);
    return route.snapshot();
  }

  /** The owner's answer to the step shown now. The gates are checked again first. */
  async answer(input: Record<string, unknown>): Promise<RouteSnapshot> {
    return this.exclusive(async () => {
      const route = this.route;
      if (!route) throw new ReachabilityError("route_not_found");
      await this.options.gate.prepare();
      await this.options.gate.currentTarget();
      const step = route.snapshot().step;
      const url =
        step?.kind === "value" && step.format === "https-origin" && step.id === input.stepId &&
        step.revision === input.stepRevision && step.generation === input.generation ? httpsOrigin(input.value) : null;
      if (!url) return route.answer(input as RouteAnswer);
      const pending: AnsweringOrigin = { url, proof: null };
      this.answeringOrigin = pending;
      try {
        // The library can request its trusted proof callback before it returns the answer.
        const answer = await route.answer(input as RouteAnswer);
        this.suppliedOrigin = url.origin;
        this.acknowledged.add(url.host);
        if (pending.proof) this.originProof = pending.proof;
        return answer;
      } finally {
        // A rejected answer must not leave its provisional proof or its host authorized.
        this.answeringOrigin = null;
      }
    });
  }

  /** The owner turned remote access off: the route is removed and the chosen way forgotten. */
  async stop(): Promise<RouteSnapshot> {
    return this.exclusive(() => this.stopRoute());
  }

  private async stopRoute(): Promise<RouteSnapshot> {
    const route = this.route;
    this.unfollow?.();
    this.unfollow = null;
    await this.saving;
    await rm(this.options.wayFile, { force: true });
    this.chosen = null;
    this.memory = { changedFrom: null, lastOn: null, seenAt: new Date().toISOString() };
    if (!route) {
      // Nothing runs here now: the library turns off what an earlier run left on, without starting it.
      this.settled = await this.library.settle({ app: REMOTE_ACCESS_APP, intent: "off", owner: this.options.owner });
      return this.settled;
    }
    try {
      return await route.stop();
    } finally {
      this.settled = route.snapshot();
      this.route = null;
      this.routeTarget = null;
      this.suppliedOrigin = null;
      this.answeringOrigin = null;
      this.originProof = null;
      this.acknowledged.clear();
    }
  }

  /** The app is shutting down: the route and its intent stay for the next start. Snapshot listeners end with it. */
  async release(deadlineMs: number): Promise<RouteSnapshot | null> {
    this.released = true;
    const route = this.route;
    if (!route) return this.settled;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The library bounds its own release; this bound holds even if it does not, so shutdown never hangs here.
    const late = new Promise<RouteSnapshot>((resolve) => {
      timer = setTimeout(() => resolve(route.snapshot()), deadlineMs + 1_000);
      timer.unref?.();
    });
    try {
      return await Promise.race([route.release({ deadlineMs }), late]);
    } finally {
      clearTimeout(timer);
      this.unfollow?.();
      this.unfollow = null;
      await this.saving;
    }
  }

  /** The address other programs may be given: the proven one, only while it is proven. */
  publishedOrigins(now = Date.now()): string[] {
    const snapshot = this.snapshot();
    if (!provenOn(snapshot, now)) return [];
    const url = URL.parse(snapshot!.address!.url);
    return url?.protocol === "https:" ? [url.origin] : [];
  }

  /**
   * Whether a request here may have come from outside this device through a route. Fails closed: before
   * the first settle, and whenever the library cannot rule a route out, it is true.
   */
  mayCarryOutsideRequests(): boolean {
    if (!this.booted || this.bootFailed) return true;
    const snapshot = this.snapshot();
    return (snapshot?.exposure ?? this.exposureAtBoot) !== "none";
  }

  /**
   * The library asks before it proves an address: DataConnect answers the service challenge for that exact
   * host only after this. Only a start of this install's own route is acknowledged.
   */
  async acknowledgeOrigin(request: OriginAcknowledgmentRequest): Promise<OriginAcknowledgmentReply> {
    const snapshot = this.route?.snapshot();
    const origin = httpsOrigin(request.origin);
    const { handle } = request;
    if (
      this.released || !snapshot || snapshot.intent !== "on" || request.owner !== this.options.owner || !origin || !request.attemptId ||
      snapshot.operationId !== request.operationId || request.target !== this.routeTarget ||
      this.chosen?.way !== `${request.providerId}:${handle.kind}` ||
      !handle.id || !Number.isSafeInteger(handle.generation) || handle.generation < 1 ||
      (handle.kind === "durable" && this.options.routeId && handle.id !== this.options.routeId) ||
      (snapshot.status !== "starting" && snapshot.status !== "on" && snapshot.status !== "down" && snapshot.status !== "needs-you")
    ) throw new ReachabilityError("origin_acknowledgment_scope_mismatch");

    const pending = this.answeringOrigin?.url.origin === origin.origin ? this.answeringOrigin : null;
    const prior = pending?.proof ?? this.originProof;
    const bound = prior && (prior.operationId === request.operationId || request.operationId === null) ? prior : null;
    if (bound && (bound.handle.id !== handle.id || bound.handle.kind !== handle.kind || bound.handle.generation !== handle.generation)) {
      throw new ReachabilityError("origin_acknowledgment_scope_mismatch");
    }
    const current = httpsOrigin(snapshot.address?.url)?.origin;
    const known = origin.origin === current || origin.origin === this.suppliedOrigin || pending || origin.origin === bound?.origin;
    // Gozar's trusted callback is invoked before the initial proof can produce snapshot.address. The
    // exact current allocation operation, way, listener, and handle fence that one new origin.
    const allocating = !snapshot.address && !bound && snapshot.operationId !== null &&
      (snapshot.status === "starting" || snapshot.status === "down");
    if (!known && !allocating) throw new ReachabilityError("origin_acknowledgment_scope_mismatch");

    const proof = { handle, operationId: request.operationId, origin: origin.origin };
    if (pending) pending.proof = proof;
    else {
      this.originProof = proof;
      this.acknowledged.add(origin.host);
    }
    return { acknowledged: true, attemptId: request.attemptId, handle: { generation: handle.generation, id: handle.id }, origin: request.origin };
  }

  /** Whether the service challenge may answer for this host: one the library asked about, or the proven address. */
  approvesChallengeAuthority(authority: string): boolean {
    const pending = this.answeringOrigin;
    return this.acknowledged.has(authority) || (pending !== null && pending.proof !== null && pending.url.host === authority);
  }

  private async readChosen(): Promise<ChosenWay | null> {
    try {
      const parsed = JSON.parse(await readFile(this.options.wayFile, "utf8")) as Partial<ChosenWay>;
      if (typeof parsed.way !== "string" || !parsed.way || !isReach(parsed.need)) return null;
      return { address: typeof parsed.address === "string" ? parsed.address : null, need: parsed.need, way: parsed.way };
    } catch {
      return null;
    }
  }

  // Written whole or not at all: a crash leaves the earlier choice or the new one, never half of one.
  private async saveChosen(chosen: ChosenWay): Promise<void> {
    const folder = dirname(this.options.wayFile);
    await mkdir(folder, { mode: 0o700, recursive: true });
    const pending = `${this.options.wayFile}.${randomUUID()}.pending`;
    const file = await open(pending, "w", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(chosen)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, this.options.wayFile);
    const directory = await open(folder, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}
