// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether anything other than the screen asking for a password is signed in: another browser or a command-line
 * token. Choosing a password signs those out, so the sentence that says so is shown only when it is true.
 * The keys of DataConnect's own pages and of its own sync belong to nobody who could be signed out, so they do not count.
 * "unknown" is its own answer (the sign-ins could not be read): the sentence is shown, because a warning that
 * may be true is better said than dropped.
 */
export type OtherSignIns = "yes" | "no" | "unknown";

export function otherSignIns(inventory: {
  enabled: boolean;
  sessions: readonly { current: boolean }[];
  bearers: readonly { internal?: true; ownPages?: true }[];
}): OtherSignIns {
  // Sign-in off: nobody is signed in to anything.
  if (!inventory.enabled) return "no";
  return inventory.sessions.some((session) => !session.current) ||
    inventory.bearers.some((bearer) => !(bearer.internal || bearer.ownPages)) ? "yes" : "no";
}

/** "loading": the answer has not arrived yet, so the page says nothing about it rather than flash a sentence away. */
export function showPasswordEffect(others: OtherSignIns | "loading"): boolean {
  return others === "yes" || others === "unknown";
}
