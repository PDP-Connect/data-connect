// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every sentence of automatic connector updates, once. Each one the design lead worded is an exported constant or
 * a function of the source's name, a date or a kind; the components only render these.
 */
import { midSentenceKind } from "./source-record-label.ts";
import type { HeldUpdateView } from "./connector-auto-update-contract.ts";

export const AUTO_UPDATE_SWITCH_LABEL = "Install updates on their own";
export const AUTO_UPDATE_SWITCH_FAILED = "Couldn't change this setting. Try again.";

/** The button under a held update. */
export const HELD_UPDATE_BUTTON = "Update";
export const UPDATE_RELEASE_CHANGED = "A newer update arrived. Review it before updating.";
export const UPDATE_NEEDS_REVIEW = "This update couldn’t finish automatically. Review it before updating.";

/** "Updated 7 Dec": Settings and the source's technical details, for any update that installed. */
export const updatedOn = (date: string): string => `Updated ${date}`;

/** Settings row for a release that stopped a sync and was rolled back (the older version synced fine). */
const SKIPPED_STOPPED_SYNC = (date: string): string => `Skipped an update from ${date}: it stopped the sync.`;
/** Settings row for a release skipped after two tries where the older version also failed between them. */
const SKIPPED_TWO_TRIES = (date: string): string => `Skipped an update from ${date}: the sync did not work after two tries.`;
export const skippedUpdateRow = (date: string, cause: "stopped_sync" | "two_tries" = "stopped_sync"): string =>
  cause === "two_tries" ? SKIPPED_TWO_TRIES(date) : SKIPPED_STOPPED_SYNC(date);

/** Settings row: the automatic install of that release failed. It stays until an install of that version or a newer one works. */
export const couldntInstallUpdate = (date: string): string => `Couldn't install the update from ${date}.`;

/** Technical details: the update stopped the sync, DataConnect went back, and the older version syncs. */
export const rolledBackDetails = (source: string, date: string): string =>
  `An update to ${source} on ${date} stopped its sync, so DataConnect went back to the version that worked. Your records are kept.`;

/** Technical details: the sync failed after an update and DataConnect could not go back. */
export const mayBeCauseDetails = (source: string, date: string): string =>
  `An update to ${source} on ${date} may be the cause.`;

function joinKinds(kinds: readonly string[], source: string): string {
  const names = kinds.map((kind) => midSentenceKind(kind, { displayName: source }) ?? kind);
  if (names.length < 2) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}

/**
 * "An update for <service> needs you: it <asks you to sign in again / will copy <new kind> too / stops copying <kind>>."
 * One reason per line, the one the person will feel (the server picks it: removal, then signing in again, then
 * different access, then a new kind, then a change it cannot place).
 */
export function heldUpdateSentence(source: string, held: Pick<HeldUpdateView, "kinds" | "reason">): string {
  const kinds = joinKinds(held.kinds, source);
  const ending = {
    new_streams: kinds ? `will copy ${kinds} too` : "will copy more of your data",
    permissions: `asks for different access to your ${source} account`,
    removed_streams: kinds ? `stops copying ${kinds}` : "stops copying some of your data",
    sign_in: "asks you to sign in again",
    unknown: "changes how it copies your data, so DataConnect is asking first",
  }[held.reason];
  return `An update for ${source} needs you: it ${ending}.`;
}
