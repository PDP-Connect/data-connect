// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The one status of an address that stays on across restarts, as Home, Settings and Connect show
// it. The server decides the state (reference-implementation/server/reachability/stay-on.ts,
// stayOnStatus); this file only turns it into the words a person reads. No page writes its own.
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { formatLocalTime, type LocalTimeOptions } from "./plain-text.ts";
import { CLEANUP_UNCONFIRMED_SENTENCE, TEMPORARY_STOPPED_SENTENCE } from "./route-display.ts";

/** What /v1/owner/reachability/state reports as `stayOn`. Null where the host keeps nothing on across restarts. */
export type StayOnState =
  | { state: "off"; routeId: string | null }
  /** The server is checking an address left on (a check in progress, never a failed one). */
  | { state: "checking"; routeId: string | null }
  | { state: "returning"; since: string | null; routeId: string | null }
  | { state: "on"; address: string; changedFrom: string | null; routeId: string | null }
  | { state: "needs-you"; reason: "approval-changed" | "approval-ended" | "setup"; routeId: string | null }
  | { state: "off-since"; since: string; cause: string; oldAddress: string | null; routeId: string | null }
  | { state: "cleanup-unconfirmed"; routeId: string | null };

export const CHECKING_WHAT_WAS_LEFT_ON = "Checking what was left on…";
export const TURNING_ON_AGAIN = "Turning on again…";
export const TURN_ON_AGAIN = "Turn on again";
export const REVIEW_AND_TURN_ON = "Review and turn on";
/** The address changed: never a silent change. */
export const NEW_ADDRESS_LEAD = "Apps that use the old address can’t reach this server. Give them the new one:";
/** The address was closed and this app did not do it: it never opens again without a new yes. */
export const ADDRESS_CLOSED_OUTSIDE = "It looks like this address was closed outside DataConnect. It opens again only when you turn it on.";
/** Before the address that stopped working: shown, never with a Copy control, never listed as an address. */
export const OLD_ADDRESS_LEAD = "Old address, no longer works:";

/** Why it is off, in one sentence. Unknown causes get the plain fallback, never a code. */
const OFF_REASONS: Record<string, string> = {
  address_stopped: TEMPORARY_STOPPED_SENTENCE,
  not_confirmed: "DataConnect could not confirm that the address still works.",
  saved_choice_unreadable: "DataConnect could not read that it was left on.",
  owner_password_required: "Remote access needs your password first.",
  host_policy_denied: "Remote access is turned off in this computer’s settings.",
  host_settings_unreadable: "DataConnect could not read its remote access settings.",
  host_supervisor_unavailable: "DataConnect could not reach its own window to share.",
  invalid_input: "DataConnect could not reach its own window to share.",
  requirements_unsatisfied: "The way you chose cannot run on this computer now.",
  provider_unavailable: "The way you chose did not answer.",
  stopped_by_user: "It was turned off.",
};
const OFF_FALLBACK = "DataConnect could not turn it on again.";

export type StayOnWords = {
  headline: "On" | typeof CHECKING_WHAT_WAS_LEFT_ON | typeof TURNING_ON_AGAIN | "Off" | typeof NEEDS_YOU;
  /** The sentence under the headline, or null when the headline says it all. */
  sentence: string | null;
  /** The one button, or null. Both lead to the normal Turn on, where the owner sees what they approve. */
  action: typeof TURN_ON_AGAIN | typeof REVIEW_AND_TURN_ON | null;
  /** Set when the address changed since apps were given it. */
  newAddress: string | null;
  /** The address that stopped working, shown under the sentence. */
  oldAddress: string | null;
};

/** The words for one status. Null when there is nothing to say beyond the page's own Off. */
export function stayOnWords(status: StayOnState | null | undefined, options: LocalTimeOptions): StayOnWords | null {
  if (!status) return null;
  switch (status.state) {
    case "off":
      return null;
    case "checking":
      return { headline: CHECKING_WHAT_WAS_LEFT_ON, sentence: null, action: null, newAddress: null, oldAddress: null };
    case "returning":
      return { headline: TURNING_ON_AGAIN, sentence: null, action: null, newAddress: null, oldAddress: null };
    case "on":
      return { headline: "On", sentence: null, action: null, newAddress: status.changedFrom ? status.address : null, oldAddress: null };
    case "needs-you":
      return {
        headline: NEEDS_YOU,
        sentence: status.reason === "approval-changed"
          ? "The way you chose changed what it tells you. Review it to turn the address on again."
          : status.reason === "approval-ended"
          ? ADDRESS_CLOSED_OUTSIDE
          : "The way you chose needs a step from you before it can turn on again.",
        action: REVIEW_AND_TURN_ON,
        newAddress: null,
        oldAddress: null,
      };
    case "off-since": {
      const since = Date.parse(status.since);
      const when = Number.isFinite(since) ? formatLocalTime(since, options) : null;
      return {
        headline: "Off",
        sentence: `${when ? `Off since ${when}. ` : ""}${OFF_REASONS[status.cause] ?? OFF_FALLBACK}`,
        action: TURN_ON_AGAIN,
        newAddress: null,
        oldAddress: status.oldAddress ?? null,
      };
    }
    case "cleanup-unconfirmed":
      return {
        headline: NEEDS_YOU,
        sentence: CLEANUP_UNCONFIRMED_SENTENCE,
        action: null,
        newAddress: null,
        oldAddress: null,
      };
  }
}

/** The Settings row's one line: the same words, shortest form. */
export function stayOnRowWords(status: StayOnState | null | undefined, options: LocalTimeOptions): string | null {
  const words = stayOnWords(status, options);
  if (!words || words.headline === "On") return null;
  return words.headline === "Off" && words.sentence ? words.sentence.split(". ")[0] ?? "Off" : words.headline;
}

/** Reads `stayOn` from a /state answer, whatever else it carries. */
export function stayOnOf(data: unknown): StayOnState | null {
  const value = (data as { stayOn?: unknown } | null)?.stayOn;
  return value && typeof value === "object" && typeof (value as { state?: unknown }).state === "string" ? (value as StayOnState) : null;
}

/**
 * The status every place shows, from one /state answer. The server says when it is checking an address left on;
 * this adds no guess of its own. While what may be reachable is unknown, it never says Off since.
 */
export function stayOnForDisplay(data: unknown): StayOnState | null {
  const status = stayOnOf(data);
  if ((data as { exposure?: unknown } | null)?.exposure === "unknown" && status?.state === "off-since") return { routeId: null, state: "cleanup-unconfirmed" };
  return status;
}
