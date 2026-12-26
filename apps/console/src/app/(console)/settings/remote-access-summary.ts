// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The one line Settings shows for Remote access. It uses the page's own words (remote-access-view.ts) on
// the same /state answer the page reads; it adds none.
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import type { RouteSnapshot } from "@tnunamak/gozar";
import type { LocalTimeOptions } from "./plain-text.ts";
import { DATACONNECT_NOT_RUNNING, ERROR_MESSAGES, GENERIC_ERROR, isServiceDownCode, SYSTEM_UNSUPPORTED_CODE } from "./reachability-errors.ts";
import { HEADLINE_DOWN, HEADLINE_TURNING_ON, POSSIBLY_LIVE, remoteAccessView, type StateAnswer } from "./remote-access-view.ts";
import { type StayOnState, stayOnForDisplay, stayOnRowWords, stayOnWords } from "./stay-on-status.ts";

const UTC_ENGLISH: LocalTimeOptions = { language: "en", zone: 0 };

/** What GET /state answers, as far as the row reads it. */
export type RemoteAccessSummaryState = { route?: RouteSnapshot | null; stayOn?: StayOnState | null; exposure?: StateAnswer["exposure"] };

export function remoteAccessWords(state: RemoteAccessSummaryState, now = Date.now(), dates: LocalTimeOptions = UTC_ENGLISH): string {
  // An address that stays on speaks through its own status, the same words the page shows.
  const stayed = stayOnRowWords(stayOnForDisplay(state), dates);
  if (stayed) return stayed;
  const view = remoteAccessView({
    state: { passwordSet: null, route: state.route ?? null, stayOn: state.stayOn ?? null, ...(state.exposure ? { exposure: state.exposure } : {}) },
    ways: null,
    now,
    dates,
  });
  switch (view.screen) {
    case "unknown":
      return "Off";
    case "off":
      return view.headline;
    case "on":
      return `${view.headline} · ${view.where}`;
    case "needs-you":
      // A first turn-on's confirmation is headed by its own question on the page; the row says Turning on.
      return view.headline ?? HEADLINE_TURNING_ON;
    default:
      return view.headline;
  }
}

// The row's words for one read of the page's state. A failed read the page names (for example the background
// service not running) gives the page's own words, what happened and then what to do, so that marked row
// says the action (R17 item 2). An unnamed failure gives "Could not check".
export function remoteAccessRowWords(result: { ok: true; data: unknown } | { ok: false; code: string; message: string }, dates: LocalTimeOptions = UTC_ENGLISH): string {
  if (result.ok) return remoteAccessWords(result.data as RemoteAccessSummaryState, Date.now(), dates);
  // What happened, then what to do; the Try again button belongs on the page the row opens.
  if (isServiceDownCode(result.code)) return DATACONNECT_NOT_RUNNING;
  const named = Object.hasOwn(ERROR_MESSAGES, result.code) && ERROR_MESSAGES[result.code] !== GENERIC_ERROR;
  return named ? ERROR_MESSAGES[result.code]! : "Could not check";
}

/** The row carries the warning mark when the page says the owner must act, or names a failure. */
export function remoteAccessRowNeedsAttention(result: { ok: true; data: unknown } | { ok: false; code: string; message: string }): boolean {
  if (result.ok) {
    const stayed = stayOnWords(stayOnForDisplay(result.data), UTC_ENGLISH)?.headline;
    if (stayed === "Off" || stayed === NEEDS_YOU) return true;
    const words = remoteAccessWords(result.data as RemoteAccessSummaryState);
    return words === NEEDS_YOU || words === HEADLINE_DOWN || words === POSSIBLY_LIVE;
  }
  if (isServiceDownCode(result.code) || result.code === SYSTEM_UNSUPPORTED_CODE) return false;
  return Object.hasOwn(ERROR_MESSAGES, result.code) && ERROR_MESSAGES[result.code] !== GENERIC_ERROR;
}
