// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the person reading a page is the person who started or stopped a run. The words for a Stop ("You stopped this
 * sync.") and for a manual start ("You started it") are said only to that person; anyone else reads the neutral words.
 *
 * The comparison is person to person, so it stays right when an instance has more than one person. On an instance with
 * one person, every run was started or stopped by the instance owner, and the owner session is that person: when either
 * side names no person, an owner session owns the run.
 */
export interface ViewerSession {
  /** The reading session was admitted as the instance owner. */
  readonly isInstanceOwner: boolean;
  /** The person the session belongs to, when the instance tells apart more than one. */
  readonly personId?: string | null | undefined;
}

export interface RunPerson {
  /** The person who started or stopped the run, when recorded. */
  readonly personId?: string | null | undefined;
}

export function viewerOwnsRun(viewer: ViewerSession | null | undefined, run: RunPerson = {}): boolean {
  if (!viewer?.isInstanceOwner) {
    return false;
  }
  if (viewer.personId && run.personId) {
    return viewer.personId === run.personId;
  }
  return true;
}
