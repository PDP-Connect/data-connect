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
import { type AddressMemory, offOnlyWhenKnown, provenOn, type StayOnStatus, stayOnStatus } from "./stay-on.ts";

/** How long a shutdown waits for the library to hand the route back, inside the supervisor's 5 s grace. */
export const REMOTE_ACCESS_RELEASE_DEADLINE_MS = 3000;

/** How long a retry waits for the superseded handle to let go before trying again later, so an owner
 * Turn off queued behind it still wins promptly and no second handle starts meanwhile. */
const SUPERSEDED_DISPOSAL_BOUND_MS = 1000;

/** How long a queued save/removal waits for the one before it before that earlier write is
 * fenced and the later operation runs past a stalled disk. A fenced write stopped before its
 * publish never publishes; one already inside rename/rm still lands, and is then repaired. */
const SAVE_CHAIN_BOUND_MS = 1000;

/** The app name the library keeps this route under. One DataConnect install is one app. */
export const REMOTE_ACCESS_APP = "dataconnect";
/** The app's name in the words the relay library writes for a person, such as a way's confirmation. */
export const REMOTE_ACCESS_APP_NAME = "DataConnect";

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

/**
 * The way the owner chose, and the address apps were last given through it. `held`: a restart could not bring it
 * back (this computer's window to share never answered), so it was turned off and the next start tries again.
 */
type ChosenWay = { way: string; need: WayReach; address?: string | null; held?: boolean };
/** The disk effect one queued save/removal must leave behind, kept for the newest operation so a
 * fenced publish that lands late can be repaired by re-applying exactly this effect. */
type SaveEffect =
  | { kind: "save"; chosen: ChosenWay; beforePublish?: (() => void) | undefined; repairFor?: number | undefined }
  | { kind: "remove"; repairFor?: number | undefined };
/** Why a restart did not bring the route back, as the owner reads it: off since then, for that reason. */
type Held = { since: string; cause: string; oldAddress: string | null };

/** The gates that mean the owner, or this computer's settings, no longer allow a route: the choice is forgotten. */
const REFUSALS = new Set(["owner_password_required", "host_policy_denied"]);
const codeOf = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
};
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());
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
  /**
   * At restart, how long to wait for the listener the route forwards to: this computer's window to share can
   * start after this server. Default: 30 tries, 2 s apart.
   */
  targetWait?: { attempts: number; pauseMs: number };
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
  // Handle lifecycle state machine: every created handle is owned until disposal is confirmed.
  // `route` is the single current owner; `disposing` owns handles being stopped/released (a rejected
  // disposal stays there, never dropped). Retry is armed only inside the boot window: any settle or
  // owner action disarms it. Release/shutdown cancels and drains the in-flight retry.
  private route: ManagedRoute | null = null;
  private disposing = new Map<ManagedRoute, { act: () => Promise<unknown>; attempt: Promise<void>; error: unknown; failed: boolean; bound?: { promise: Promise<boolean>; expired: boolean } }>();
  private unfollows = new Map<ManagedRoute, () => void>();
  private inFlightRetry: Promise<void> | null = null;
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
  /** Sequence of the newest queued save/removal, and writes a later operation has fenced:
   * a fenced write that finally wakes must not publish over the operation that passed it. */
  private savingSeq = 0;
  private savingTailSeq = 0;
  private fencedSaves = new Set<number>();
  /** Whether the newest queued save/removal has settled: a later operation then needs no predecessor wait. */
  private savingTailSettled = true;
  /** Newest queued save/removal's effect, by sequence: the state the file must end in. */
  private newestSave: (SaveEffect & { seq: number }) | null = null;
  /** Every queued save/removal not yet settled, fenced predecessors included: Turn off and
   * release wait on these (bounded), not only on the chain tail, because a fenced publish
   * landing after the tail settles is what queues a repair. */
  private saveOpsInFlight = new Set<Promise<void>>();
  /** Newest-operation sequences with a repair already queued or running (coalescing), and
   * those a further fenced landing marked as needing one more repair once it settles. */
  private repairInFlightFor = new Set<number>();
  private repairAgainFor = new Set<number>();
  /** The publish steps themselves, as a seam so tests can stall rename/rm past the chain
   * bound (the beforePublish fence cannot stop a publish already inside rename/rm). */
  private renameFile = rename;
  private removeFile = rm;
  /** The owner's Turn on, answers and Turn off, one at a time, in the order they came. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The last settle failed: what an earlier run left is not known, so the next owner action settles first. */
  private bootFailed = false;
  /** The app is shutting down: nothing new starts. */
  private released = false;
  /** A startup check, or a repeat of it, is running: a Turn off meanwhile ends it before it opens a route. */
  private recovering = false;
  /** The owner turned it off during a check: no step of that check, and no action queued behind it, opens a route. */
  private offAsked = false;
  private booting: Promise<unknown> | null = null;
  /** A restart could not bring the route back: it is off since then, and the owner's way is kept. */
  private held: Held | null = null;
  /** Retries while an earlier process's retained session still owns the directory (see `scheduleConflictRetry`). */
  private conflictRetries = 0;
  private conflictRetryPending = false;
  private conflictRetryEnabled = false;
  private conflictTimer: ReturnType<typeof setTimeout> | undefined;
  private conflictDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
  private conflictRetryDeadline: number | null = null;
  private conflictEpoch = 0;
  /** Woken when the retry epoch is cancelled, so a bounded retry wait ends at once, not at its next slice. */
  private conflictCancelWaiters = new Set<() => void>();
  /** A conflict reported while a retry attempt was already in flight: rescheduled when it ends. */
  private conflictSeenWhilePending: ManagedRoute | null | undefined;
  /** The saved way on disk may still carry `held`, whatever memory says: the next save must not be skipped. */
  private diskHeld = false;
  private heldClearQueued = false;
  /** A handle whose release disposal was confirmed, and its snapshot: release() is idempotent for it. */
  private releasedHandle: ManagedRoute | null = null;
  private releasedSnapshot: RouteSnapshot | null = null;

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
    // A call while a check runs joins it: a Turn off before the first check starts one (see `stop`), and the
    // server's own call can arrive while it runs.
    if (this.recovering && this.booting) return this.booting as Promise<RouteSnapshot | null>;
    const booting = (async () => {
      this.recovering = true;
      try {
        const result = await this.settleAndResume();
        this.bootFailed = false;
        return result;
      } catch (error) {
        this.bootFailed = true;
        throw error;
      } finally {
        this.recovering = false;
        this.booted = true;
      }
    })();
    this.booting = booting;
    return booting;
  }

  private async settleAndResume(): Promise<RouteSnapshot | null> {
    this.settled = await this.library.settle({ app: REMOTE_ACCESS_APP, owner: this.options.owner });
    this.exposureAtBoot = this.settled.exposure;
    if (this.released || this.offAsked) return this.snapshot();
    const saved = await this.readChosen();
    // Shutdown/Turn off while the saved way was being read decides: keep it for the next start.
    if (this.released || this.offAsked) return this.snapshot();
    this.memory.lastOn = saved?.address ?? null;
    // A route an earlier start held off comes back as one the owner left on.
    if (this.settled.intent !== "on" && !saved?.held) return this.snapshot();
    // Left on, but with no way saved it cannot come back: take it down instead.
    if (!saved) {
      await this.stopRoute();
      return this.snapshot();
    }
    const chosen: ChosenWay = { address: saved.address ?? null, need: saved.need, way: saved.way };
    try {
      await this.options.gate.prepare();
      if (this.released || this.offAsked) return this.snapshot();
      await this.waitForTarget();
      if (this.released || this.offAsked) return this.snapshot();
      this.conflictRetryEnabled = true;
      this.conflictRetryDeadline ??= Date.now() + 20_000;
      this.chosen = chosen;
      const snapshot = await this.open(chosen, this.conflictEpoch);
      if (snapshot.status === "off" && snapshot.error?.code === "route_conflict") {
        this.scheduleConflictRetry(this.route);
      } else if (snapshot.status === "starting" || snapshot.status === "down") {
        // Not settled yet: the library can still report off/route_conflict asynchronously (the
        // retained-session case), so the retry stays armed, bounded by the deadline above,
        // until on/needs-you or an off for another reason settles it (see `follow`). The
        // deadline timer guarantees an armed-but-inert retry still exhausts into hold.
        this.armConflictDeadline();
      } else {
        // Boot settled (on/needs-you/off for another reason): retry window closed.
        this.cancelConflictRetry();
      }
    } catch (error) {
      // Shutting down, or the owner turned it off meanwhile: that decides, not this restart.
      if (this.released || this.offAsked) return this.snapshot();
      const code = codeOf(error);
      // The earlier process's retained session has not let go yet: keep trying instead of staying off.
      if (code === "route_conflict") {
        this.chosen = chosen;
        this.scheduleConflictRetry(null);
      }
      // The password is gone or this computer's settings turned remote access off: it must not stay
      // reachable, and the choice is forgotten.
      else if (code !== null && REFUSALS.has(code)) { this.cancelConflictRetry(); await this.stopRoute(); }
      // Anything else (most often the window to share never answered) must not erase the owner's choice.
      else { this.cancelConflictRetry(); await this.hold(chosen, code ?? "host_supervisor_unavailable"); }
    }
    return this.snapshot();
  }

  /** The listener can start after this server: ask again, bounded, unless a gate refuses or the wait is ended. */
  private async waitForTarget(): Promise<void> {
    const { attempts, pauseMs } = this.options.targetWait ?? { attempts: 30, pauseMs: 2000 };
    for (let attempt = 1; ; attempt++) {
      if (this.released || this.offAsked) return;
      try {
        await this.options.gate.currentTarget();
        return;
      } catch (error) {
        const code = codeOf(error);
        if (attempt >= attempts || (code !== null && REFUSALS.has(code)) || this.released || this.offAsked) throw error;
      }
      await pause(pauseMs);
    }
  }

  /**
   * A restart could not bring the route back: nothing an earlier run left stays reachable while the page
   * says off, and the owner's way is kept, marked so the next start tries again.
   */
  private async hold(chosen: ChosenWay, cause: string): Promise<void> {
    await this.queueSave({ ...chosen, held: true });
    // Held in memory only once it is held on disk, so the two never disagree if persisting fails;
    // set before the settle so a settle failure still leaves disk and memory matching.
    this.held = { cause, oldAddress: chosen.address ?? null, since: new Date().toISOString() };
    this.settled = await this.library.settle({ app: REMOTE_ACCESS_APP, intent: "off", owner: this.options.owner });
  }

  /**
   * Runs an owner action after the ones before it. Refused while the first settle runs and once the app
   * is shutting down; after a settle that failed, the action settles again first.
   */
  private exclusive<T>(run: () => Promise<T>, settleFirst = true, allowUnbooted = false): Promise<T> {
    if (this.released) return Promise.reject(new ReachabilityError("host_runtime_unavailable"));
    if (!this.booted && !allowUnbooted) return Promise.reject(new ReachabilityError("busy"));
    const next = this.queue.then(async () => {
      // Shutdown may have begun while this action waited: it must not publish or forget the saved way.
      if (this.released) throw new ReachabilityError("host_runtime_unavailable");
      if (settleFirst && this.bootFailed) await this.boot();
      // Turn off may have ended the repeated check; earlier queued actions must not open the route.
      if (settleFirst && this.offAsked) throw new ReachabilityError("busy");
      return run();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The one status Home, Settings and Connect show for an address that stays on. */
  stayOn(): StayOnStatus {
    const snapshot = this.snapshot();
    // An address left on is being checked, before the check starts and in every phase of it: every surface says so.
    if (this.conflictRetryPending || this.conflictRetryArmedAfterConflict() || (this.leftOn && this.exposureCheckPending())) return { routeId: null, state: "checking" };
    const held = this.held && snapshot?.status !== "on" && snapshot?.status !== "needs-you" ? this.held : null;
    const status: StayOnStatus = held ? { ...held, routeId: null, state: "off-since" } : stayOnStatus(snapshot, this.memory);
    return offOnlyWhenKnown(status, this.exposure());
  }

  /** Whether the startup check is still pending, even when no way was left on. */
  exposureCheckPending(): boolean {
    return !this.released && (this.recovering || !this.booted || this.conflictRetryPending || this.conflictRetryArmedAfterConflict());
  }

  /** A retry window is open and a conflict was already seen in it. A restart that is only still
   * starting, with no conflict, reads as returning, not checking. */
  private conflictRetryArmedAfterConflict(): boolean {
    return this.conflictRetryEnabled && this.conflictRetries > 0;
  }

  /**
   * What may be reachable now, as the library says. "unknown" until the first startup check succeeds, and
   * after it fails: what an earlier run left is not known then.
   */
  exposure(): RouteExposure {
    if (!this.booted || this.bootFailed) return "unknown";
    return this.snapshot()?.exposure ?? this.exposureAtBoot;
  }

  /** The current status object, or null before the first settle. */
  snapshot(): RouteSnapshot | null {
    return this.route?.snapshot() ?? this.settled;
  }

  /** Subscribe to every new status of the current route. */
  private follow(route: ManagedRoute): void {
    let following = true;
    const unsubscribe = route.on("snapshot", (snapshot) => {
      if (!following || this.route !== route) return;
      if (snapshot.status !== this.lastStatus) {
        this.lastStatus = snapshot.status;
        this.memory.seenAt = new Date().toISOString();
      }
      if (snapshot.status === "on" || snapshot.status === "needs-you") {
        // Recovery beside a disposal already in flight: one side wins explicitly, never both
        // half-win. Disposal wins while it is in flight, so this snapshot does not cancel the
        // retry, clear held, or publish an address for a handle being let go; the retry then
        // opens its replacement once disposal confirms. If that disposal instead rejects,
        // `dispose` lets recovery win there (see recoveryWinsAfterFailedDisposal). Cancelling
        // here and then confirming disposal used to settle with no route and no held state.
        const disposal = this.disposing.get(route);
        if (disposal && !disposal.failed) return;
        // The route recovered on its own: any held/off-since state from an exhausted retry is stale,
        // on disk as well as in memory, or the next boot would resurrect it after an off. Held in
        // memory is cleared only once the clear has landed on disk (see clearHeldOnDisk), so a
        // failed clear leaves memory and disk agreeing instead of silently diverging.
        this.cancelConflictRetry();
        this.clearHeldOnDisk();
      }
      if ((snapshot.status === "starting" || snapshot.status === "down") && this.conflictRetryEnabled) {
        this.armConflictDeadline();
      }
      if (snapshot.status === "off" && snapshot.error?.code !== "route_conflict") this.cancelConflictRetry();
      // A restart can open while the earlier process's retained session still owns the directory: the
      // library reports that as off/route_conflict and never retries on its own, so try again here.
      if (snapshot.status === "off" && snapshot.error?.code === "route_conflict") this.scheduleConflictRetry(route);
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
        void this.queueSave(chosen).catch(() => undefined);
      }
    });
    const unfollow = () => {
      following = false;
      unsubscribe();
      this.unfollows.delete(route);
    };
    this.unfollows.set(route, unfollow);
    this.unfollow = unfollow;
  }

  /** Dispose of a handle we own: the action itself is retained, so a rejection can be retried later. */
  private async dispose(route: ManagedRoute, act: () => Promise<unknown>): Promise<boolean> {
    // A disposal already in flight for this handle is joined, never duplicated or overwritten:
    // concurrent retryDisposals() callers (release draining beside an in-flight retry) share it.
    const existing = this.disposing.get(route);
    if (existing && !existing.failed) {
      await existing.attempt;
      if (existing.failed) { this.recoveryWinsAfterFailedDisposal(route); return false; }
      if (this.disposing.get(route) === existing) this.disposing.delete(route);
      this.unfollows.get(route)?.();
      return true;
    }
    const entry: { act: () => Promise<unknown>; attempt: Promise<void>; error: unknown; failed: boolean; bound?: { promise: Promise<boolean>; expired: boolean } } =
      { act, attempt: Promise.resolve(), error: null, failed: false };
    entry.attempt = (async () => { await act(); })().catch((error: unknown) => { entry.error = error; entry.failed = true; });
    this.disposing.set(route, entry);
    await entry.attempt;
    if (entry.failed) { this.recoveryWinsAfterFailedDisposal(route); return false; }
    this.disposing.delete(route);
    this.unfollows.get(route)?.();
    return true;
  }

  /**
   * A disposal that rejects leaves its handle live. If that handle had already recovered
   * (on/needs-you) while disposal was in flight, recovery wins explicitly here: the boot
   * retry is cancelled and held is cleared, instead of the retry opening a replacement
   * beside a live route or exhausting into hold over it. Only inside the boot retry window:
   * a Turn off or shutdown disposal failure never resurrects recovery.
   */
  private recoveryWinsAfterFailedDisposal(route: ManagedRoute): void {
    if (!this.conflictRetryEnabled || this.released || this.offAsked || this.route !== route || !this.chosen) return;
    const status = route.snapshot().status;
    if (status !== "on" && status !== "needs-you") return;
    this.cancelConflictRetry();
    this.clearHeldOnDisk();
  }

  /**
   * Clear `held` on disk for a route that recovered, bounded: four attempts with backoff.
   * Held in memory stays until a clear lands, so if every attempt fails the failure is
   * surfaced as memory and disk still agreeing on held (off-since once the route is no
   * longer on), and the next on/needs-you snapshot re-queues the clear. A retry is queued
   * only while the same way is still chosen and the route is still up, so a clear retrying
   * behind a Turn off can never resurrect the forgotten way file.
   */
  private clearHeldOnDisk(): void {
    if (!this.diskHeld) { this.held = null; return; }
    if (!this.chosen || this.heldClearQueued) return;
    this.heldClearQueued = true;
    const chosen = { ...this.chosen };
    delete chosen.held;
    void (async () => {
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          if (attempt > 0) {
            await pause(250 * 2 ** (attempt - 1));
            const status = this.route?.snapshot().status;
            if (this.released || this.offAsked || !this.diskHeld || this.chosen?.way !== chosen.way ||
              (status !== "on" && status !== "needs-you")) return;
          }
          try {
            await this.queueSave(chosen);
            this.held = null;
            return;
          } catch { /* bounded retry below; held stays set meanwhile */ }
        }
        // Every attempt failed: keep (or restore) held in memory so it matches the disk.
        if (this.diskHeld && this.chosen?.way === chosen.way && !this.held) {
          this.held = { cause: "saved_choice_unreadable", oldAddress: chosen.address ?? null, since: new Date().toISOString() };
        }
      } finally {
        this.heldClearQueued = false;
      }
    })();
  }

  /** Retry every disposal that previously rejected; throws the first error if any is still unconfirmed. */
  private async retryDisposals(): Promise<void> {
    const failed = [...this.disposing.entries()].filter(([, entry]) => entry.failed);
    const results = await Promise.all(failed.map(([route, entry]) => this.dispose(route, entry.act)));
    const first = [...this.disposing.values()].find((entry) => entry.failed);
    if (results.includes(false) && first) throw first.error;
  }

  /** Dispose, but wait only a bounded time: an unconfirmed disposal stays owned in `disposing`
   * (a hanging attempt is re-awaited, not duplicated; a rejected one is re-run next time). */
  private async boundedDispose(route: ManagedRoute, act: () => Promise<unknown>, boundMs = SUPERSEDED_DISPOSAL_BOUND_MS, freshAfterExpiry = false): Promise<boolean> {
    const existing = this.disposing.get(route);
    const joining = existing && !existing.failed ? existing : undefined;
    const attempt = joining
      ? joining.attempt.then(() => !joining.failed)
      : this.dispose(route, existing?.act ?? act);
    // Joining an attempt already in flight shares its bound while that bound is still
    // running: a Turn off queued behind a hanging release settles within the one bound,
    // not a second bound of its own. Once a bound has expired it is never reused: a later
    // retry caller gets a fresh bound of its own instead of an already-resolved one that
    // would fail it instantly forever. Turn off and shutdown are the exception: joining an
    // expired bound settles them promptly, which is their bound's whole purpose, even when
    // queued file work meant they only reached the disposal after it expired.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolveBound: ((value: boolean) => void) | undefined;
    const ownBound = { expired: false, promise: Promise.resolve(false) };
    ownBound.promise = new Promise<boolean>((resolve) => {
      resolveBound = resolve;
      timer = setTimeout(() => { ownBound.expired = true; resolve(false); }, boundMs);
      timer.unref?.();
    });
    const entry = this.disposing.get(route);
    const joiningBound = joining?.bound && (!joining.bound.expired || !freshAfterExpiry) ? joining.bound.promise : undefined;
    if (entry && !entry.failed && (entry.bound === undefined || entry.bound.expired)) entry.bound = ownBound;
    try {
      return await Promise.race([attempt, ownBound.promise, ...(joiningBound ? [joiningBound] : [])]);
    } finally {
      clearTimeout(timer);
      // This wait is over, however it settled: a bound left recorded on the entry must
      // read as expired and resolved, or a later drain racing it would wait forever on
      // a timer that was cleared when this caller settled through the joined bound.
      ownBound.expired = true;
      resolveBound?.(false);
    }
  }

  private cancelConflictRetry(): void {
    this.conflictEpoch++;
    for (const wake of this.conflictCancelWaiters) wake();
    this.conflictCancelWaiters.clear();
    this.conflictRetryEnabled = false;
    this.conflictRetryPending = false;
    this.conflictRetryDeadline = null;
    this.conflictRetries = 0;
    this.conflictSeenWhilePending = undefined;
    if (this.conflictTimer !== undefined) clearTimeout(this.conflictTimer);
    this.conflictTimer = undefined;
    if (this.conflictDeadlineTimer !== undefined) clearTimeout(this.conflictDeadlineTimer);
    this.conflictDeadlineTimer = undefined;
  }

  /** While a retry is armed through starting/down, fire at the deadline so it cannot sit inert:
   * re-check the snapshot and schedule, exhaust into hold, or disarm on settle. */
  private armConflictDeadline(): void {
    if (!this.conflictRetryEnabled || this.conflictRetryDeadline === null || this.released || this.offAsked) return;
    if (this.conflictDeadlineTimer !== undefined) clearTimeout(this.conflictDeadlineTimer);
    const epoch = this.conflictEpoch;
    const fire = (): void => {
      this.conflictDeadlineTimer = undefined;
      if (epoch !== this.conflictEpoch || !this.conflictRetryEnabled || this.released || this.offAsked) return;
      // A retry attempt in flight owns the outcome (its finally re-checks and reschedules);
      // exhausting beside it would race the attempt it is meant to bound. But giving up here
      // would leave an armed retry inert past its deadline if the attempt hangs, so re-arm
      // and re-check until the attempt ends (its prepare and disposal waits are bounded).
      if (this.conflictRetryPending) {
        this.conflictDeadlineTimer = setTimeout(fire, 250);
        this.conflictDeadlineTimer.unref?.();
        return;
      }
      const snapshot = this.route?.snapshot();
      if (snapshot?.status === "on" || snapshot?.status === "needs-you" ||
        (snapshot?.status === "off" && snapshot.error?.code !== "route_conflict")) {
        this.cancelConflictRetry();
        return;
      }
      if (snapshot?.status === "off" && snapshot.error?.code === "route_conflict") {
        this.scheduleConflictRetry(this.route);
        return;
      }
      // Still starting/down at the deadline with no conflict seen: a slow start is not a
      // conflict, so close the retry window and let the library keep starting the route.
      if (this.conflictRetries === 0 && this.route) {
        this.cancelConflictRetry();
        return;
      }
      // A conflict was seen and the route is still not up (or there is no handle): exhaust into hold.
      if (this.chosen) this.exhaustConflictRetry(this.chosen);
    };
    this.conflictDeadlineTimer = setTimeout(fire, Math.max(0, this.conflictRetryDeadline - Date.now()));
    this.conflictDeadlineTimer.unref?.();
  }

  /** The retry budget is spent: persist held and settle intent off, queued behind owner actions.
   * Held is set by `hold()` only after it persists; a failed hold is retried once, and if it
   * still fails held stays unset so memory matches disk instead of claiming an off-since state
   * no restart would honour. */
  private exhaustConflictRetry(chosen: ChosenWay): void {
    this.conflictRetryEnabled = false;
    this.conflictRetryPending = false;
    if (this.conflictDeadlineTimer !== undefined) clearTimeout(this.conflictDeadlineTimer);
    this.conflictDeadlineTimer = undefined;
    const epoch = this.conflictEpoch;
    const run = this.queue.then(async () => {
      if (epoch !== this.conflictEpoch || this.released || this.offAsked) return;
      try {
        await this.hold(chosen, "route_conflict");
      } catch {
        if (epoch !== this.conflictEpoch || this.released || this.offAsked) return;
        await this.hold(chosen, "route_conflict").catch(() => undefined);
      }
    });
    this.queue = run.catch(() => undefined);
  }

  /**
   * The gate check inside a retry attempt, bounded by the retry window itself: a prepare
   * that hangs must not leave stayOn() at checking past the deadline or block a queued
   * Turn off behind the owner queue. Re-checks in bound-sized slices; past the deadline,
   * or once Turn off/shutdown cancels the epoch, it fails as busy and the attempt ends
   * (into hold at the deadline, or silently when the owner cancelled it).
   */
  private async prepareForRetry(epoch: number): Promise<void> {
    return this.boundForRetry(epoch, this.options.gate.prepare());
  }

  /** Any wait inside a retry attempt, bounded the same way as prepare (see above). The
   * underlying work may still settle later; its effects stay fenced (a queued save's
   * beforePublish refuses to rename once the epoch/deadline has passed). */
  private async boundForRetry<T>(epoch: number, work: Promise<T>): Promise<T> {
    const outcome = work.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    for (;;) {
      // Wake at once when Turn off/shutdown cancels this epoch: waiting for the next
      // 250 ms slice would leave Turn off queued behind a wait that is already decided.
      let wake!: () => void;
      const cancelled = new Promise<null>((resolve) => { wake = () => resolve(null); });
      this.conflictCancelWaiters.add(wake);
      const result = await Promise.race([outcome, pause(250).then(() => null), cancelled]);
      this.conflictCancelWaiters.delete(wake);
      if (result !== null) {
        if (!result.ok) throw result.error;
        return result.value;
      }
      if (epoch !== this.conflictEpoch || this.released || this.offAsked ||
        (this.conflictRetryDeadline !== null && Date.now() >= this.conflictRetryDeadline)) {
        throw new ReachabilityError("busy");
      }
    }
  }

  /** Retry a boot conflict only through the same queue as owner decisions. */
  private scheduleConflictRetry(failed: ManagedRoute | null): void {
    const chosen = this.chosen;
    if (!this.conflictRetryEnabled || this.released || this.offAsked || !chosen) return;
    if (failed && this.route !== failed) return;
    if (this.conflictRetryPending) {
      // A conflict reported during an in-flight attempt is recorded, not dropped: the
      // attempt's finally reschedules from it if its own snapshot never showed the conflict.
      this.conflictSeenWhilePending = failed;
      return;
    }
    this.conflictRetryDeadline ??= Date.now() + 20_000;
    const delay = Math.min(250 * 2 ** this.conflictRetries, 2000);
    if (this.conflictRetries >= 6 || Date.now() + delay > this.conflictRetryDeadline) {
      this.exhaustConflictRetry(chosen);
      return;
    }
    const epoch = this.conflictEpoch;
    this.conflictRetryPending = true;
    this.conflictRetries++;
    this.conflictTimer = setTimeout(() => {
      this.conflictTimer = undefined;
      let next: ManagedRoute | null | undefined;
      const run = this.exclusive(async () => {
        const stillConflicted = () => {
          if (epoch !== this.conflictEpoch || !this.conflictRetryEnabled || this.route !== failed) return false;
          const snapshot = failed?.snapshot();
          return failed === null || (snapshot?.status === "off" && snapshot.error?.code === "route_conflict");
        };
        if (!stillConflicted()) return;
        try {
          this.refuseOpening(epoch);
          await this.prepareForRetry(epoch);
          this.refuseOpening(epoch);
          if (!stillConflicted()) return;
          const snapshot = await this.open(chosen, epoch, failed ?? undefined);
          if (snapshot.status === "off" && snapshot.error?.code === "route_conflict") next = this.route;
          else if (snapshot.status === "starting" || snapshot.status === "down") {
            // Not settled: stay armed (bounded by the deadline/budget) in case the library
            // next reports off/route_conflict asynchronously; `follow` schedules then, and
            // the deadline timer exhausts into hold if no further snapshot ever arrives.
            this.armConflictDeadline();
          } else this.cancelConflictRetry();
        } catch (error) {
          if (epoch !== this.conflictEpoch) return;
          const code = codeOf(error);
          if (code === "route_conflict") {
            // The superseded handle may already be disposed (this.route is then null, not the
            // failed handle): reschedule against the current state, not the disposed handle,
            // or the schedule guard would drop the retry inside its budget.
            next = this.route === failed ? failed : null;
          }
          else if (code !== null && REFUSALS.has(code)) { this.cancelConflictRetry(); await this.stopRoute(); }
          else {
            // A transient non-refusal failure (the listener blipping, or the deadline passing
            // during a bounded disposal wait, which refuseOpening reports as busy) ends the
            // retry the way boot does: held, with the way kept for the next start. Owner
            // Turn off and shutdown cancel first (the epoch check above), so they never hold.
            this.cancelConflictRetry();
            await this.hold(chosen, code === "busy" ? "route_conflict" : code ?? "host_supervisor_unavailable");
          }
        }
      }, false).catch(() => {}).finally(() => {
        if (epoch !== this.conflictEpoch) return;
        this.conflictRetryPending = false;
        const seen = this.conflictSeenWhilePending;
        this.conflictSeenWhilePending = undefined;
        if (next !== undefined) { this.scheduleConflictRetry(next); return; }
        if (!this.conflictRetryEnabled) return;
        // A conflict that arrived while this attempt was in flight, or one the current
        // handle now reports, reschedules instead of leaving the retry armed but inert.
        const snapshot = this.route?.snapshot();
        if (seen !== undefined && (seen === null || seen === this.route)) this.scheduleConflictRetry(seen);
        else if (snapshot?.status === "off" && snapshot.error?.code === "route_conflict") this.scheduleConflictRetry(this.route);
        else if (snapshot?.status === "starting" || snapshot?.status === "down") this.armConflictDeadline();
      });
      this.inFlightRetry = run;
      void run.finally(() => { if (this.inFlightRetry === run) this.inFlightRetry = null; });
    }, delay);
    this.conflictTimer.unref?.();
  }

  /** The ways this install can be reached now, recommended first within each reach. Read-only. */
  async ways(): Promise<WayList> {
    const port = portOf(await this.options.gate.currentTarget());
    const ways: ListedWay[] = [];
    const absent: WayList["absent"] = [];
    const seen = new Set<string>();
    for (const need of this.options.reaches ?? WAY_REACHES) {
      const request = { app: REMOTE_ACCESS_APP, appName: REMOTE_ACCESS_APP_NAME, port, needs: { reach: need }, protection: "sign-in-required" as const, owner: this.options.owner };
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
    if (this.released) throw new ReachabilityError("host_runtime_unavailable");
    if (!this.booted) throw new ReachabilityError("busy");
    return this.exclusive(async () => {
      await this.options.gate.prepare();
      // Shutdown while prepare hung: nothing is stopped, forgotten or reopened.
      if (this.released) throw new ReachabilityError("host_runtime_unavailable");
      const current = this.route?.snapshot();
      if (current?.intent === "on" && this.chosen?.way === way && current.status !== "off") {
        // A no-op start (already on through this way) disarms nothing.
        if (!haltedRoute(current)) return current;
        // Only an accepted owner action disarms the boot conflict retry; a refused one leaves it armed.
        this.cancelConflictRetry();
        return this.reopen({ ...this.chosen, need });
      }
      this.cancelConflictRetry();
      if (this.route) await this.stopRoute();
      return this.open({ address: null, need, way });
    });
  }

  /** Retry only the route and revision the owner saw, using the way this install saved. */
  async retry(revision: unknown): Promise<RouteSnapshot> {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
      throw new ReachabilityError("invalid_input");
    }
    if (this.released) throw new ReachabilityError("host_runtime_unavailable");
    if (!this.booted) throw new ReachabilityError("busy");
    return this.exclusive(async () => {
      await this.options.gate.prepare();
      if (this.released) throw new ReachabilityError("host_runtime_unavailable");
      const current = this.route?.snapshot();
      const chosen = this.chosen;
      if (!current || !chosen) throw new ReachabilityError("route_not_found");
      // A stale-revision or not-halted retry is a no-op: it must not disarm boot recovery.
      if (current.revision !== revision || !haltedRoute(current)) return current;
      this.cancelConflictRetry();
      return this.reopen(chosen);
    });
  }

  private async reopen(chosen: ChosenWay): Promise<RouteSnapshot> {
    if (this.released) throw new ReachabilityError("host_runtime_unavailable");
    await this.stopRoute();
    return this.open(chosen);
  }

  private async open(chosen: ChosenWay, retryEpoch?: number, superseded?: ManagedRoute): Promise<RouteSnapshot> {
    this.refuseOpening(retryEpoch);
    // The owner's choice is persisted before any disposal gate: a still-unconfirmed earlier
    // disposal throwing route_conflict below must not lose the way they just chose (or the one
    // a restart is bringing back), and `chosen` in memory matches disk from here on.
    // A retry reopens the way that is already saved: writing it again puts a file sync and rename
    // between the retry firing and the new handle starting, for no change on disk. Only a choice
    // that differs from the one already kept is written before the handle starts.
    const unchanged = this.chosen !== null && this.chosen.way === chosen.way && this.chosen.need === chosen.need &&
      (this.chosen.address ?? null) === (chosen.address ?? null) && !chosen.held && !this.diskHeld;
    if (!unchanged) {
      const saving = this.queueSave(chosen, retryEpoch === undefined ? undefined : () => this.refuseOpening(retryEpoch));
      // In a retry, a hanging save chain must not hold the owner queue past the deadline.
      await (retryEpoch === undefined ? saving : this.boundForRetry(retryEpoch, saving));
    }
    this.refuseOpening(retryEpoch);
    this.chosen = chosen;
    // The saved way just written is not held, so memory must not keep saying off-since if a
    // disposal gate below refuses this open; a later failure that should hold re-holds in hold().
    if (!chosen.held) this.held = null;
    this.acknowledged.clear();
    this.originProof = null;
    this.answeringOrigin = null;
    const saved = httpsOrigin(chosen.address);
    this.suppliedOrigin = saved?.origin ?? null;
    if (saved) this.acknowledged.add(saved.host);
    const target = this.options.gate.currentTarget();
    const port = portOf(await (retryEpoch === undefined ? target : this.boundForRetry(retryEpoch, target)));
    this.refuseOpening(retryEpoch);
    this.routeTarget = `127.0.0.1:${port}`;
    if (superseded) {
      // Never two live handles: the superseded one must let go before a new one starts. The wait is
      // bounded so a queued Turn off still wins; unconfirmed, the retry re-arms and tries disposal
      // again instead of publishing a second route. Release only the old handle; keep the saved way.
      const disposed = await this.boundedDispose(superseded, () =>
        superseded.release({ deadlineMs: REMOTE_ACCESS_RELEASE_DEADLINE_MS }), SUPERSEDED_DISPOSAL_BOUND_MS, true);
      if (!disposed) throw new ReachabilityError("route_conflict");
      if (this.route === superseded) this.route = null;
      this.refuseOpening(retryEpoch);
    }
    // A disposal that rejected earlier gets another (bounded) attempt before any new handle starts;
    // while one is still unconfirmed, starting would leave two live handles.
    await Promise.race([this.retryDisposals().catch(() => undefined), pause(SUPERSEDED_DISPOSAL_BOUND_MS)]);
    if (this.disposing.size > 0) throw new ReachabilityError("route_conflict");
    this.refuseOpening(retryEpoch);
    const route = this.library.forward.start({
      app: REMOTE_ACCESS_APP,
      appName: REMOTE_ACCESS_APP_NAME,
      port,
      owner: this.options.owner,
      way: chosen.way,
      needs: { reach: chosen.need },
      ...(this.options.routeId ? { routeId: this.options.routeId } : {}),
      // Every gate in front of a route requires the owner's password, so the address always asks for it.
      protection: "sign-in-required",
    });
    if (retryEpoch !== undefined && retryEpoch !== this.conflictEpoch) {
      // Owned until disposal is confirmed, conflicted or not; a stop() rejection keeps it tracked.
      // Bounded, like the superseded disposal: a hanging stop must not wedge the owner queue
      // (a queued Turn off still runs; the entry stays owned in `disposing`).
      await this.boundedDispose(route, () => route.stop());
      throw new ReachabilityError("busy");
    }
    this.route = route;
    this.held = null;
    this.follow(route);
    return route.snapshot();
  }

  /** Nothing opens once the app is shutting down, or while a Turn off ends a check. */
  private refuseOpening(retryEpoch?: number): void {
    if (this.released) throw new ReachabilityError("host_runtime_unavailable");
    if (this.offAsked || (retryEpoch !== undefined && (retryEpoch !== this.conflictEpoch ||
      (this.conflictRetryDeadline !== null && Date.now() >= this.conflictRetryDeadline)))) {
      throw new ReachabilityError("busy");
    }
  }

  /** The owner's answer to the step shown now. The gates are checked again first. */
  async answer(input: Record<string, unknown>): Promise<RouteSnapshot> {
    return this.exclusive(async () => {
      if (this.released) throw new ReachabilityError("host_runtime_unavailable");
      const route = this.route;
      if (!route) throw new ReachabilityError("route_not_found");
      await this.options.gate.prepare();
      if (this.released) throw new ReachabilityError("host_runtime_unavailable");
      await this.options.gate.currentTarget();
      if (this.released) throw new ReachabilityError("host_runtime_unavailable");
      const step = route.snapshot().step;
      const url =
        step?.kind === "value" && step.format === "https-origin" && step.id === input.stepId &&
        step.revision === input.stepRevision && step.generation === input.generation ? httpsOrigin(input.value) : null;
      if (!url) {
        // Only an accepted answer disarms boot recovery; an expired or rejected one leaves it armed.
        const answered = await route.answer(input as RouteAnswer);
        this.cancelConflictRetry();
        return answered;
      }
      const pending: AnsweringOrigin = { url, proof: null };
      this.answeringOrigin = pending;
      try {
        // The library can request its trusted proof callback before it returns the answer.
        const answer = await route.answer(input as RouteAnswer);
        this.cancelConflictRetry();
        this.suppliedOrigin = url.origin;
        this.acknowledged.add(url.host);
        if (pending.proof) this.originProof = pending.proof;
        // The address the owner just gave is theirs from this moment, including after a restart:
        // keep it with the saved way now, not whenever the route next reports itself on.
        if (this.chosen && this.chosen.address !== url.origin) {
          const priorAddress = this.chosen.address ?? null;
          this.chosen = { ...this.chosen, address: url.origin };
          const chosen = this.chosen;
          // The save is retried once and its failure propagates: the owner is never told an
          // address is kept from this moment when a restart would lose it.
          const saving = (async () => {
            try { await this.queueSave(chosen); }
            catch { await this.queueSave(chosen); }
          })();
          try {
            await saving;
          } catch (error) {
            if (this.chosen === chosen) this.chosen = { ...chosen, address: priorAddress };
            throw error;
          }
        }
        return answer;
      } finally {
        // A rejected answer must not leave its provisional proof or its host authorized.
        this.answeringOrigin = null;
      }
    });
  }

  /**
   * The owner turned remote access off: the route is removed and the chosen way forgotten. It never waits for a
   * startup check that failed: the library turns off what an earlier run left without it. A restart still
   * check in any phase (before it starts, settling, reading the saved way, waiting for its listener, opening)
   * opens nothing more, and the route stays off.
   */
  async stop(): Promise<RouteSnapshot> {
    this.cancelConflictRetry();
    // Before the first check starts the page already says "Checking", so Turn off in that window wins too: it
    // starts the check with `offAsked` set, which settles what was left and opens nothing.
    if ((this.recovering || !this.booted) && !this.released) {
      this.offAsked = true;
      const booting = (this.booting ?? this.boot()).catch(() => undefined);
      let bootSettled = false;
      void booting.then(() => { bootSettled = true; });
      try {
        // Bounded: a host gate that never answers during boot must not wedge Turn off.
        // Turn off then runs even though boot never finished (allowUnbooted), and
        // offAsked stays set until that boot settles, so it cannot open a route later.
        await Promise.race([booting, pause(SUPERSEDED_DISPOSAL_BOUND_MS)]);
        return await this.exclusive(() => this.stopRoute(), false, true);
      } finally {
        if (bootSettled) this.offAsked = false;
        else void booting.then(() => { this.offAsked = false; });
      }
    }
    return this.exclusive(() => this.stopRoute(), false);
  }

  private async stopRoute(): Promise<RouteSnapshot> {
    this.cancelConflictRetry();
    const route = this.route;
    // Forget the choice before removing its file, through the same chain as every save:
    // a snapshot arriving meanwhile must not queue a save behind the removal and resurrect
    // the file, and the removal landing is the same observable event as a save landing.
    const priorChosen = this.chosen;
    const priorHeld = this.held;
    this.chosen = null;
    this.held = null;
    try {
      // Bounded: a disk that never answers inside this removal's own rm must not wedge Turn
      // off or the owner queue behind it. Past the bound the removal stays owned by the
      // chain and lands (or is repaired) in the background; the choice stays forgotten.
      // Two bounds: the removal may first wait one bound for a hung predecessor (which it
      // then fences), and only then gets its own bound for the rm itself.
      const removing = this.queueRemove();
      const removed = await Promise.race([
        removing.then(() => true),
        pause(2 * SAVE_CHAIN_BOUND_MS).then(() => false),
      ]);
      if (removed) {
        // A fenced rename landing after the removal resurrects the file and only then queues
        // its repair-remove: Turn off returns only once that repair has landed too, or the
        // per-step bound passed on a disk that never answers.
        await this.waitForSavesBounded(() => SAVE_CHAIN_BOUND_MS);
      } else {
        void removing.catch(() => undefined);
      }
    } catch (error) {
      this.chosen = priorChosen;
      this.held = priorHeld;
      throw error;
    }
    this.memory = { changedFrom: null, lastOn: null, seenAt: new Date().toISOString() };
    if (!route) {
      // A handle whose stop/release rejected earlier is still owned: retry it before settling,
      // bounded so a disposal that now hangs cannot wedge Turn off itself; an unconfirmed
      // entry stays owned in `disposing` for a later retry, and the settle below reports
      // what the library says is left.
      await Promise.race([this.retryDisposals().catch(() => undefined), pause(SUPERSEDED_DISPOSAL_BOUND_MS)]);
      // Nothing runs here now: the library turns off what an earlier run left on, without starting it.
      this.settled = await this.library.settle({ app: REMOTE_ACCESS_APP, intent: "off", owner: this.options.owner });
      // That settle answered for what an earlier run left: it is known now.
      this.bootFailed = false;
      return this.settled;
    }
    let settledOff = false;
    try {
      // The current handle goes through the same single-attempt bounded disposal as every
      // other handle: it joins an in-flight release/stop for this handle instead of running
      // a second stop beside it, and Turn off settles within the bound even if it hangs.
      const disposed = await this.boundedDispose(route, () => route.stop());
      if (disposed && route.snapshot().intent === "off") {
        this.unfollow = null;
        return route.snapshot();
      }
      if (disposed) {
        // Joined a confirmed release rather than a stop: intent may still read on, so settle it off.
        this.settled = await this.library.settle({ app: REMOTE_ACCESS_APP, intent: "off", owner: this.options.owner });
        settledOff = true;
        this.bootFailed = false;
        this.unfollow = null;
        return this.settled;
      }
      const entry = this.disposing.get(route);
      if (entry?.failed) throw entry.error;
      // Unconfirmed within the bound: the attempt stays owned in `disposing` (never dropped,
      // so a later rejection is retained and retried), and intent settles off like the
      // no-route branch so Turn off and queued owner actions are not wedged.
      this.settled = await this.library.settle({ app: REMOTE_ACCESS_APP, intent: "off", owner: this.options.owner });
      settledOff = true;
      this.bootFailed = false;
      this.unfollow = null;
      return this.settled;
    } finally {
      if (!settledOff) this.settled = route.snapshot();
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
    // Idempotent for a handle already let go: never a second disposal of it.
    if (this.releasedSnapshot && (this.route === null || this.route === this.releasedHandle)) {
      return this.releasedSnapshot;
    }
    this.released = true;
    this.cancelConflictRetry();
    // One absolute deadline covers the retry/disposal drain, the route release and saving, so the
    // whole shutdown stays inside the supervisor grace instead of stacking per-phase bounds.
    const deadlineAt = Date.now() + Math.max(0, deadlineMs);
    const remaining = () => Math.max(0, deadlineAt - Date.now());
    const bounded = async <T>(work: Promise<T>, fallback: () => T): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([work, new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback()), remaining());
          timer.unref?.();
        })]);
      } finally {
        clearTimeout(timer);
      }
    };
    const routeBeforeDrain = this.route;
    const disposalBeforeDrain = routeBeforeDrain ? this.disposing.get(routeBeforeDrain) : undefined;
    // A disposal that confirms after release() returned unconfirmed is still recorded, so a
    // retried release() is idempotent instead of starting a second disposal of the handle.
    const recordLateConfirmation = (handle: ManagedRoute): void => {
      const entry = this.disposing.get(handle);
      if (!entry) return;
      void entry.attempt.then(() => {
        if (entry.failed || !this.released) return;
        this.releasedHandle = handle;
        this.releasedSnapshot = handle.snapshot();
        if (this.route === handle) this.route = null;
      });
    };
    if (routeBeforeDrain) recordLateConfirmation(routeBeforeDrain);
    const drain = Promise.allSettled([
      // An owner action already running (its disposal bound, its save) is shutdown's to wait
      // for within the same deadline, not to return beside while it may still open or forget.
      this.queue,
      // A boot still reading the saved way must settle (fenced by `released`) before shutdown returns.
      this.booting ?? Promise.resolve(),
      this.inFlightRetry ?? Promise.resolve(),
      this.retryDisposals(),
      // An attempt already bounded once is not waited on past that bound again: a hanging
      // disposal a Turn off already gave up on (its bound expired, entry retained) must not
      // make shutdown wait a second time for the same handle.
      ...[...this.disposing.values()].map((entry) =>
        entry.bound ? Promise.race([entry.attempt, entry.bound.promise]) : entry.attempt),
    ]).then(() => undefined);
    await bounded(drain, () => undefined);
    const route = this.route;
    if (!route) {
      await this.waitForSavesBounded(remaining);
      return this.settled;
    }
    if (route === routeBeforeDrain && disposalBeforeDrain && !this.disposing.has(route)) {
      // The drain confirmed this handle's disposal: releasing it again would be a second disposal.
      this.unfollow?.();
      this.unfollow = null;
      this.releasedHandle = route;
      this.releasedSnapshot = route.snapshot();
      if (this.route === route) this.route = null;
      await this.waitForSavesBounded(remaining);
      return this.releasedSnapshot;
    }
    try {
      // One disposal per handle: if a stop/release attempt for the current handle is already
      // owned in `disposing` (including one the drain just timed out on), join that attempt
      // within the remaining budget instead of starting a second release beside it. A fresh
      // release is tracked in `disposing` too, so its rejection is retained, not dropped.
      // freshAfterExpiry: joining an attempt whose earlier bound already expired waits
      // within this call's fresh deadline instead of returning unconfirmed instantly.
      const disposing = this.boundedDispose(route, () => route.release({ deadlineMs: remaining() }), remaining(), true);
      recordLateConfirmation(route);
      const disposed = await disposing;
      const snapshot = route.snapshot();
      if (disposed) {
        // Confirmed let go: a retried shutdown returns this instead of releasing again.
        // Unconfirmed stays unmarked, so a second release joins the owned attempt.
        this.releasedHandle = route;
        this.releasedSnapshot = snapshot;
        if (this.route === route) this.route = null;
      }
      return snapshot;
    } finally {
      this.unfollow?.();
      this.unfollow = null;
      await this.waitForSavesBounded(remaining);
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
    return this.exposure() !== "none";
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
    let raw: string;
    try {
      raw = await readFile(this.options.wayFile, "utf8");
    } catch (error) {
      if (codeOf(error) === "ENOENT") { this.diskHeld = false; return null; }
      throw new ReachabilityError("saved_choice_unreadable");
    }
    try {
      const parsed = JSON.parse(raw) as Partial<ChosenWay>;
      this.diskHeld = parsed.held === true;
      if (typeof parsed.way !== "string" || !parsed.way || !isReach(parsed.need)) return null;
      return {
        address: typeof parsed.address === "string" ? parsed.address : null,
        need: parsed.need,
        way: parsed.way,
        ...(parsed.held === true ? { held: true } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Every save of the chosen way goes through the one chain, in the order it was asked for:
   * a direct write beside a queued one could rename over it out of order and leave the disk
   * saying held (or an old address) that memory no longer says, or the reverse.
   */
  private queueSave(chosen: ChosenWay, beforePublish?: () => void, repairFor?: number): Promise<void> {
    return this.enqueueSaveOp({ kind: "save", chosen: { ...chosen }, beforePublish, repairFor }, async (seq) => {
      await this.writeChosen(chosen, () => {
        if (this.fencedSaves.has(seq)) throw new ReachabilityError("busy");
        beforePublish?.();
      }, seq);
      // writeChosen only resolves once the rename has landed, so a fenced save reaching
      // here really did publish over whatever the newer operation left on disk.
      this.repairIfFenced(seq, repairFor);
    });
  }

  /** Removing the saved way is queued behind its saves, so it cannot land before a save it
   * must forget, and a save queued after it is a new choice, not a resurrection. */
  private queueRemove(repairFor?: number): Promise<void> {
    return this.enqueueSaveOp({ kind: "remove", repairFor }, async (seq) => {
      if (this.fencedSaves.has(seq)) return;
      await this.removeFile(this.options.wayFile, { force: true });
      if (!this.fencedSaves.has(seq)) {
        this.diskHeld = false;
        this.heldClearQueued = false;
      } else {
        // The rm landed after a newer save published: it deleted that save's file.
        this.repairIfFenced(seq, repairFor);
      }
    });
  }

  /**
   * The beforePublish fence only guards the moment before rename/rm; a publish already
   * inside rename/rm when a later operation fences it still lands afterwards, overwriting
   * (save) or deleting (removal) the newer operation's file while diskHeld keeps the newer
   * value. So when a fenced operation's publish lands, re-apply the newest operation's
   * effect through the same chain: re-remove after a resurrecting rename, re-save the same
   * chosen way after a deleting rm, without the newest save's beforePublish gate (it
   * already published once; a retry epoch cancelled since must not stop the restore).
   *
   * Repairs terminate under any number of slow renames: a repair is tied to the newest
   * owner operation's sequence, never becomes the newest operation itself, never fences
   * its predecessor, and is coalesced while one for that sequence is queued or running
   * (a further fenced landing meanwhile only marks one more repair for when it settles).
   * So a repair publish stalling past the bound cannot fence the operation it repairs or
   * be fenced by another repair; each repair is queued by a fenced owner-operation
   * landing (or by a repair fenced by a still newer owner operation), and owner
   * operations are finite unless the owner keeps acting. The file therefore ends as the
   * newest owner operation left it, however slow every rename is.
   */
  private repairIfFenced(seq: number, repairFor?: number): void {
    if (!this.fencedSaves.has(seq)) return;
    const newest = this.newestSave;
    if (!newest || newest.seq === seq || repairFor === newest.seq) return;
    this.queueRepair(newest);
  }

  private queueRepair(newest: SaveEffect & { seq: number }): void {
    if (this.repairInFlightFor.has(newest.seq)) {
      // The running repair may already have published before this landing overwrote it:
      // one more repair runs when it settles (see enqueueSaveOp), still tied to this seq.
      this.repairAgainFor.add(newest.seq);
      return;
    }
    this.repairInFlightFor.add(newest.seq);
    const repair = newest.kind === "remove"
      ? this.queueRemove(newest.seq)
      : this.queueSave({ ...newest.chosen }, undefined, newest.seq);
    // The chain tail (whenSavesSettled) already tracks the repair; its failure is the
    // disk's, already visible as the file not matching, and must not reject the fenced
    // operation that merely triggered it.
    void repair.catch(() => undefined);
  }

  /** Wait until every queued save/removal (fenced predecessors and repairs included) has
   * settled, re-checking as repairs queue, but never past one bound per step: a disk that
   * never answers must not wedge Turn off or shutdown. */
  private async waitForSavesBounded(boundMs: () => number): Promise<void> {
    while (this.saveOpsInFlight.size > 0) {
      const bound = boundMs();
      if (bound <= 0) return;
      const settled = await Promise.race([
        Promise.allSettled([...this.saveOpsInFlight]).then(() => true),
        pause(bound).then(() => false),
      ]);
      if (!settled) return;
    }
  }

  /** The one saving chain, timeout-aware: an operation waits only SAVE_CHAIN_BOUND_MS for
   * its predecessor; a predecessor still hung then is fenced (its beforePublish throws, so
   * it cannot start publishing over this operation; a publish already inside rename/rm is
   * repaired when it lands, see repairIfFenced) and this operation runs past it. Without
   * this, a disk stalling mid-save wedges every later save/removal, including Turn off's. */
  private enqueueSaveOp(effect: SaveEffect, op: (seq: number) => Promise<void>): Promise<void> {
    const seq = ++this.savingSeq;
    // A repair re-applies the newest owner operation; it is not itself a newer choice.
    if (effect.repairFor === undefined) this.newestSave = { ...effect, seq };
    const prior = this.saving;
    const priorSeq = this.savingTailSeq;
    const priorSettled = this.savingTailSettled;
    const run = (async () => {
      if (priorSeq && !priorSettled && effect.repairFor !== undefined) {
        // Repairs never fence their predecessor (see repairIfFenced): they wait for it, so
        // a stalled repair cannot start a fence/repair cycle with the operation it repairs.
        await prior;
      } else if (priorSeq && !priorSettled) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const bound = new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), SAVE_CHAIN_BOUND_MS);
          timer.unref?.();
        });
        const settled = await Promise.race([prior.then(() => true), bound]);
        clearTimeout(timer);
        if (!settled) this.fencedSaves.add(priorSeq);
      }
      try {
        await op(seq);
      } finally {
        this.fencedSaves.delete(seq);
        if (effect.repairFor !== undefined) {
          this.repairInFlightFor.delete(effect.repairFor);
          if (this.repairAgainFor.delete(effect.repairFor) && this.newestSave?.seq === effect.repairFor) {
            this.queueRepair(this.newestSave);
          }
        }
      }
    })();
    this.saveOpsInFlight.add(run);
    void run.then(() => this.saveOpsInFlight.delete(run), () => this.saveOpsInFlight.delete(run));
    this.saving = run.catch(() => undefined);
    this.savingTailSeq = seq;
    this.savingTailSettled = false;
    const markSettled = () => { if (this.savingTailSeq === seq) this.savingTailSettled = true; };
    void run.then(markSettled, markSettled);
    return run;
  }

  /** Resolves when every save or removal of the chosen way queued so far has landed or failed.
   * Tests wait on this event instead of counting flushes against file-system timing. */
  whenSavesSettled(): Promise<void> {
    return this.saving;
  }

  // Written whole or not at all: a crash leaves the earlier choice or the new one, never half of one.
  private async writeChosen(chosen: ChosenWay, beforePublish?: () => void, seq?: number): Promise<void> {
    const folder = dirname(this.options.wayFile);
    await mkdir(folder, { mode: 0o700, recursive: true });
    const pending = `${this.options.wayFile}.${randomUUID()}.pending`;
    try {
      const file = await open(pending, "w", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(chosen)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      beforePublish?.();
      await this.renameFile(pending, this.options.wayFile);
    } catch (error) {
      // Any failure before the rename published nothing: leave no pending file behind.
      await rm(pending, { force: true }).catch(() => undefined);
      throw error;
    }
    // The renamed file is what a reader (or the next boot) sees from here, so diskHeld
    // follows it now, before the directory sync: a sync failure must not leave memory
    // saying the opposite of the file that is already in place.
    if (seq === undefined || !this.fencedSaves.has(seq)) {
      this.diskHeld = chosen.held === true;
      if (!this.diskHeld) this.heldClearQueued = false;
    }
    // Published: a directory sync failure after the rename must not report the landed
    // save as failed (callers would treat disk and memory as disagreeing).
    try {
      const directory = await open(folder, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch { /* the renamed file is already what a reader sees */ }
  }
}
