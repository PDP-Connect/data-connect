// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Staying on: an address the owner turned on stays on until they turn it off, and comes back by
// itself after DataConnect restarts. The relay library keeps the route's intent and brings it back;
// this file only answers the one status question Home, Settings and Connect ask, from the library's
// status object (the console turns it into words in settings/stay-on-status.ts).
import type { RouteSnapshot } from "@tnunamak/gozar";

/**
 * "returning" is "Turning on again…"; "off-since" is "Off since <time>. <reason>" with one button;
 * "needs-you" is a step the owner must take for an address that was on and stopped, or whose approval changed. `routeId` is kept for the console's shape; the managed
 * route has no id of its own to show, so it is null.
 */
export type StayOnStatus =
  | { state: "off"; routeId: null }
  /** The startup check of an address left on is running, in any phase: settling, reading the saved way, waiting
   * for this computer's window, opening. Not a failed check: that one rules nothing out and says so. */
  | { state: "checking"; routeId: null }
  | { state: "returning"; since: string | null; routeId: null }
  | { state: "on"; address: string; changedFrom: string | null; routeId: null }
  | { state: "needs-you"; reason: "approval-changed" | "approval-ended" | "setup"; routeId: null }
  /** `oldAddress`: the last address that was on, which no longer works; shown, never offered to copy. */
  | { state: "off-since"; since: string; cause: string; oldAddress: string | null; routeId: null }
  | { state: "cleanup-unconfirmed"; routeId: null };

/** What the route remembers beside the library's status: the addresses apps were given. */
export type AddressMemory = {
  /** The last address that was on. */
  lastOn: string | null;
  /** The address before the current one, while the current one is new to apps. */
  changedFrom: string | null;
  /** When the current status was first seen, for a status the library gives no time for. */
  seenAt: string;
};

const originOf = (url: string) => URL.parse(url)?.origin ?? url;

/**
 * Whether the status says on and its proof still holds: the library states until when its last check counts.
 * Past that, with no newer check, the app does not say on, whatever the status says. `upMs` is how long this run of
 * DataConnect has watched the route: an address carried across a restart counts from its first check after it. The
 * library keeps the older check's result while it looks again at an address that does not answer.
 */
export function provenOn(snapshot: RouteSnapshot | null, now = Date.now(), upMs = Number.POSITIVE_INFINITY): boolean {
  if (snapshot?.status !== "on" || !snapshot.address) return false;
  return Date.parse(snapshot.address.validUntil) > now && now - Date.parse(snapshot.address.verifiedAt) <= upMs;
}

/**
 * "Off since" is said only when nothing may still be reachable. While what may be reachable is unknown, the
 * status is the one that says the address may still work.
 */
export function offOnlyWhenKnown(status: StayOnStatus, exposure: RouteSnapshot["exposure"] | undefined): StayOnStatus {
  return status.state === "off-since" && exposure === "unknown" ? { routeId: null, state: "cleanup-unconfirmed" } : status;
}

export function stayOnStatus(snapshot: RouteSnapshot | null, memory: AddressMemory, now = Date.now(), upMs?: number): StayOnStatus {
  return offOnlyWhenKnown(terminalOrLive(snapshot, memory, now, upMs), snapshot?.exposure);
}

function terminalOrLive(snapshot: RouteSnapshot | null, memory: AddressMemory, now: number, upMs?: number): StayOnStatus {
  const routeId = null;
  if (!snapshot) return { routeId, state: "off" };
  if (snapshot.status === "cleanup-unconfirmed") return { routeId, state: "cleanup-unconfirmed" };
  if (snapshot.intent === "off" || snapshot.status === "stopping") return { routeId, state: "off" };
  switch (snapshot.status) {
    case "on": {
      const address = snapshot.address;
      const origin = address ? originOf(address.url) : null;
      // No check for longer than the last one said it would hold: not on. The library is still checking it, so
      // this is Turning on again, as Settings shows it (Down, retrying), never a Turn on again that does nothing.
      if (!origin || !provenOn(snapshot, now, upMs)) {
        const until = address?.validUntil;
        // An end still to come says nothing about since when: this address waits for its first check after a restart.
        return { routeId, since: until && Date.parse(until) <= now ? until : memory.seenAt, state: "returning" };
      }
      return { address: origin, changedFrom: memory.changedFrom && memory.changedFrom !== origin ? memory.changedFrom : null, routeId, state: "on" };
    }
    case "needs-you": {
      const step = snapshot.step;
      // An approval asked again for a route the owner already approved: the library says why.
      const changed = step?.kind === "approve" && step.reason !== null && step.reason !== "first-time";
      // "Needs you" is for an address that was on and stopped. A first turn-on that asks a step is the owner's own
      // Turn on, still in progress: nothing is on yet, so nothing needs them again.
      if (!changed && memory.lastOn === null) return { routeId, state: "off" };
      // The address was closed outside this app: nothing about the way changed, it only needs a new yes.
      if (step?.reason === "approval-ended") return { reason: "approval-ended", routeId, state: "needs-you" };
      return { reason: changed ? "approval-changed" : "setup", routeId, state: "needs-you" };
    }
    case "down":
      // While the library retries, this is Turning on again, as Settings shows it: a new address is announced
      // when it is proven. Once it stops retrying, it is off, and Turn on again is the owner's to press.
      if (snapshot.down?.retrying === false) {
        return {
          cause: snapshot.down?.cause === "provider" ? "address_stopped" : "not_confirmed",
          oldAddress: memory.lastOn,
          routeId,
          since: snapshot.down?.since ?? memory.seenAt,
          state: "off-since",
        };
      }
      return { routeId, since: snapshot.down?.since ?? null, state: "returning" };
    case "off":
      // The owner wants it on and the library ended the start: say why, in the library's typed code.
      if (snapshot.error) {
        return { cause: snapshot.error.code, oldAddress: memory.lastOn, routeId, since: memory.seenAt, state: "off-since" };
      }
      return { routeId, since: null, state: "returning" };
    default:
      return { routeId, since: null, state: "returning" };
  }
}
