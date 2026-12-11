// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the recovery key screen says when showing the code is refused. The screen and the action
 * that answers it both write these, so each is written here once.
 */

/** The password typed was wrong (or empty). */
export const RECOVERY_KEY_WRONG_PASSWORD = "That password isn’t right.";

/** No password has been chosen yet, so there is nothing to check. */
export const RECOVERY_KEY_NO_PASSWORD = "Choose a password first.";

/** Too many wrong passwords in a short time. */
export const RECOVERY_KEY_TOO_MANY_TRIES = "Too many tries. Wait a little, then try again.";
