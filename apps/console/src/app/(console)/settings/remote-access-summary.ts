// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The one line Settings shows for Remote access. It uses the card's own words
// (routeHeadline, proofLine) on the routes the card would list; it adds none.
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { ERROR_MESSAGES, GENERIC_ERROR } from "./reachability-errors.ts";
import type { LocalTimeOptions } from "./plain-text.ts";
import { listedRoutes, NOT_CONFIRMED_YET, proofWhere, routeAttention, routeHeadline, type RouteDisplayInput } from "./route-display.ts";
import { type StayOnState, stayOnRowWords, stayOnWords } from "./stay-on-status.ts";

const UTC_ENGLISH: LocalTimeOptions = { language: "en", zone: 0 };

type SummaryRoute = RouteDisplayInput & { handle: { id: string; kind?: string }; stopRequested?: boolean };
export type RemoteAccessSummaryState = {
  routes: SummaryRoute[];
  reasons: Record<string, string>;
  lifecycle?: { handle: { id: string } | null; phase?: string | null; reason?: string | null; cleanup?: string } | null;
  stayOn?: StayOnState | null;
};

export function remoteAccessWords(state: RemoteAccessSummaryState, now = Date.now(), dates: LocalTimeOptions = UTC_ENGLISH): string {
  // An address that stays on speaks through its own status, the same words the card shows.
  const stayed = stayOnRowWords(state.stayOn, dates);
  if (stayed) return stayed;
  const carried = state.stayOn?.routeId ?? null;
  const phaseOf = (route: SummaryRoute) => (state.lifecycle?.handle?.id === route.handle.id ? (state.lifecycle.phase ?? null) : null);
  const headlineOf = (route: SummaryRoute) => {
    const phase = phaseOf(route);
    const attention = routeAttention(route, {
      lifecycleReason: state.lifecycle?.handle?.id === route.handle.id ? (state.lifecycle.reason ?? null) : null,
      recheckFailed: false,
      acknowledged: false,
      now,
      lifecyclePhase: phase,
      // The card renews a proof before it ends; Settings does not claim a failure the card has not seen.
      recheckUnderWay: true,
      cleanupUnconfirmed: state.lifecycle?.handle?.id === route.handle.id && state.lifecycle.cleanup === "unconfirmed",
    });
    return routeHeadline(route, phase, state.reasons[route.handle.id] === "proof_refresh_unsupported", attention);
  };
  const shown = listedRoutes(state.routes.filter((route) => route.handle.id !== carried || state.stayOn?.state === "on"), [], (route) => headlineOf(route) !== "Off");
  const route = shown.find((candidate) => headlineOf(candidate) !== "Off");
  if (!route) return "Off";
  const headline = headlineOf(route);
  if (headline !== "On") return headline;
  return `On · ${proofWhere(route) ?? NOT_CONFIRMED_YET}`;
}

// The row's words for one read of the card's route. A failed read the card names (for example the background
// service not running) gives the card's own words, what happened and then what to do, so that marked row
// says the action (R17 item 2). An unnamed failure gives "Could not check". A route that reads "Needs your
// action" still gives only those words here.
export function remoteAccessRowWords(result: { ok: true; data: unknown } | { ok: false; code: string; message: string }, dates: LocalTimeOptions = UTC_ENGLISH): string {
  if (result.ok) return remoteAccessWords(result.data as RemoteAccessSummaryState, Date.now(), dates);
  const named = Object.hasOwn(ERROR_MESSAGES, result.code) && ERROR_MESSAGES[result.code] !== GENERIC_ERROR;
  return named ? ERROR_MESSAGES[result.code]! : "Could not check";
}

/** The row carries the warning mark when the card says the owner must act, or names a failure. */
export function remoteAccessRowNeedsAttention(result: { ok: true; data: unknown } | { ok: false; code: string; message: string }): boolean {
  if (result.ok) {
    const stayed = stayOnWords((result.data as RemoteAccessSummaryState).stayOn, UTC_ENGLISH)?.headline;
    if (stayed === "Off" || stayed === NEEDS_YOU) return true;
    return remoteAccessWords(result.data as RemoteAccessSummaryState) === NEEDS_YOU;
  }
  return Object.hasOwn(ERROR_MESSAGES, result.code) && ERROR_MESSAGES[result.code] !== GENERIC_ERROR;
}
