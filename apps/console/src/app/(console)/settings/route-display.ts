// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The two sentences about an address that stopped, shared by the stay-on status (stay-on-status.ts) and the
// remote access page (remote-access-view.ts). The page draws the relay library's status object and writes
// no other sentence about a route.

export const TEMPORARY_STOPPED_SENTENCE =
  "This temporary address stopped working. Turn it on again to get a new address. Apps you connected through the old address need the new one.";

/** An address whose close could not be confirmed; its own Turn off is the way to try again. */
export const CLEANUP_UNCONFIRMED_SENTENCE = "We couldn’t confirm your address closed. It may still work. Turn it off to try again.";
