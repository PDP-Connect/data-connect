// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const SYNC_HISTORY_TECHNICAL_INTRO = "Details for someone helping you with a problem.";

/** A cause worded for a source speaks of its last sync; a row of past syncs is one sync, not the last one. */
export function pastSyncWords(sentence: string): string {
  return sentence.replace(/\bThe last sync\b/g, "This sync");
}
