// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every sentence of automatic connector updates, once. Each one the design lead worded is an exported constant or
 * a function of the source's name, a date or a kind; the components only render these.
 */
import { joinList } from "@pdpp/display/plain-words";
import { needsYouOf, recordsKept } from "@pdpp/display/standing-words";
import { midSentenceKind } from "./source-record-label.ts";
import type { HeldUpdateView } from "./connector-auto-update-contract.ts";

export const AUTO_UPDATE_SWITCH_LABEL = "Install updates on their own";
/** Under the switch: what still waits when it is on. */
export const AUTO_UPDATE_SWITCH_HINT =
  "Updates that need you to sign in, ask for new access, stop copying something, or are a new major version wait for you.";
export const AUTO_UPDATE_SWITCH_FAILED = "Couldn’t change this setting. Try again.";

/** The button under a held update. */
export const HELD_UPDATE_BUTTON = "Update";
export const UPDATE_NEEDS_REVIEW = "This update couldn’t finish automatically. Review it before updating.";

/** "Last updated 7 Dec": Settings and the source's technical details, for any update that installed. */
export const updatedOn = (date: string): string => `Last updated ${date}`;

/** Settings row for a release that stopped a sync and was rolled back (the older version synced fine). */
const SKIPPED_STOPPED_SYNC = (date: string | null): string => `Skipped an update${date === null ? "" : ` from ${date}`}: it stopped the sync.`;
/** Settings row for a release skipped after two tries where the older version also failed between them. */
const SKIPPED_TWO_TRIES = (date: string | null): string => `Skipped an update${date === null ? "" : ` from ${date}`}: the sync did not work after two tries.`;
export const skippedUpdateRow = (date: string | null, cause: "stopped_sync" | "two_tries" = "stopped_sync"): string =>
  cause === "two_tries" ? SKIPPED_TWO_TRIES(date) : SKIPPED_STOPPED_SYNC(date);

/** Settings row: the automatic install of that release failed. It stays until an install of that version or a newer one works. */
export const couldntInstallUpdate = (date: string | null): string => `Couldn’t install the update${date === null ? "" : ` from ${date}`}.`;

/** Technical details: the update stopped the sync, DataConnect went back, and the older version syncs. */
export const rolledBackDetails = (source: string, date: string | null): string =>
  `An update to ${source}${date === null ? "" : ` on ${date}`} stopped its sync, so DataConnect went back to the version that worked. ${recordsKept(WORDS_LANGUAGE)}`;

/** Technical details: the sync failed after an update and DataConnect could not go back. */
export const mayBeCauseDetails = (source: string, date: string | null): string =>
  `An update to ${source}${date === null ? "" : ` on ${date}`} may be the cause.`;

const WORDS_LANGUAGE = "en";

function joinKinds(kinds: readonly string[], source: string): string {
  return joinList(kinds.map((kind) => midSentenceKind(kind, { displayName: source }) ?? kind), WORDS_LANGUAGE);
}

/**
 * "An update for <service> needs you: it <asks you to sign in again / stops copying <kind> / is a new major version>."
 * One reason per line, the one the person will feel (the server picks it: removal, then signing in again, then
 * different access, then new record names, then another publisher, then a new major version, then a change it cannot place).
 */
export function heldUpdateSentence(source: string, held: Pick<HeldUpdateView, "kinds" | "reason">): string {
  const kinds = joinKinds(held.kinds, source);
  const ending = {
    new_streams: kinds ? `will copy ${kinds} too` : "will copy more of your data",
    permissions: `asks for different access to your ${source} account`,
    removed_streams: kinds ? `stops copying ${kinds}` : "stops copying some of your data",
    sign_in: "asks you to sign in again",
    different_publisher: "comes from a different publisher or names a different source",
    new_major_version: "is a new major version",
    renames_records: "would store records you already have a second time",
    unknown: "has a change DataConnect can’t check on its own",
  }[held.reason];
  return `${needsYouOf(`An update for ${source}`)}: it ${ending}.`;
}
