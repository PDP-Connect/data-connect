// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Pure display mapping for one live route card. It reads only fields the server
// already reports; it never creates publication, proof or cleanup claims.

import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { relativeTime } from "@pdpp/display/relative-time";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { formatLocalTime, type LocalTimeOptions as TimeOptions } from "./plain-text.ts";
import { type AddressStability, addressPortNote, capitalized, wayAddressStability } from "./way-words.ts";
type Known<T> = { known: true; value: T } | { known: false; reason: string };

export type RouteDisplayInput = {
  presentation?: ReturnType<typeof import("pdpp-reference-implementation/reachability-projection").projectRoute>["presentation"];
  state: string;
  routeState: string;
  cleanup: { state: string };
  verification: { status: string; vantage: string; observedAt: string | null; validUntil?: Known<string> };
  /** The server's own end time for this route, when it reports one. */
  expiresAt?: Known<string>;
  handle?: { kind?: string };
  /** The way this address runs through, from the host's start record. Null when the host does not know it. */
  providerId?: string | null;
  addressStability?: Known<AddressStability>;
  /** What the relay library says is wrong. Only its id is read here; its text never reaches a person. */
  binding?: { remedy?: { id?: string } | null };
  /** True when the owner asked for a stop that settled. False when the host holds no such stop. Absent when it was not asked. */
  stopRequested?: boolean;
  /** What the way says about this route's address once it is on. Optional in older server responses. */
  properties?: { address?: { portInAddress?: boolean | null; portNote?: string | null } };
};

/**
 * Whether a check of this route passed. The server's label is its proof outcome when it gives one:
 * a route it does not call Verified (lost, failed, or a check that finished after the route was
 * withdrawn) can still carry an older verified row. Without a label, the row's own verified and
 * published state. How long the proof stays valid is a separate question (`hasCurrentRouteProof`).
 */
export function routeCheckPassed(route: Pick<RouteDisplayInput, "verification" | "presentation"> & { published: string | null }): boolean {
  if (route.presentation) return route.presentation.label === "Verified";
  return route.verification.status === "verified" && Boolean(route.published);
}

/** A route can be offered only while published and verified. */
export function hasCurrentRouteProof(route: Pick<RouteDisplayInput, "verification" | "presentation"> & { published: string | null }, now = Date.now()): boolean {
  if (!routeCheckPassed(route)) return false;
  const until = route.verification.validUntil;
  return route.verification.status === "verified" && Boolean(route.published) &&
    until?.known === true && Date.parse(until.value) > now;
}

/**
 * Whether the server gives apps this route's address from the internet: what discovery names, what
 * the MCP challenge names, and what Connect offers to paste. The server decides that from one proof
 * record and labels the route Verified exactly while it does; a public vantage says the proof was
 * taken from the internet. "Works from the internet" and "Available" are written only from this, so
 * neither can show while apps are still given this computer's address. A row without the server's
 * label (an older server) falls back to its own verified status.
 */
export function givenToAppsFromInternet(route: Pick<RouteDisplayInput, "verification" | "presentation">): boolean {
  const verified = route.presentation ? route.presentation.label === "Verified" : route.verification.status === "verified";
  return verified && route.verification.vantage === "public";
}

/** Why a route needs the owner, when the server's state alone would show On or Off. */
export type Attention = "lost" | "expired" | "recheck-failed" | "cleanup-unconfirmed";

// The four words the owner sees: Off, Turning on, On, Needs you
// (plus Turning off while a stop is under way).
const phaseStatus: Record<string, string> = {
  verified: "On",
  usable: "On",
  detected: "Turning on",
  checking: "Turning on",
  applying: "Turning on",
  starting: "Turning on",
  stopping: "Turning off",
  stopped: "Off",
  released: "Off",
  inactive: "Off",
};

function endedWithUnconfirmedCleanup(route: RouteDisplayInput, phase?: string | null): boolean {
  return route.cleanup.state === "unconfirmed" &&
    (route.state === "released" || phaseStatus[phase ?? route.routeState] === "Off");
}

// Lifecycle phases in which the host is still bringing a new address up or checking it.
const comingUp: ReadonlySet<string> = new Set(["applying", "starting", "detected", "checking"]);

/**
 * True while the first check of a new address runs: the host is still bringing it up or checking it,
 * and no check of it has finished yet. The server's presentation calls such a route unpublished, but
 * there is nothing for the person to do until that check passes or fails.
 */
export function firstCheckRunning(route: Pick<RouteDisplayInput, "verification">, lifecyclePhase: string | null): boolean {
  return lifecyclePhase !== null && comingUp.has(lifecyclePhase) &&
    route.verification.status !== "verified" && route.verification.observedAt === null;
}

// A released route with confirmed cleanup is settled. The lifecycle phase can
// still read "unknown" then, because it also waits for local confinement, which
// Details → Diagnostics reports.
export function routeHeadline(
  route: RouteDisplayInput,
  lifecyclePhase: string | null,
  proofRefreshUnsupported: boolean,
  attention: Attention | null = null
): string {
  if (proofRefreshUnsupported || attention) return NEEDS_YOU;
  if (route.state === "released" && route.cleanup.state === "confirmed") return "Off";
  if (lifecyclePhase !== "stopping" && endedWithUnconfirmedCleanup(route, lifecyclePhase)) return NEEDS_YOU;
  if (firstCheckRunning(route, lifecyclePhase)) return "Turning on";
  const shown = route.presentation
    ? route.presentation.label === "Verified" ? "On" : NEEDS_YOU
    : phaseStatus[lifecyclePhase ?? route.routeState] ?? NEEDS_YOU;
  // An address the host has closed and confirmed closed leaves the person nothing to do.
  return shown === NEEDS_YOU && route.cleanup.state === "confirmed" ? "Off" : shown;
}

// One sentence under the status, only where the status alone would not say it.
export function routeSentence(route: RouteDisplayInput, headline: string, options: TimeOptions): string | null {
  if (headline !== "Turning off" && endedWithUnconfirmedCleanup(route)) {
    return "We couldn't confirm your address closed. It may still work. Try again to close it.";
  }
  if (headline === "Off" && route.state === "released" && route.cleanup.state === "confirmed") {
    const end = expiryTime(route);
    return end !== null && end <= (options.now ?? Date.now())
      ? `Your address turned off at ${formatLocalTime(end, options)}.`
      : "Your address no longer works.";
  }
  return null;
}

type ListedRoute = { state: string; cleanup: { state: string }; stopRequested?: boolean; handle: { id: string; kind?: string } };

/**
 * The routes the card lists. A route that is off and cleaned up is history once
 * any other route is not. One the owner turned off shows only after this page saw
 * the stop (`stopsSeen`, oldest first), and of those only the latest stop shows,
 * so turning on and off again does not add another Off entry each time.
 */
export function listedRoutes<R extends ListedRoute>(routes: readonly R[], stopsSeen: readonly string[], needsAttention: (route: R) => boolean = () => false): R[] {
  const settledOff = (route: R) => route.state === "released" && route.cleanup.state === "confirmed" && !needsAttention(route);
  const listed = routes.filter(
    (route) =>
      !(settledOff(route) && routes.some((other) => other !== route && !settledOff(other))) &&
      !(settledOff(route) && route.stopRequested === true && !stopsSeen.includes(route.handle.id))
  );
  const latestStop = [...stopsSeen].reverse().find((id) => listed.some((route) => route.handle.id === id && settledOff(route) && route.stopRequested === true));
  const latestSession =
    listed.find((route) => route.handle.id === latestStop && settledOff(route) && route.handle.kind === "session") ??
    [...listed].reverse().find((route) => settledOff(route) && route.handle.kind === "session" && route.stopRequested !== true);
  const visible = listed.filter((route) => !settledOff(route) || route.handle.kind !== "session" || route === latestSession);
  return latestStop === undefined
    ? visible
    : visible.filter((route) => !(settledOff(route) && route.stopRequested === true) || route.handle.id === latestStop);
}

/** The route's end time in ms, only when the server reports one. */
export function expiryTime(route: RouteDisplayInput): number | null {
  const until = route.expiresAt;
  if (!until?.known) return null;
  const ms = Date.parse(until.value);
  return Number.isFinite(ms) ? ms : null;
}

// One lifetime number for the owner: the end time the server reports for this
// route. It is never computed from a label or a requested duration. A temporary
// route whose end the server does not report says so and invents nothing.
export function expiryLine(route: RouteDisplayInput, options: TimeOptions): string | null {
  const end = expiryTime(route);
  if (end !== null) return `Turns off at ${formatLocalTime(end, options)}`;
  return route.handle?.kind === "session" ? "Temporary address; it may turn off or change" : null;
}

/** The phrase for how long ago a check ran ("just now", "5 minutes ago"), or null when no check time is reported. The person's language and zone are always passed in. */
export function relativeAge(value: string | null, now: number, person: Pick<TimeOptions, "language" | "zone">): string | null {
  if (!value) return null;
  const phrase = relativeTime(value, { now, language: person.language, zone: person.zone });
  return phrase === TIME_NOT_AVAILABLE ? null : phrase;
}

/** What the proof line says while a route's proof is not one it can name. */
export const NOT_CONFIRMED_YET = "Not confirmed yet";

/**
 * Where a verified address works from: the first part of the proof line, with no time in it.
 * "Works from the internet" only while apps are given the address (`givenToAppsFromInternet`);
 * a proof taken from the internet that apps are not given yet names no place (null).
 */
export function proofWhere(route: RouteDisplayInput): string | null {
  if (givenToAppsFromInternet(route)) return "Works from the internet";
  return route.verification.vantage === "public" ? null : "Works on your devices";
}

// "verified" is the last observed result. The app re-checks before its window
// ends, so the line says only how long ago the last check was.
export function proofLine(
  route: RouteDisplayInput,
  now: number,
  options: { synthetic?: boolean } & Pick<TimeOptions, "language" | "zone">
): string {
  const { status, observedAt } = route.verification;
  const age = relativeAge(observedAt, now, options);
  const when = age ? `checked ${age}` : "check time unknown";
  const verified = route.presentation ? route.presentation.label === "Verified" : status === "verified";
  const where = proofWhere(route);
  const base = verified && where ? `${where} · ${when}` : `${NOT_CONFIRMED_YET} · ${when}`;
  return `${options.synthetic ? "Test data: " : ""}${base}`;
}

// Reachability proof is no longer relevant once the host confirms the route ended. A route that
// is not verified has no proof to report: "Not confirmed yet" is not a state a person is left in,
// so the card says it is checking (see CHECKING_LINE) or says what to do.
export function routeCardProofLine(
  route: RouteDisplayInput,
  now: number,
  options: { synthetic?: boolean } & Pick<TimeOptions, "language" | "zone">
): string | null {
  if (route.state === "released" && route.cleanup.state === "confirmed") return null;
  const verified = route.presentation ? route.presentation.label === "Verified" : route.verification.status === "verified";
  return verified ? proofLine(route, now, options) : null;
}

/**
 * The route's own data about a port in its address: the way's note when the address has a port, null when
 * it has none or the way wrote no note, and undefined when the route says nothing.
 */
export function routePortNote(route: RouteDisplayInput): string | null | undefined {
  const address = route.properties?.address;
  return addressPortNote(address?.portInAddress ?? undefined, address?.portNote);
}

/** Under "Turning on" while the first check of a new address runs. */
export const CHECKING_LINE = "Checking that the address works…";

/** The only sentences a person reads when an address stopped, whatever the relay library said. */
/** Above the approval a kept route asks for again, for instance after an update: why it asks, and that nothing else moved. */
export const REAPPROVE_LINE =
  "DataConnect asks you to approve this connection again. Nothing about it has changed unless it says so below.";
/** The tick box and the button of that approval. They claim no change: the details may be the same. */
export const REAPPROVE_CHECKBOX = "I approve this connection again.";
export const REAPPROVE_BUTTON = "Approve again";
/** Under "Needs you" on a route that waits for that approval. */
export const REAPPROVE_SENTENCE = "Review this connection and approve it again to keep using it.";
export const STOPPED_SENTENCE = "This address stopped working. Turn it on again.";
export const TEMPORARY_STOPPED_SENTENCE =
  "This temporary address stopped working. Turn it on again to get a new address. Apps you connected through the old address need the new one.";

/** An address whose close could not be confirmed; its own Turn off is the way to try again. */
export const CLEANUP_UNCONFIRMED_SENTENCE = "We couldn't confirm your address closed. It may still work. Turn it off to try again.";

/** True when the stopped address came from a way whose address can change. */
export function isTemporaryStopped(route: RouteDisplayInput): boolean {
  return wayAddressStability(route) === "ephemeral";
}

/** The stopped-address sentence for this way. */
export function stoppedSentence(route: RouteDisplayInput): string {
  return isTemporaryStopped(route) ? TEMPORARY_STOPPED_SENTENCE : STOPPED_SENTENCE;
}

/**
 * The sentence under "Needs you" when nothing else on the card says what to do: the
 * address is live but did not pass its check. The main button, Turn on again, does what it says.
 */
export function needsActionSentence(
  route: RouteDisplayInput,
  context: { headline: string; attention: Attention | null; proofRefreshUnsupported: boolean; lifecyclePhase?: string | null }
): string | null {
  if (context.headline !== NEEDS_YOU || context.attention || context.proofRefreshUnsupported) return null;
  if (route.cleanup.state === "unconfirmed") return null;
  // The host waits for the owner to approve again: nothing stopped, so the stopped-address sentence would be false.
  if (context.lifecyclePhase === "review") return REAPPROVE_SENTENCE;
  return stoppedSentence(route);
}

/**
 * How long after the browser received a proof to re-check it: the window length
 * the server reported (its end minus its observation, both on the server's
 * clock) less a margin capped to a third of that window and at most a minute.
 * It never compares a server time with the browser's clock. A positive delay applies when
 * the host already calls the proof stale. Null when the server reports no
 * window, so nothing is guessed.
 */
export function recheckDelay(route: RouteDisplayInput, lifecyclePhase: string | null): number | null {
  const until = route.verification.validUntil;
  if (!until?.known) return null;
  if (lifecyclePhase === "stale") return 2_000;
  const end = Date.parse(until.value);
  if (!Number.isFinite(end)) return null;
  const start = route.verification.observedAt ? Date.parse(route.verification.observedAt) : Number.NaN;
  const window = Number.isFinite(start) && end > start ? end - start : 30_000;
  const margin = Math.min(window / 3, 60_000, Math.max(5_000, Math.floor(window / 3)));
  return Math.max(2_000, window - margin);
}

/**
 * The startup journal can hide a route that the current process does not know about:
 * some records were unreadable, or the whole scan failed.
 */
export function journalUnreadableWarning(journalUnreadable?: number, journalScan?: "ok" | "unavailable"): string | null {
  if (journalScan === "unavailable") {
    return "DataConnect couldn’t check its remote access records. Check your provider before setting up an address.";
  }
  return (journalUnreadable ?? 0) > 0
    ? "Some remote-access records could not be read after a restart. An earlier address may still work; check your provider."
    : null;
}

/**
 * The reason a route that looks On or Off needs the owner: the host lost it,
 * its end time passed with cleanup unconfirmed, or the automatic re-check failed.
 * `acknowledged` is set once the owner chose Turn on again for this route.
 */
export function routeAttention(
  route: RouteDisplayInput,
  context: {
    lifecycleReason: string | null;
    recheckFailed: boolean;
    acknowledged: boolean;
    now: number;
    lifecyclePhase: string | null;
    recheckUnderWay: boolean;
    /** The host tried to close this route and could not confirm it, and no stop is under way now. */
    cleanupUnconfirmed?: boolean;
  }
): Attention | null {
  // A close that did not confirm outranks an earlier acknowledgement: the owner's own Turn off
  // acknowledges the route, and that is exactly when an unconfirmed close must still show.
  if (context.cleanupUnconfirmed && route.cleanup.state !== "confirmed") return "cleanup-unconfirmed";
  if (context.acknowledged) return null;
  if (route.state === "lost" || context.lifecycleReason === "agent-exited") return "lost";
  if (route.cleanup.state === "confirmed") {
    // Off is only for a stop the owner asked for. A route that ended with no such stop (the tunnel
    // process died, or the session ran out) is the owner's to turn on again.
    if (route.state === "released" && route.stopRequested === false) {
      const ended = expiryTime(route);
      return ended !== null && ended <= context.now ? "expired" : "lost";
    }
    return null;
  }
  // The server stops calling the proof verified at the end time, so a browser
  // clock that runs ahead cannot flip a working address to Needs you.
  const end = expiryTime(route);
  if (end !== null && end <= context.now && route.verification.status !== "verified") return "expired";
  if (context.recheckFailed) return "recheck-failed";
  // The host calls the proof stale and no re-check is under way to renew it.
  if (context.lifecyclePhase === "stale" && !context.recheckUnderWay) return "recheck-failed";
  return null;
}

/** What happened and what to do, for a route that needs the owner. */
export function attentionSentence(attention: Attention, route: RouteDisplayInput, service: string, options: TimeOptions): string {
  // The way's name starts the sentence, so it takes its capital here.
  const name = capitalized(service);
  if ((attention === "lost" || attention === "recheck-failed") && isTemporaryStopped(route)) return TEMPORARY_STOPPED_SENTENCE;
  if (attention === "lost") {
    return `Your address stopped working. ${name} closed the connection. Turn it on again to get a new address, then update it wherever you pasted the old one.`;
  }
  if (attention === "cleanup-unconfirmed") {
    return CLEANUP_UNCONFIRMED_SENTENCE;
  }
  if (attention === "expired") {
    const end = expiryTime(route);
    return `Your address turned off${end !== null ? ` at ${formatLocalTime(end, options)}` : ""}. Turn it on again to get a new address, then update it wherever you pasted the old one.`;
  }
  return "We can't confirm the address still works. Turn it on again to get a fresh one.";
}
